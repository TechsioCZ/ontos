/*
 * Loads, in a number of queries that does not grow with the number of selections, most rows the selection assessment
 * reads for them. The loader decides nothing: the rules answer from these rows or query for themselves. What it must
 * get right is the locking, because a rule's `for share` question answered from loaded rows takes no lock of its own.
 * So it locks only what every assessment that gets past the target checks locks first: the Product, its Product Type
 * assignment, Type and Type revision. A lock the rules reach only for some outcomes stays with the rule's own query:
 * the Product's Variants, one query for each Product, and the Category classification.
 */
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { DateTime, Effect } from 'effect';

import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import {
  attributeDefinitionRevisions,
  attributeDefinitions,
  attributeValueItems,
  attributeValueRevisions,
  attributeValueSets,
  controlledAttributeValueRevisions,
  controlledAttributeValues,
  productAttributeApplicability,
  productAttributeApplicabilityRevisions,
  productConfigurationDefinitions,
  productLocalizedFactRevisions,
  productLocalizedFacts,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypeUntypedDecisions,
  productTypes,
  productUnitRuleRevisions,
  productUnits,
  productVariantAxes,
  productVariantAxisAllowanceEvents,
  productVariantAxisAllowedValues,
  productVariantAxisEvents,
  productVariants,
  products,
  setCompositions,
  variantUnitDivisibility,
} from '../database/schema.ts';
import { catalogRowLoads } from './catalog-rows.ts';
import { requestProblem } from './catalog-selection-current-basis.ts';
import type { CatalogRowLoads, CatalogVariantLockWait } from './catalog-rows.ts';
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

type Pair = readonly [string, number];

const uniquePairs = (pairs: readonly Pair[]): Pair[] => [
  ...new Map(pairs.map((pair) => [pair.join('|'), pair] as const)).values(),
];

