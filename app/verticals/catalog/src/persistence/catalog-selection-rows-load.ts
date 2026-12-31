/*
 * Loads, in three statements whatever the number of selections, most rows the selection assessment reads for them. The
 * loader decides nothing: the rules answer from these rows or query for themselves. What it must get right is the
 * locking, because a rule's `for share` question answered from loaded rows takes no lock of its own. So it locks only
 * what every assessment that gets past the target checks locks first: the Product, its Product Type assignment, Type
 * and Type revision. A lock the rules reach only for some outcomes stays with the rule's own query: the Product's
 * Variants (locked together before the facts on a Pricing handoff and on a page of source Products), and the Category
 * classification, read for all of the Products at the first question about one.
 */
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { trustedNowAtEarliest } from '@app/core-runtime';
import { and, asc, eq, inArray, or } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { Effect } from 'effect';

import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import {
  attributeValueItems,
  attributeValueRevisions,
  attributeValueSets,
  controlledAttributeValueRevisions,
  controlledAttributeValues,
  productConfigurationDefinitions,
  productLocalizedFactRevisions,
  productLocalizedFacts,
  productUnitRuleRevisions,
  productUnits,
  productVariants,
  products,
  variantUnitDivisibility,
} from '../database/schema.ts';
import { catalogRowLoads } from './catalog-rows.ts';
import { requestProblem } from './catalog-selection-current-basis.ts';
import type { CatalogRowLoads, CatalogVariantLockWait } from './catalog-rows.ts';
import { readCategoryRows } from './catalog-selection-category-rows.ts';
import { lockedSelectionRows, readSelectionFacts, selectionTargetRows } from './catalog-selection-rows-statements.ts';
import type { RevisionPair, SelectionFacts } from './catalog-selection-rows-statements.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

export interface CatalogSelectionRowsRequest {
  readonly purpose: string;
  readonly selection: CatalogSelection;
}

