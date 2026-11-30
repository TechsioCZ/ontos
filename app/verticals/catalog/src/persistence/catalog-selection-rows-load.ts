/*
 * Loads, in a number of queries that does not grow with the number of selections, the rows the selection assessment
 * reads for them. The loader decides nothing: the rules answer from these rows or query for themselves. What it must
 * get right is the locking, because a rule's `for share` question answered from loaded rows takes no lock of its own.
 */
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { DateTime, Effect } from 'effect';

import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { catalogSelectionPurposeRequiresCategory } from '../../shared/domain/catalog-selection-purpose.ts';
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
  productCategories,
  productCategoryAssignments,
  productCategoryHierarchyRevisions,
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
import { validRequest } from './catalog-selection-current-basis.ts';
import type { CatalogRowLoads } from './catalog-rows.ts';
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
  const productIds = identities(selections.map(({ productRef }) => productRef.resourceId));
  const variantIds = identities(selections.map(({ variantRef }) => variantRef.resourceId));
  // One transaction connection: the reads stay sequential.
  const [productRows, variantRows, sets] = yield* Effect.all(
    [
      forKeys(productIds, (ids) =>
        transaction
          .select()
          .from(products)
          .where(and(eq(products.tenantId, tenantId), inArray(products.productId, ids))),
      ),
      forKeys([...productIds, ...variantIds], () =>
        transaction
          .select()
          .from(productVariants)
          .where(
            and(
              eq(productVariants.tenantId, tenantId),
              or(inArray(productVariants.productId, productIds), inArray(productVariants.variantId, variantIds)),
            ),
          )
          .orderBy(asc(productVariants.createdAt), asc(productVariants.variantId)),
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

  const activeProducts = new Set(
    productRows.flatMap((row) => (row.lifecycleState === 'ACTIVE' ? [row.productId] : [])),
  );
  const setOwners = new Set(sets.map((row) => row.productId));
  const variantOwners = new Map(
    variantRows.flatMap((row) => (row.lifecycleState === 'ACTIVE' ? [[row.variantId, row.productId] as const] : [])),
  );
  // Only these go on to the locking reads; the rules stop before them for every other selection.
  const assessed = selections.filter(
    ({ productRef, setComposition, variantRef }) =>
      activeProducts.has(productRef.resourceId) &&
      variantOwners.get(variantRef.resourceId) === productRef.resourceId &&
      (setComposition !== undefined || !setOwners.has(productRef.resourceId)),
  );
  return {
    productRows,
    products: identities(assessed.map(({ productRef }) => productRef.resourceId)),
    variantIds,
    variantRows,
    variants: identities(assessed.map(({ variantRef }) => variantRef.resourceId)),
  };
});

type Targets = Effect.Success<ReturnType<typeof loadTargets>>;

/**
 * The locking reads of the assessment, in the order it takes them for one selection, over every selection at once:
 * Product, Product Type assignment, Type, Type revision, Variants and, without a Type, Variant Axes. The rows are
 * locked in identity order and stay locked until the caller's transaction ends.
 */
const loadLocked = Effect.fn('CatalogSelectionRows.loadLocked')(function* loadLocked(
  { loads, tenantId, transaction }: Load,
  targets: Targets,
) {
  const assessedIds = targets.products;
  const locked = new Set(assessedIds);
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
  const lockedVariants = yield* forKeys(assessedIds, (ids) =>
    transaction
      .select()
      .from(productVariants)
      .where(and(eq(productVariants.tenantId, tenantId), inArray(productVariants.productId, ids)))
      .orderBy(asc(productVariants.createdAt), asc(productVariants.variantId))
      .for('share'),
  );
  loads.add({
    coverages: [by('productId', assessedIds), by('variantId', targets.variantIds)],
    rows: [...targets.variantRows.filter((row) => !locked.has(row.productId)), ...lockedVariants],
    table: 'productVariants',
  });
  const typed = new Set(assignments.map((row) => row.productId));
  const untypedIds = assessedIds.filter((productId) => !typed.has(productId));
  const axes = (ids: string[]) =>
    transaction
      .select()
      .from(productVariantAxes)
      .where(and(eq(productVariantAxes.tenantId, tenantId), inArray(productVariantAxes.productId, ids)))
      .orderBy(asc(productVariantAxes.productId), asc(productVariantAxes.ordinal));
  const [untypedAxes, typedAxes] = yield* Effect.all(
    [
      forKeys(untypedIds, (ids) => axes(ids).for('share')),
      forKeys(
        assessedIds.filter((productId) => typed.has(productId)),
        axes,
      ),
    ],
    { concurrency: 1 },
  );
  const axisRows = [...untypedAxes, ...typedAxes];
  loads.add({
    coverages: [by('productId', assessedIds)],
    rows: axisRows,
    table: 'productVariantAxes',
  });
  return { axisRows, typeRevisions, untypedIds };
});

/** The Current values of the assessed Products, with their sets, items and vocabulary. */
const loadValues = Effect.fn('CatalogSelectionRows.loadValues')(function* loadValues(
  { loads, tenantId, transaction }: Load,
  productIds: readonly string[],
) {
  const valueSets = yield* forKeys(productIds, (ids) =>
    transaction
      .select()
      .from(attributeValueSets)
      .where(and(eq(attributeValueSets.tenantId, tenantId), inArray(attributeValueSets.productId, ids)))
      .orderBy(asc(attributeValueSets.attributeValueSetId)),
  );
  loads.add({
    coverages: [by('productId', productIds)],
    rows: valueSets,
    table: 'attributeValueSets',
  });
  const setRevisions = uniquePairs(valueSets.map((row) => [row.attributeValueSetId, row.currentRevision]));
  const valueRevisions = yield* forKeys(setRevisions, (pairs) =>
    transaction
      .select()
      .from(attributeValueRevisions)
      .where(
        and(
          eq(attributeValueRevisions.tenantId, tenantId),
          anyPair(attributeValueRevisions.attributeValueSetId, attributeValueRevisions.revision, pairs),
        ),
      ),
  );
  loads.add({
    coverages: [{ columns: ['attributeValueSetId', 'revision'], keys: setRevisions }],
    rows: valueRevisions,
    table: 'attributeValueRevisions',
  });
  const setIds = valueSets.map((row) => row.attributeValueSetId);
  const items = yield* forKeys(setIds, (ids) =>
    transaction
      .select()
      .from(attributeValueItems)
      .where(and(eq(attributeValueItems.tenantId, tenantId), inArray(attributeValueItems.attributeValueSetId, ids)))
      .orderBy(asc(attributeValueItems.attributeValueSetId), asc(attributeValueItems.ordinal)),
  );
  loads.add({
    coverages: [by('attributeValueSetId', setIds)],
    rows: items,
    table: 'attributeValueItems',
  });
  const vocabularyIds = unique(
    items.flatMap((row) => (row.controlledAttributeValueId === null ? [] : [row.controlledAttributeValueId])),
  );
  const vocabulary = yield* forKeys(vocabularyIds, (ids) =>
    transaction
      .select()
      .from(controlledAttributeValues)
      .where(
        and(
          eq(controlledAttributeValues.tenantId, tenantId),
          inArray(controlledAttributeValues.controlledAttributeValueId, ids),
        ),
      ),
  );
  loads.add({
    coverages: [by('controlledAttributeValueId', vocabularyIds)],
    rows: vocabulary,
    table: 'controlledAttributeValues',
  });
  const vocabularyRevisions = uniquePairs(
    vocabulary.map((row) => [row.controlledAttributeValueId, row.currentRevision]),
  );
  const revisions = yield* forKeys(vocabularyRevisions, (pairs) =>
    transaction
      .select()
      .from(controlledAttributeValueRevisions)
      .where(
        and(
          eq(controlledAttributeValueRevisions.tenantId, tenantId),
          anyPair(
            controlledAttributeValueRevisions.controlledAttributeValueId,
            controlledAttributeValueRevisions.revision,
            pairs,
          ),
        ),
      ),
  );
  loads.add({
    coverages: [{ columns: ['controlledAttributeValueId', 'revision'], keys: vocabularyRevisions }],
    rows: revisions,
    table: 'controlledAttributeValueRevisions',
  });
  return valueSets.map((row) => row.attributeDefinitionId);
});

/** Axis history, Product-specific allowances and applicability of the assessed Products. */
const loadAxisFacts = Effect.fn('CatalogSelectionRows.loadAxisFacts')(function* loadAxisFacts(
  { loads, tenantId, transaction }: Load,
  productIds: readonly string[],
) {
  const coverages = [by('productId', productIds)];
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
  const applicability = yield* forKeys(productIds, (ids) =>
    transaction
      .select()
      .from(productAttributeApplicability)
      .where(
        and(
          eq(productAttributeApplicability.tenantId, tenantId),
          inArray(productAttributeApplicability.productId, ids),
        ),
      ),
  );
  loads.add({ coverages, rows: applicability, table: 'productAttributeApplicability' });
  const applicabilityRevisions = yield* forKeys(applicability, (present) =>
    transaction
      .select()
      .from(productAttributeApplicabilityRevisions)
      .where(
        and(
          eq(productAttributeApplicabilityRevisions.tenantId, tenantId),
          or(
            ...present.map((row) =>
              and(
                eq(productAttributeApplicabilityRevisions.productId, row.productId),
                eq(productAttributeApplicabilityRevisions.attributeDefinitionId, row.attributeDefinitionId),
                eq(productAttributeApplicabilityRevisions.revision, row.currentRevision),
              ),
            ),
          ),
        ),
      ),
  );
  loads.add({
    coverages: [
      {
        columns: ['productId', 'attributeDefinitionId', 'revision'],
        keys: applicability.map((row) => [row.productId, row.attributeDefinitionId, row.currentRevision]),
      },
    ],
    rows: applicabilityRevisions,
    table: 'productAttributeApplicabilityRevisions',
  });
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

/** The Unit and divisibility of each assessed Variant. */
const loadUnits = Effect.fn('CatalogSelectionRows.loadUnits')(function* loadUnits(
  { loads, tenantId, transaction }: Load,
  variantIds: readonly string[],
) {
  const targets = yield* forKeys(variantIds, (ids) =>
    transaction
      .select()
      .from(variantUnitDivisibility)
      .where(and(eq(variantUnitDivisibility.tenantId, tenantId), inArray(variantUnitDivisibility.variantId, ids))),
  );
  loads.add({
    coverages: [by('variantId', variantIds)],
    rows: targets,
    table: 'variantUnitDivisibility',
  });
  const unitIds = unique(targets.map((row) => row.unitId));
  const units = yield* forKeys(unitIds, (ids) =>
    transaction
      .select()
      .from(productUnits)
      .where(and(eq(productUnits.tenantId, tenantId), inArray(productUnits.unitId, ids))),
  );
  loads.add({ coverages: [by('unitId', unitIds)], rows: units, table: 'productUnits' });
  const ruleRevisions = uniquePairs(units.map((row) => [row.unitId, row.currentRuleRevision]));
  const rules = yield* forKeys(ruleRevisions, (pairs) =>
    transaction
      .select()
      .from(productUnitRuleRevisions)
      .where(
        and(
          eq(productUnitRuleRevisions.tenantId, tenantId),
          anyPair(productUnitRuleRevisions.unitId, productUnitRuleRevisions.revision, pairs),
        ),
      ),
  );
  loads.add({
    coverages: [{ columns: ['unitId', 'revision'], keys: ruleRevisions }],
    rows: rules,
    table: 'productUnitRuleRevisions',
  });
});

/** Classification is read last, so its shared hierarchy lock is taken after every Product-level lock. */
const loadClassification = Effect.fn('CatalogSelectionRows.loadClassification')(function* loadClassification(
  { loads, tenantId, transaction }: Load,
  productIds: readonly string[],
) {
  if (productIds.length === 0) {
    return;
  }
  const wholeTenant = [{ columns: [], keys: [[]] }];
  const hierarchy = yield* transaction
    .select()
    .from(productCategoryHierarchyRevisions)
    .where(eq(productCategoryHierarchyRevisions.tenantId, tenantId))
    .for('share');
  loads.add({ coverages: wholeTenant, rows: hierarchy, table: 'productCategoryHierarchyRevisions' });
  const assignments = yield* transaction
    .select()
    .from(productCategoryAssignments)
    .where(
      and(
        eq(productCategoryAssignments.tenantId, tenantId),
        inArray(productCategoryAssignments.productId, [...productIds]),
      ),
    )
    .orderBy(asc(productCategoryAssignments.categoryId));
  loads.add({
    coverages: [by('productId', productIds)],
    rows: assignments,
    table: 'productCategoryAssignments',
  });
  const categories = yield* transaction
    .select()
    .from(productCategories)
    .where(eq(productCategories.tenantId, tenantId))
    .orderBy(asc(productCategories.categoryId));
  loads.add({ coverages: wholeTenant, rows: categories, table: 'productCategories' });
});

const load = Effect.fn('CatalogSelectionRows.load')(function* load(
  context: Load,
  requests: readonly CatalogSelectionRowsRequest[],
) {
  const { loads, tenantId, transaction } = context;
  const targets = yield* loadTargets(
    context,
    requests.map(({ selection }) => selection),
  );
  const { axisRows, typeRevisions, untypedIds } = yield* loadLocked(context, targets);
  const productIds = targets.products;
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
  const valueDefinitionIds = yield* loadValues(context, productIds);
  yield* loadAxisFacts(context, productIds);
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
  if (requests.some(({ purpose }) => catalogSelectionPurposeRequiresCategory(purpose))) {
    yield* loadClassification(context, productIds);
  }
});

/** One load of the rows behind these selections. Loading again reads the database again. */
export const loadCatalogSelectionRows = Effect.fn('CatalogSelectionRows.loadSelections')(
  function* loadCatalogSelectionRows(
    transaction: ScopedTransaction,
    scope: OperationalScope,
    requests: readonly CatalogSelectionRowsRequest[],
  ) {
    const { tenantId } = scope;
    const loads = catalogRowLoads(tenantId);
    // A selection the rules refuse outright is not read at all.
    const own = requests.filter(({ purpose, selection }) => validRequest(selection, purpose, tenantId));
    const observedAt = yield* DateTime.now;
    yield* load({ loads, tenantId, transaction }, own);
    return loads.rows(observedAt);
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