const anyPair = (first: PgColumn, second: PgColumn, pairs: readonly Pair[]): SQL | undefined =>
  or(...pairs.map(([left, right]) => and(eq(first, left), eq(second, right))));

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
  const productRows = yield* forKeys(identities(selections.map(({ productRef }) => productRef.resourceId)), (ids) =>
    transaction
      .select({ lifecycleState: products.lifecycleState, productId: products.productId })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), inArray(products.productId, ids))),
  );
  // Only preload dependencies for active parents. The rules read other targets directly,
  // stopping at a missing Product before any Variant or Set lookup.
  const activeProducts = new Set(
    productRows.flatMap((row) => (row.lifecycleState === 'ACTIVE' ? [row.productId] : [])),
  );
  const productIds = [...activeProducts];
  const variantIds = identities(
    selections.flatMap(({ productRef, variantRef }) =>
      activeProducts.has(productRef.resourceId) ? [variantRef.resourceId] : [],
    ),
  );
  // One transaction connection: the reads stay sequential.
  const [variantRows, sets] = yield* Effect.all(
    [
      forKeys(variantIds, (ids) =>
        transaction
          .select()
          .from(productVariants)
          .where(and(eq(productVariants.tenantId, tenantId), inArray(productVariants.variantId, ids))),
      ),
      forKeys(productIds, (ids) =>
        transaction
          .select()
          .from(setCompositions)
          .where(and(eq(setCompositions.tenantId, tenantId), inArray(setCompositions.productId, ids))),
      ),
    ],
    { concurrency: 1 },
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
  loads.add({
    coverages: [by('variantId', variantIds)],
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
 * The first locking reads of the assessment, in the order it takes them for one selection, over every selection at
 * once: Product, Product Type assignment, Type and Type revision. Each table's rows are locked in identity order and
 * stay locked until the caller's transaction ends.
 */
const loadLocked = Effect.fn('CatalogSelectionRows.loadLocked')(function* loadLocked(
  { loads, tenantId, transaction }: Load,
  assessedIds: readonly string[],
) {
  const lockedProducts = yield* forKeys(assessedIds, (ids) =>
    transaction
      .select()
      .from(products)
      .where(and(eq(products.tenantId, tenantId), inArray(products.productId, ids)))
      .orderBy(asc(products.productId))
      .for('share'),
  );
  // Only locked Products answer from here, so a locking read of any other one still locks it.
  loads.add({
    coverages: [by('productId', assessedIds)],
    rows: lockedProducts,
    table: 'products',
  });
  const assignments = yield* forKeys(assessedIds, (ids) =>
    transaction
      .select()
      .from(productTypeAssignments)
      .where(and(eq(productTypeAssignments.tenantId, tenantId), inArray(productTypeAssignments.productId, ids)))
      .orderBy(asc(productTypeAssignments.productId))
      .for('share'),
  );
  loads.add({
    coverages: [by('productId', assessedIds)],
    rows: assignments,
    table: 'productTypeAssignments',
  });
  const typeIds = unique(assignments.map((row) => row.productTypeId));
  const types = yield* forKeys(typeIds, (ids) =>
    transaction
      .select()
      .from(productTypes)
      .where(and(eq(productTypes.tenantId, tenantId), inArray(productTypes.productTypeId, ids)))
      .orderBy(asc(productTypes.productTypeId))
      .for('share'),
  );
  loads.add({
    coverages: [by('productTypeId', typeIds)],
    rows: types,
    table: 'productTypes',
  });
  const typeRevisions = uniquePairs(types.map((row) => [row.productTypeId, row.currentRevision]));
  const revisions = yield* forKeys(typeRevisions, (pairs) =>
    transaction
      .select()
      .from(productTypeRevisions)
      .where(
        and(
          eq(productTypeRevisions.tenantId, tenantId),
          anyPair(productTypeRevisions.productTypeId, productTypeRevisions.revision, pairs),
        ),
      )
      .orderBy(asc(productTypeRevisions.productTypeId))
      .for('share'),
  );
  loads.add({
    coverages: [{ columns: ['productTypeId', 'revision'], keys: typeRevisions }],
    rows: revisions,
    table: 'productTypeRevisions',
  });
  return { assignedIds: assignments.map((row) => row.productId), typeRevisions };
});

/** The Current values of the assessed Products, with their sets, items and vocabulary. */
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
  loads.add({ coverages: [by('productId', productIds)], rows: valueSets, table: 'attributeValueSets' });
  loads.add({
    coverages: [
      {
        columns: ['attributeValueSetId', 'revision'],
        keys: valueSets.map((row) => [row.attributeValueSetId, row.currentRevision]),
      },
    ],
    rows: heads.flatMap(({ revision }) => (revision === null ? [] : [revision])),
    table: 'attributeValueRevisions',
  });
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
  const items = values.map(({ item }) => item);
  loads.add({ coverages: [by('attributeValueSetId', setIds)], rows: items, table: 'attributeValueItems' });
  // More than one item can name the same value; each owner row must still appear only once.
  const vocabulary = new Map(
    values.flatMap(({ value }) => (value === null ? [] : [[value.controlledAttributeValueId, value] as const])),
  );
  const revisions = new Map(
    values.flatMap(({ revision }) =>
      revision === null ? [] : [[revision.controlledAttributeValueId, revision] as const],
    ),
  );
  loads.add({
    coverages: [
      by(
        'controlledAttributeValueId',
        items.flatMap(({ controlledAttributeValueId }) =>
          controlledAttributeValueId === null ? [] : [controlledAttributeValueId],
        ),
      ),
    ],
    rows: [...vocabulary.values()],
    table: 'controlledAttributeValues',
  });
  loads.add({
    coverages: [
      {
        columns: ['controlledAttributeValueId', 'revision'],
        keys: [...vocabulary.values()].map((row) => [row.controlledAttributeValueId, row.currentRevision]),
      },
    ],
    rows: [...revisions.values()],
    table: 'controlledAttributeValueRevisions',
  });
  return valueSets.map((row) => row.attributeDefinitionId);
});

/** Axes, their history, Product-specific allowances and applicability of the assessed Products. */
const loadAxisFacts = Effect.fn('CatalogSelectionRows.loadAxisFacts')(function* loadAxisFacts(
  { loads, tenantId, transaction }: Load,
  productIds: readonly string[],
) {
  const coverages = [by('productId', productIds)];
  const axes = yield* forKeys(productIds, (ids) =>
    transaction
      .select()
      .from(productVariantAxes)
      .where(and(eq(productVariantAxes.tenantId, tenantId), inArray(productVariantAxes.productId, ids)))
      .orderBy(asc(productVariantAxes.productId), asc(productVariantAxes.ordinal)),
  );
  // An untyped Product's locking read of its axes is answered here too: it is reached only when there is none.
  loads.add({ coverages, rows: axes, table: 'productVariantAxes' });
  const events = yield* forKeys(productIds, (ids) =>
    transaction
      .select()
      .from(productVariantAxisEvents)
      .where(and(eq(productVariantAxisEvents.tenantId, tenantId), inArray(productVariantAxisEvents.productId, ids)))
      .orderBy(desc(productVariantAxisEvents.axisRevision)),
  );
  loads.add({ coverages, rows: events, table: 'productVariantAxisEvents' });
  const allowanceEvents = yield* forKeys(productIds, (ids) =>
    transaction
      .select()
      .from(productVariantAxisAllowanceEvents)
      .where(
        and(
          eq(productVariantAxisAllowanceEvents.tenantId, tenantId),
          inArray(productVariantAxisAllowanceEvents.productId, ids),
        ),
      )
      .orderBy(desc(productVariantAxisAllowanceEvents.allowanceRevision)),
  );
  loads.add({ coverages, rows: allowanceEvents, table: 'productVariantAxisAllowanceEvents' });
  // Descending revisions: the first event of an axis is its Current one.
  const current = new Map<string, (typeof allowanceEvents)[number]>();
  for (const event of allowanceEvents) {
    const axis = `${event.productId}|${event.attributeDefinitionId}`;
    if (!current.has(axis)) {
      current.set(axis, event);
    }
  }
  const allowances = [...current.values()];
  const allowed = yield* forKeys(allowances, (present) =>
    transaction
      .select()
      .from(productVariantAxisAllowedValues)
      .where(
        and(
          eq(productVariantAxisAllowedValues.tenantId, tenantId),
          or(
            ...present.map((event) =>
              and(
                eq(productVariantAxisAllowedValues.productId, event.productId),
                eq(productVariantAxisAllowedValues.attributeDefinitionId, event.attributeDefinitionId),
                eq(productVariantAxisAllowedValues.allowanceRevision, event.allowanceRevision),
              ),
            ),
          ),
        ),
      ),
  );
  loads.add({
    coverages: [
      {
        columns: ['productId', 'attributeDefinitionId', 'allowanceRevision'],
        keys: allowances.map((event) => [event.productId, event.attributeDefinitionId, event.allowanceRevision]),
      },
    ],
    rows: allowed,
    table: 'productVariantAxisAllowedValues',
  });
  const applicable = yield* forKeys(productIds, (ids) =>
    transaction
      .select({ head: productAttributeApplicability, revision: productAttributeApplicabilityRevisions })
      .from(productAttributeApplicability)
      .leftJoin(
        productAttributeApplicabilityRevisions,
        and(
          eq(productAttributeApplicabilityRevisions.tenantId, productAttributeApplicability.tenantId),
          eq(productAttributeApplicabilityRevisions.productId, productAttributeApplicability.productId),
          eq(
            productAttributeApplicabilityRevisions.attributeDefinitionId,
            productAttributeApplicability.attributeDefinitionId,
          ),
          eq(productAttributeApplicabilityRevisions.revision, productAttributeApplicability.currentRevision),
        ),
      )
      .where(
        and(
          eq(productAttributeApplicability.tenantId, tenantId),
          inArray(productAttributeApplicability.productId, ids),
        ),
      ),
  );
  const applicability = applicable.map(({ head }) => head);
  loads.add({ coverages, rows: applicability, table: 'productAttributeApplicability' });
  loads.add({
    coverages: [
      {
        columns: ['productId', 'attributeDefinitionId', 'revision'],
        keys: applicability.map((row) => [row.productId, row.attributeDefinitionId, row.currentRevision]),
      },
    ],
    rows: applicable.flatMap(({ revision }) => (revision === null ? [] : [revision])),
    table: 'productAttributeApplicabilityRevisions',
  });
  return axes;
});

/** The definitions named by values, axes and rules, at their Current and axis-pinned revisions. */
const loadDefinitions = Effect.fn('CatalogSelectionRows.loadDefinitions')(function* loadDefinitions(
  { loads, tenantId, transaction }: Load,
  definitionIds: readonly string[],
  pinned: readonly Pair[],
) {
  const definitions = yield* forKeys(definitionIds, (ids) =>
    transaction
      .select()
      .from(attributeDefinitions)
      .where(
        and(eq(attributeDefinitions.tenantId, tenantId), inArray(attributeDefinitions.attributeDefinitionId, ids)),
      ),
  );
  loads.add({
    coverages: [by('attributeDefinitionId', definitionIds)],
    rows: definitions,
    table: 'attributeDefinitions',
  });
  const wanted = uniquePairs([
    ...definitions.map((row): Pair => [row.attributeDefinitionId, row.currentRevision]),
    ...pinned,
  ]);
  const revisions = yield* forKeys(wanted, (pairs) =>
    transaction
      .select()
      .from(attributeDefinitionRevisions)
      .where(
        and(
          eq(attributeDefinitionRevisions.tenantId, tenantId),
          anyPair(attributeDefinitionRevisions.attributeDefinitionId, attributeDefinitionRevisions.revision, pairs),
        ),
      ),
  );
  loads.add({
    coverages: [{ columns: ['attributeDefinitionId', 'revision'], keys: wanted }],
    rows: revisions,
    table: 'attributeDefinitionRevisions',
  });
});

const unitOfTarget = and(
  eq(productUnits.tenantId, variantUnitDivisibility.tenantId),
  eq(productUnits.unitId, variantUnitDivisibility.unitId),
);
const currentRule = and(
  eq(productUnitRuleRevisions.tenantId, productUnits.tenantId),
  eq(productUnitRuleRevisions.unitId, productUnits.unitId),
  eq(productUnitRuleRevisions.revision, productUnits.currentRuleRevision),
);
const quantityColumns = { rule: productUnitRuleRevisions, target: variantUnitDivisibility, unit: productUnits };

// A Unit can be shared by several targets. Keep each joined head once, and cover a missing
// head or rule only for the exact key its parent named in the same statement.
const addUnits = (
  loads: CatalogRowLoads,
  variantIds: readonly string[],
  rows: readonly {
    readonly rule: typeof productUnitRuleRevisions.$inferSelect | null;
    readonly target: typeof variantUnitDivisibility.$inferSelect | null;
    readonly unit: typeof productUnits.$inferSelect | null;
  }[],
) => {
  const targets = rows.flatMap(({ target }) => (target === null ? [] : [target]));
  const units = new Map(rows.flatMap(({ unit }) => (unit === null ? [] : [[unit.unitId, unit] as const])));
  const rules = new Map(rows.flatMap(({ rule }) => (rule === null ? [] : [[rule.unitId, rule] as const])));
  loads.add({ coverages: [by('variantId', variantIds)], rows: targets, table: 'variantUnitDivisibility' });
  loads.add({
    coverages: [
      by(
        'unitId',
        targets.map(({ unitId }) => unitId),
      ),
    ],
    rows: [...units.values()],
    table: 'productUnits',
  });
  loads.add({
    coverages: [
      {
        columns: ['unitId', 'revision'],
        keys: [...units.values()].map(({ currentRuleRevision, unitId }) => [unitId, currentRuleRevision]),
      },
    ],
    rows: [...rules.values()],
    table: 'productUnitRuleRevisions',
  });
};

const loadUnits = Effect.fn('CatalogSelectionRows.loadUnits')(function* loadUnits(
  { loads, tenantId, transaction }: Load,
  variantIds: readonly string[],
) {
  const rows = yield* forKeys(variantIds, (ids) =>
    transaction
      .select(quantityColumns)
      .from(variantUnitDivisibility)
      .leftJoin(productUnits, unitOfTarget)
      .leftJoin(productUnitRuleRevisions, currentRule)
      .where(and(eq(variantUnitDivisibility.tenantId, tenantId), inArray(variantUnitDivisibility.variantId, ids))),
  );
  addUnits(loads, variantIds, rows);
});

/** A fresh, non-locking quantity observation after selection assessment. Never reused between handoff steps. */
export const loadVariantQuantityRows = Effect.fn('CatalogSelectionRows.loadVariantQuantity')(
  function* loadVariantQuantity(transaction: ScopedTransaction, tenantId: string, selection: CatalogSelection) {
    const productId = selection.productRef.resourceId;
    const variantId = selection.variantRef.resourceId;
    const observedAt = yield* DateTime.now;
    const rows = yield* transaction
      .select({ ...quantityColumns, product: products, variant: productVariants })
      .from(products)
      .leftJoin(
        productVariants,
        and(eq(productVariants.tenantId, products.tenantId), eq(productVariants.variantId, variantId)),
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
      .where(and(eq(products.tenantId, tenantId), eq(products.productId, productId)));
    const loads = catalogRowLoads(tenantId);
    loads.add({
      coverages: [by('productId', [productId])],
      rows: rows.map(({ product }) => product),
      table: 'products',
    });
    loads.add({
      coverages: [by('variantId', [variantId])],
      rows: rows.flatMap(({ variant }) => (variant === null ? [] : [variant])),
      table: 'productVariants',
    });
    addUnits(loads, [variantId], rows);
    return loads.rows(observedAt);
  },
  Effect.mapError(unavailable),
);

const load = Effect.fn('CatalogSelectionRows.load')(function* load(
  context: Load,
  requests: readonly CatalogSelectionRowsRequest[],
) {
  const { loads, tenantId, transaction } = context;
  const targets = yield* loadTargets(
    context,
    requests.map(({ selection }) => selection),
  );
  const productIds = targets.products;
  const { assignedIds, typeRevisions } = yield* loadLocked(context, productIds);
  const typed = new Set(assignedIds);
  const untypedIds = productIds.filter((productId) => !typed.has(productId));
  const rules = yield* forKeys(typeRevisions, (pairs) =>
    transaction
      .select()
      .from(productTypeRevisionAttributes)
      .where(
        and(
          eq(productTypeRevisionAttributes.tenantId, tenantId),
          anyPair(productTypeRevisionAttributes.productTypeId, productTypeRevisionAttributes.revision, pairs),
        ),
      )
      .orderBy(asc(productTypeRevisionAttributes.attributeDefinitionId), asc(productTypeRevisionAttributes.level)),
  );
  loads.add({
    coverages: [{ columns: ['productTypeId', 'revision'], keys: typeRevisions }],
    rows: rules,
    table: 'productTypeRevisionAttributes',
  });
  // One transaction connection: the reads stay sequential.
  const [valueDefinitionIds, axisRows] = yield* Effect.all(
    [loadValues(context, productIds), loadAxisFacts(context, productIds)],
    { concurrency: 1 },
  );
  yield* loadDefinitions(
    context,
    unique([
      ...valueDefinitionIds,
      ...axisRows.map((row) => row.attributeDefinitionId),
      ...rules.map((row) => row.attributeDefinitionId),
    ]),
    axisRows.flatMap((row) =>
      row.definitionRevision === null ? [] : [[row.attributeDefinitionId, row.definitionRevision] as const],
    ),
  );
  const decisions = yield* forKeys(untypedIds, (ids) =>
    transaction
      .select()
      .from(productTypeUntypedDecisions)
      .where(
        and(eq(productTypeUntypedDecisions.tenantId, tenantId), inArray(productTypeUntypedDecisions.productId, ids)),
      )
      .orderBy(desc(productTypeUntypedDecisions.decisionRevision)),
  );
  loads.add({
    coverages: [by('productId', untypedIds)],
    rows: decisions,
    table: 'productTypeUntypedDecisions',
  });
  const configurations = yield* forKeys(productIds, (ids) =>
    transaction
      .select()
      .from(productConfigurationDefinitions)
      .where(
        and(
          eq(productConfigurationDefinitions.tenantId, tenantId),
          inArray(productConfigurationDefinitions.productId, ids),
        ),
      ),
  );
  loads.add({
    coverages: [by('productId', productIds)],
    rows: configurations,
    table: 'productConfigurationDefinitions',
  });
  yield* loadUnits(context, targets.variants);
});

/** One load of the rows behind these selections. Loading again reads the database again. */
export const loadCatalogSelectionRows = Effect.fn('CatalogSelectionRows.loadSelections')(
  function* loadCatalogSelectionRows(
    transaction: ScopedTransaction,
    scope: OperationalScope,
    requests: readonly CatalogSelectionRowsRequest[],
    variantLockWait?: CatalogVariantLockWait,
  ) {
    const { tenantId } = scope;
    const loads = catalogRowLoads(tenantId);
    // A selection the rules refuse outright is not read at all.
    const own = requests.filter(({ purpose, selection }) => requestProblem(selection, purpose, tenantId) === null);
    const observedAt = yield* DateTime.now;
    yield* load({ loads, tenantId, transaction }, own);
    return { ...loads.rows(observedAt), variantLockWait };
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
  const observedAt = yield* DateTime.now;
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
  const observedAt = yield* DateTime.now;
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