const unavailable = <Cause>(cause: Cause): CatalogPersistenceUnavailable => {
  const failure = new CatalogPersistenceUnavailable({
    code: 'catalog_persistence_unavailable',
    reason: 'Catalog Current basis is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/** Only this spelling is loaded; a question about any other identity runs its own query. */
const canonicalUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

const unique = <Value>(values: readonly Value[]): Value[] => [...new Set(values)];

const identities = (values: readonly string[]): string[] => unique(values).filter((value) => canonicalUuid.test(value));

const uniquePairs = (pairs: readonly RevisionPair[]): RevisionPair[] => [
  ...new Map(pairs.map((pair) => [pair.join('|'), pair] as const)).values(),
];

const anyPair = (first: PgColumn, second: PgColumn, pairs: readonly RevisionPair[]): SQL | undefined =>
  or(...pairs.map(([left, right]) => and(eq(first, left), eq(second, right))));

/** The joined rows of one table that a statement did find. */
const rowsOf = <Row>(rows: readonly (Row | null)[]): Row[] => rows.flatMap((row) => (row === null ? [] : [row]));

/** Each row once, by its identity. */
const distinct = <Row>(rows: readonly Row[], identity: (row: Row) => string): Row[] => [
  ...new Map(rows.map((row) => [identity(row), row] as const)).values(),
];

/** No query for no keys: nothing is then loaded for the table, so a question about it queries. */
const forKeys = <Key, Row, Failure, Requirements>(
  keys: readonly Key[],
  query: (present: Key[]) => Effect.Effect<Row[], Failure, Requirements>,
): Effect.Effect<Row[], Failure, Requirements> => (keys.length === 0 ? Effect.succeed([]) : query([...keys]));

/** Complete for every row whose `column` holds one of `keys`. */
const by = <Column extends string>(column: Column, keys: readonly string[]) => ({
  columns: [column],
  keys: keys.map((key) => [key]),
});

interface Load {
  readonly loads: CatalogRowLoads;
  readonly tenantId: string;
  readonly transaction: ScopedTransaction;
}

/** The rows that identify each selected target, and the Products whose assessment goes on to their further facts. */
const loadTargets = Effect.fn('CatalogSelectionRows.loadTargets')(function* loadTargets(
  { loads, tenantId, transaction }: Load,
  selections: readonly CatalogSelection[],
) {
  const rows = yield* forKeys(identities(selections.map(({ productRef }) => productRef.resourceId)), (ids) =>
    selectionTargetRows(
      transaction,
      tenantId,
      ids,
      identities(selections.map(({ variantRef }) => variantRef.resourceId)),
    ),
  );
  // Only load dependencies for active parents. The rules read other targets directly,
  // stopping at a missing Product before any Variant or Set lookup.
  const activeProducts = new Set(rows.flatMap((row) => (row.lifecycleState === 'ACTIVE' ? [row.productId] : [])));
  const productIds = [...activeProducts];
  const wanted = new Set<string>(
    selections.flatMap(({ productRef, variantRef }) =>
      activeProducts.has(productRef.resourceId) ? [variantRef.resourceId] : [],
    ),
  );
  const variantRows = distinct(rowsOf(rows.map(({ variant }) => variant)), (row) => row.variantId).filter((row) =>
    wanted.has(row.variantId),
  );
  const sets = distinct(rowsOf(rows.map(({ set }) => set)), (row) => row.compositionId).filter((row) =>
    activeProducts.has(row.productId),
  );
  loads.add({
    coverages: [by('productId', productIds)],
    rows: sets,
    table: 'setCompositions',
  });
  const setOwners = new Set(sets.map((row) => row.productId));
  const variantOwners = new Map(
    variantRows.flatMap((row) => (row.lifecycleState === 'ACTIVE' ? [[row.variantId, row.productId] as const] : [])),
  );
  // A Variant none of the asked Products owns is not among the rows: a question about it runs its own query.
  loads.add({
    coverages: [
      by(
        'variantId',
        variantRows.map((row) => row.variantId),
      ),
    ],
    rows: variantRows,
    table: 'productVariants',
  });
  // Only these go on to the Type's locking reads. A selected Configuration or Set is checked before them and may end
  // the assessment there, so such a selection locks only through its own queries.
  const assessed = selections.filter(
    ({ configuration, productRef, setComposition, variantRef }) =>
      configuration === undefined &&
      setComposition === undefined &&
      activeProducts.has(productRef.resourceId) &&
      variantOwners.get(variantRef.resourceId) === productRef.resourceId &&
      !setOwners.has(productRef.resourceId),
  );
  return {
    products: identities(assessed.map(({ productRef }) => productRef.resourceId)),
    variants: identities(assessed.map(({ variantRef }) => variantRef.resourceId)),
  };
});

/**
 * The first locking reads of the assessment: Product, Product Type assignment, Type and Type revision, locked for each
 * Product in that order and until the caller's transaction ends. Only a locked row answers from here, so a locking read
 * of any other one still locks it. A Type, revision or assignment that is absent may have been written while the
 * statement waited for a lock: only the later facts can tell (`loadFacts`).
 */
const loadLocked = Effect.fn('CatalogSelectionRows.loadLocked')(function* loadLocked(
  { loads, tenantId, transaction }: Load,
  assessedIds: readonly string[],
) {
  const locked = yield* lockedSelectionRows(transaction, tenantId, assessedIds);
  loads.add({
    coverages: [by('productId', assessedIds)],
    rows: locked.map(({ product }) => product),
    table: 'products',
  });
  const types = distinct(rowsOf(locked.map(({ type }) => type)), (row) => row.productTypeId);
  loads.add({
    coverages: [
      by(
        'productTypeId',
        types.map((row) => row.productTypeId),
      ),
    ],
    rows: types,
    table: 'productTypes',
  });
  const revisions = distinct(rowsOf(locked.map(({ revision }) => revision)), (row) => row.productTypeRevisionId);
  const typeRevisions = revisions.map((row): RevisionPair => [row.productTypeId, row.revision]);
  loads.add({
    coverages: [{ columns: ['productTypeId', 'revision'], keys: typeRevisions }],
    rows: revisions,
    table: 'productTypeRevisions',
  });
  return { assignments: rowsOf(locked.map(({ assignment }) => assignment)), typeRevisions };
});

type SetRow = typeof attributeValueSets.$inferSelect;
type SetRevisionRow = typeof attributeValueRevisions.$inferSelect;
type ItemRow = typeof attributeValueItems.$inferSelect;
type VocabularyRow = typeof controlledAttributeValues.$inferSelect;
type VocabularyRevisionRow = typeof controlledAttributeValueRevisions.$inferSelect;

/** The Current values of some Products, with their sets, items and vocabulary, each row once. */
const addValues = (
  loads: CatalogRowLoads,
  productIds: readonly string[],
  {
    items,
    revisions,
    sets,
    vocabulary,
    vocabularyRevisions,
  }: {
    readonly items: readonly ItemRow[];
    readonly revisions: readonly SetRevisionRow[];
    readonly sets: readonly SetRow[];
    readonly vocabulary: readonly VocabularyRow[];
    readonly vocabularyRevisions: readonly VocabularyRevisionRow[];
  },
) => {
  loads.add({ coverages: [by('productId', productIds)], rows: sets, table: 'attributeValueSets' });
  loads.add({
    coverages: [
      {
        columns: ['attributeValueSetId', 'revision'],
        keys: sets.map((row) => [row.attributeValueSetId, row.currentRevision]),
      },
    ],
    rows: revisions,
    table: 'attributeValueRevisions',
  });
  loads.add({
    coverages: [
      by(
        'attributeValueSetId',
        sets.map((row) => row.attributeValueSetId),
      ),
    ],
    rows: items,
    table: 'attributeValueItems',
  });
  loads.add({
    coverages: [
      by(
        'controlledAttributeValueId',
        items.flatMap(({ controlledAttributeValueId }) =>
          controlledAttributeValueId === null ? [] : [controlledAttributeValueId],
        ),
      ),
    ],
    rows: vocabulary,
    table: 'controlledAttributeValues',
  });
  loads.add({
    coverages: [
      {
        columns: ['controlledAttributeValueId', 'revision'],
        keys: vocabulary.map((row) => [row.controlledAttributeValueId, row.currentRevision]),
      },
    ],
    rows: vocabularyRevisions,
    table: 'controlledAttributeValueRevisions',
  });
};

/** The Current values of one or more Products alone, for a caller that needs no other fact of them. */
const loadValues = Effect.fn('CatalogSelectionRows.loadValues')(function* loadValues(
  { loads, tenantId, transaction }: Load,
  productIds: readonly string[],
) {
  // One row per set, even when its revision is missing. Keep snapshots off the item
  // join so a long list does not transfer a complete snapshot once per item.
  const heads = yield* forKeys(productIds, (ids) =>
    transaction
      .select({ head: attributeValueSets, revision: attributeValueRevisions })
      .from(attributeValueSets)
      .leftJoin(
        attributeValueRevisions,
        and(
          eq(attributeValueRevisions.tenantId, attributeValueSets.tenantId),
          eq(attributeValueRevisions.attributeValueSetId, attributeValueSets.attributeValueSetId),
          eq(attributeValueRevisions.revision, attributeValueSets.currentRevision),
        ),
      )
      .where(and(eq(attributeValueSets.tenantId, tenantId), inArray(attributeValueSets.productId, ids)))
      .orderBy(asc(attributeValueSets.attributeValueSetId)),
  );
  const valueSets = heads.map(({ head }) => head);
  const setIds = valueSets.map((row) => row.attributeValueSetId);
  const values = yield* forKeys(setIds, (ids) =>
    transaction
      .select({
        item: attributeValueItems,
        revision: controlledAttributeValueRevisions,
        value: controlledAttributeValues,
      })
      .from(attributeValueItems)
      .leftJoin(
        controlledAttributeValues,
        and(
          eq(controlledAttributeValues.tenantId, attributeValueItems.tenantId),
          eq(controlledAttributeValues.controlledAttributeValueId, attributeValueItems.controlledAttributeValueId),
        ),
      )
      .leftJoin(
        controlledAttributeValueRevisions,
        and(
          eq(controlledAttributeValueRevisions.tenantId, controlledAttributeValues.tenantId),
          eq(
            controlledAttributeValueRevisions.controlledAttributeValueId,
            controlledAttributeValues.controlledAttributeValueId,
          ),
          eq(controlledAttributeValueRevisions.revision, controlledAttributeValues.currentRevision),
        ),
      )
      .where(and(eq(attributeValueItems.tenantId, tenantId), inArray(attributeValueItems.attributeValueSetId, ids)))
      .orderBy(asc(attributeValueItems.attributeValueSetId), asc(attributeValueItems.ordinal)),
  );
  addValues(loads, productIds, {
    items: values.map(({ item }) => item),
    revisions: rowsOf(heads.map(({ revision }) => revision)),
    sets: valueSets,
    // More than one item can name the same value; each owner row must still appear only once.
    vocabulary: distinct(rowsOf(values.map(({ value }) => value)), (row) => row.controlledAttributeValueId),
    vocabularyRevisions: distinct(
      rowsOf(values.map(({ revision }) => revision)),
      (row) => row.controlledAttributeValueId,
    ),
  });
});

/** Axes, their history, Product-specific allowances and applicability of the assessed Products. */
const addAxisFacts = (loads: CatalogRowLoads, productIds: readonly string[], facts: SelectionFacts) => {
  const { allowanceEvents, applicability } = facts;
  const coverages = [by('productId', productIds)];
  // An untyped Product's locking read of its axes is answered here too: it is reached only when there is none.
  loads.add({ coverages, rows: facts.axes, table: 'productVariantAxes' });
  loads.add({ coverages, rows: facts.axisEvents, table: 'productVariantAxisEvents' });
  loads.add({ coverages, rows: allowanceEvents, table: 'productVariantAxisAllowanceEvents' });
  // Descending revisions: the first event of an axis is its Current one.
  const current = new Map<string, (typeof allowanceEvents)[number]>();
  for (const event of allowanceEvents) {
    const axis = `${event.productId}|${event.attributeDefinitionId}`;
    if (!current.has(axis)) {
      current.set(axis, event);
    }
  }
  loads.add({
    coverages: [
      {
        columns: ['productId', 'attributeDefinitionId', 'allowanceRevision'],
        keys: [...current.values()].map((event) => [
          event.productId,
          event.attributeDefinitionId,
          event.allowanceRevision,
        ]),
      },
    ],
    rows: facts.allowedValues,
    table: 'productVariantAxisAllowedValues',
  });
  loads.add({ coverages, rows: applicability, table: 'productAttributeApplicability' });
  loads.add({
    coverages: [
      {
        columns: ['productId', 'attributeDefinitionId', 'revision'],
        keys: applicability.map((row) => [row.productId, row.attributeDefinitionId, row.currentRevision]),
      },
    ],
    rows: facts.applicabilityRevisions,
    table: 'productAttributeApplicabilityRevisions',
  });
};

/** The definitions named by values, axes and rules, at their Current and axis-pinned revisions. */
const addDefinitions = (loads: CatalogRowLoads, facts: SelectionFacts) => {
  const { axes, definitionRevisions, definitions, rules, sets } = facts;
  const named = unique([...sets, ...axes, ...rules].map((row) => row.attributeDefinitionId));
  loads.add({ coverages: [by('attributeDefinitionId', named)], rows: definitions, table: 'attributeDefinitions' });
  loads.add({
    coverages: [
      {
        columns: ['attributeDefinitionId', 'revision'],
        keys: [
          ...definitions.map((row) => [row.attributeDefinitionId, row.currentRevision]),
          ...axes.map((row) => [row.attributeDefinitionId, row.definitionRevision]),
        ],
      },
    ],
    rows: definitionRevisions,
    table: 'attributeDefinitionRevisions',
  });
};

const unitOfTarget = and(
  eq(productUnits.tenantId, variantUnitDivisibility.tenantId),
  eq(productUnits.unitId, variantUnitDivisibility.unitId),
);
const currentRule = and(
  eq(productUnitRuleRevisions.tenantId, productUnits.tenantId),
  eq(productUnitRuleRevisions.unitId, productUnits.unitId),
  eq(productUnitRuleRevisions.revision, productUnits.currentRuleRevision),
);

/** Covers a missing head or rule only for the exact key its parent named in the same statement. Each row once. */
const addUnits = (
  loads: CatalogRowLoads,
  variantIds: readonly string[],
  {
    rules,
    targets,
    units,
  }: {
    readonly rules: readonly (typeof productUnitRuleRevisions.$inferSelect)[];
    readonly targets: readonly (typeof variantUnitDivisibility.$inferSelect)[];
    readonly units: readonly (typeof productUnits.$inferSelect)[];
  },
) => {
  loads.add({ coverages: [by('variantId', variantIds)], rows: targets, table: 'variantUnitDivisibility' });
  loads.add({
    coverages: [
      by(
        'unitId',
        targets.map(({ unitId }) => unitId),
      ),
    ],
    rows: units,
    table: 'productUnits',
  });
  loads.add({
    coverages: [
      {
        columns: ['unitId', 'revision'],
        keys: units.map(({ currentRuleRevision, unitId }) => [unitId, currentRuleRevision]),
      },
    ],
    rows: rules,
    table: 'productUnitRuleRevisions',
  });
};

/**
 * Every further fact of the assessed Products and Variants, read after the locks are held. A Product is loaded as
 * untyped only when this later snapshot has no assignment of it either.
 */
const loadFacts = Effect.fn('CatalogSelectionRows.loadFacts')(function* loadFacts(
  { loads, tenantId, transaction }: Load,
  targets: { readonly products: readonly string[]; readonly variants: readonly string[] },
  { assignments, typeRevisions }: Effect.Success<ReturnType<typeof loadLocked>>,
) {
  const { products: productIds, variants: variantIds } = targets;
  const [facts] = yield* readSelectionFacts(transaction, tenantId, { productIds, typeRevisions, variantIds });
  // An aggregate without a group answers exactly one row. Without it nothing more is loaded and every question queries.
  if (facts === undefined) {
    return;
  }
  const lockedIds = assignments.map((row) => row.productId);
  const assigned = new Set([...lockedIds, ...facts.assigned.map((row) => row.productId)]);
  const untypedIds = productIds.filter((productId) => !assigned.has(productId));
  loads.add({
    coverages: [by('productId', [...lockedIds, ...untypedIds])],
    rows: assignments,
    table: 'productTypeAssignments',
  });
  loads.add({
    coverages: [{ columns: ['productTypeId', 'revision'], keys: typeRevisions }],
    rows: facts.rules,
    table: 'productTypeRevisionAttributes',
  });
  addValues(loads, productIds, {
    items: facts.items,
    revisions: facts.revisions,
    sets: facts.sets,
    vocabulary: facts.vocabulary,
    vocabularyRevisions: facts.vocabularyRevisions,
  });
  addAxisFacts(loads, productIds, facts);
  addDefinitions(loads, facts);
  loads.add({
    coverages: [by('productId', untypedIds)],
    rows: facts.untypedDecisions,
    table: 'productTypeUntypedDecisions',
  });
  loads.add({
    coverages: [by('productId', productIds)],
    rows: facts.configurations,
    table: 'productConfigurationDefinitions',
  });
  addUnits(loads, variantIds, {
    rules: facts.unitRules,
    targets: facts.divisibility,
    units: facts.units,
  });
});

/** A fresh, non-locking quantity observation after selection assessment. Never reused between handoff steps. */
export const loadVariantQuantityRows = Effect.fn('CatalogSelectionRows.loadVariantQuantity')(
  function* loadVariantQuantity(
    transaction: ScopedTransaction,
    tenantId: string,
    selections: readonly CatalogSelection[],
  ) {
    const productIds = unique(selections.map(({ productRef }) => productRef.resourceId));
    const variantIds = unique(selections.map(({ variantRef }) => variantRef.resourceId));
    const observedAt = yield* trustedNowAtEarliest.pipe(Effect.mapError(unavailable));
    const rows = yield* transaction
      .select({
        configuration: productConfigurationDefinitions,
        product: products,
        rule: productUnitRuleRevisions,
        target: variantUnitDivisibility,
        unit: productUnits,
        variant: productVariants,
      })
      .from(products)
      .leftJoin(
        productVariants,
        and(
          eq(productVariants.tenantId, products.tenantId),
          eq(productVariants.productId, products.productId),
          inArray(productVariants.variantId, variantIds),
        ),
      )
      .leftJoin(
        variantUnitDivisibility,
        and(
          eq(variantUnitDivisibility.tenantId, productVariants.tenantId),
          eq(variantUnitDivisibility.variantId, productVariants.variantId),
        ),
      )
      .leftJoin(productUnits, unitOfTarget)
      .leftJoin(productUnitRuleRevisions, currentRule)
      .leftJoin(
        productConfigurationDefinitions,
        and(
          eq(productConfigurationDefinitions.tenantId, products.tenantId),
          eq(productConfigurationDefinitions.productId, products.productId),
        ),
      )
      .where(and(eq(products.tenantId, tenantId), inArray(products.productId, productIds)));
    const loads = catalogRowLoads(tenantId);
    loads.add({
      coverages: [by('productId', productIds)],
      rows: distinct(
        rows.map(({ product }) => product),
        (row) => row.productId,
      ),
      table: 'products',
    });
    // A Variant that no asked Product owns is not among the rows: a question about it runs its own query.
    const variants = distinct(rowsOf(rows.map(({ variant }) => variant)), (row) => row.variantId);
    const ownedIds = variants.map((row) => row.variantId);
    loads.add({ coverages: [by('variantId', ownedIds)], rows: variants, table: 'productVariants' });
    loads.add({
      coverages: [by('productId', productIds)],
      rows: distinct(rowsOf(rows.map(({ configuration }) => configuration)), (row) => row.definitionId),
      table: 'productConfigurationDefinitions',
    });
    addUnits(loads, ownedIds, {
      rules: distinct(rowsOf(rows.map(({ rule }) => rule)), (row) => row.unitId),
      targets: distinct(rowsOf(rows.map(({ target }) => target)), (row) => row.variantId),
      units: distinct(rowsOf(rows.map(({ unit }) => unit)), (row) => row.unitId),
    });
    return loads.rows(observedAt);
  },
  Effect.mapError(unavailable),
);

const load = Effect.fn('CatalogSelectionRows.load')(function* load(
  context: Load,
  requests: readonly CatalogSelectionRowsRequest[],
  lockTogether: boolean,
) {
  const targets = yield* loadTargets(
    context,
    requests.map(({ selection }) => selection),
  );
  if (targets.products.length > 0) {
    const locked = yield* loadLocked(context, targets.products);
    if (lockTogether) {
      // Type readiness asks for every Variant of a Product, including retired ones. Lock the full rosters
      // after the Products and Types, in identity order, before loading the facts those locks protect.
      const variants = yield* context.transaction
        .select()
        .from(productVariants)
        .where(
          and(eq(productVariants.tenantId, context.tenantId), inArray(productVariants.productId, targets.products)),
        )
        .orderBy(asc(productVariants.productId), asc(productVariants.variantId))
        .for('share');
      context.loads.add({
        coverages: [
          by('productId', targets.products),
          by(
            'variantId',
            variants.map(({ variantId }) => variantId),
          ),
        ],
        rows: variants,
        table: 'productVariants',
      });
    }
    yield* loadFacts(context, targets, locked);
  }
});

/** One load of the rows behind these selections. Loading again reads the database again. */
export const loadCatalogSelectionRows = Effect.fn('CatalogSelectionRows.loadSelections')(
  function* loadCatalogSelectionRows(
    transaction: ScopedTransaction,
    scope: OperationalScope,
    requests: readonly CatalogSelectionRowsRequest[],
    variantLocks?: CatalogVariantLockWait | 'TOGETHER',
  ) {
    const { tenantId } = scope;
    const loads = catalogRowLoads(tenantId);
    // A selection the rules refuse outright is not read at all.
    const own = requests.filter(({ purpose, selection }) => requestProblem(selection, purpose, tenantId) === null);
    const observedAt = yield* trustedNowAtEarliest.pipe(Effect.mapError(unavailable));
    const variantLockWait = variantLocks === 'TOGETHER' ? undefined : variantLocks;
    yield* load({ loads, tenantId, transaction }, own, variantLocks === 'TOGETHER');
    const productIds = unique(own.map(({ selection }) => selection.productRef.resourceId));
    const categories = {
      productIds: new Set<string>(productIds),
      read: yield* Effect.cached(readCategoryRows(transaction, tenantId, productIds)),
    };
    return { ...loads.rows(observedAt), categories, variantLockWait };
  },
  Effect.mapError(unavailable),
);

/** The value rows of one Product, for the recorded form of each of its Variants. */
export const loadCatalogValueRows = Effect.fn('CatalogSelectionRows.loadRecordedValues')(function* loadCatalogValueRows(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  productId: string,
) {
  const { tenantId } = scope;
  const loads = catalogRowLoads(tenantId);
  const observedAt = yield* trustedNowAtEarliest.pipe(Effect.mapError(unavailable));
  yield* loadValues({ loads, tenantId, transaction }, identities([productId]));
  return loads.rows(observedAt);
}, Effect.mapError(unavailable));

/** What the Current localized name and description of each Product in one locale are read from. */
export const loadCatalogSummaryRows = Effect.fn('CatalogSelectionRows.loadSummaries')(function* loadCatalogSummaryRows(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  productIds: readonly string[],
  locale: string,
) {
  const { tenantId } = scope;
  const loads = catalogRowLoads(tenantId);
  const observedAt = yield* trustedNowAtEarliest.pipe(Effect.mapError(unavailable));
  const ids = identities(productIds);
  const owners = yield* forKeys(ids, (present) =>
    transaction
      .select()
      .from(products)
      .where(and(eq(products.tenantId, tenantId), inArray(products.productId, present))),
  );
  loads.add({ coverages: [by('productId', ids)], rows: owners, table: 'products' });
  const facts = yield* forKeys(ids, (present) =>
    transaction
      .select()
      .from(productLocalizedFacts)
      .where(
        and(
          eq(productLocalizedFacts.tenantId, tenantId),
          inArray(productLocalizedFacts.productId, present),
          eq(productLocalizedFacts.locale, locale),
        ),
      ),
  );
  loads.add({
    coverages: [by('productId', ids)],
    rows: facts,
    table: 'productLocalizedFacts',
  });
  const current = uniquePairs(facts.map((row) => [row.productId, row.currentRevision]));
  const revisions = yield* forKeys(current, (pairs) =>
    transaction
      .select()
      .from(productLocalizedFactRevisions)
      .where(
        and(
          eq(productLocalizedFactRevisions.tenantId, tenantId),
          anyPair(productLocalizedFactRevisions.productId, productLocalizedFactRevisions.revision, pairs),
          eq(productLocalizedFactRevisions.locale, locale),
        ),
      ),
  );
  loads.add({
    coverages: [{ columns: ['productId', 'revision'], keys: current }],
    rows: revisions,
    table: 'productLocalizedFactRevisions',
  });
  return loads.rows(observedAt);
}, Effect.mapError(unavailable));
