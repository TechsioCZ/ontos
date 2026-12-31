/*
 * The loaded rows must answer exactly what the rules decide when each of their questions reads its own rows. Both sides
 * see the same stored rows: one through a reader that answers every question alone, the other through the statements of
 * the loader. What those statements select in PostgreSQL is pinned by the integration equivalence test.
 */
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { NodeCrypto } from '@effect/platform-node';
import { getTableColumns } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { getTableConfig } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import { Effect, Layer, Predicate, Schema, Struct } from 'effect';
import { TestClock } from 'effect/testing';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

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
  products,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypes,
  productTypeUntypedDecisions,
  productUnitRuleRevisions,
  productUnits,
  productVariantAxes,
  productVariantAxisAllowanceEvents,
  productVariantAxisAllowedValues,
  productVariantAxisEvents,
  productVariants,
  setCompositions,
  variantUnitDivisibility,
} from '../../src/database/schema.ts';
import { readPricingPurposeEquivalence } from '../../src/api/pricing-purpose-equivalence.read.ts';
import { readQuantityBasisCompatibility } from '../../src/api/quantity-basis-compatibility.read.ts';
import {
  catalogQuantityHandoffForScope,
  catalogQuantityHandoffWith,
  loadSearchPricingHandoffs,
} from '../../src/persistence/catalog-quantity-handoff.ts';
import { catalogQuantityPreparationForScope } from '../../src/persistence/catalog-quantity-preparation.ts';
import type { CatalogRows } from '../../src/persistence/catalog-rows.ts';
import { catalogSelectionCurrentBasisForScope } from '../../src/persistence/catalog-selection-current-basis.ts';
import { catalogSelectionPackageUnitBasisForScope } from '../../src/persistence/catalog-selection-package-unit-basis.ts';
import {
  readSelectionStockMeaningsWith,
  selectionStockMeaningSourceForScope,
} from '../../src/persistence/selection-stock-meaning.ts';
import { allowedValueKeyHash } from '../../src/persistence/variant-axis-persistence.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const uuid = (kind: number, n: number) => `${kind}0000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const tenantId = uuid(1, 1);
const past = new Date('2026-01-01T00:00:00.000Z');
const now = Date.parse('2026-12-25T10:00:00.000Z');
const active = 'ACTIVE';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:selection-rows-load-test:run:1',
    authMethod: 'system',
    principalId: uuid(1, 2),
    tenantId,
  }),
  correlationId: 'selection-rows-load-test',
};

/** Product 1 has an axis and two Variants, Product 2 a Type without axes, Product 3 a confirmed untyped decision. */
const [axisProduct, plainProduct, untypedProduct] = [uuid(2, 1), uuid(2, 2), uuid(2, 3)];
const [small, large, plain, untyped] = [uuid(3, 11), uuid(3, 12), uuid(3, 21), uuid(3, 31)];
const unitId = uuid(4, 1);
const definitionId = uuid(5, 1);
const [axisType, plainType] = [uuid(6, 1), uuid(6, 2)];
const [rootCategory, leafCategory] = [uuid(7, 1), uuid(7, 2)];

const ref = (type: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
const select = (productId: string, variantId: string) =>
  Schema.decodeUnknownSync(CatalogSelectionSchema)({
    productRef: ref('product', productId),
    variantRef: ref('variant', variantId),
  });
const selections = [
  select(axisProduct, small),
  select(axisProduct, large),
  select(plainProduct, plain),
  select(untypedProduct, untyped),
];

const tables = {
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
  products,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypes,
  productTypeUntypedDecisions,
  productUnitRuleRevisions,
  productUnits,
  productVariantAxes,
  productVariantAxisAllowanceEvents,
  productVariantAxisAllowedValues,
  productVariantAxisEvents,
  productVariants,
  setCompositions,
  variantUnitDivisibility,
} as const;
type StoredTable = keyof typeof tables;
interface ValueSnapshot {
  readonly attributeDefinitionRevision: number;
  readonly productTypeId: string;
  readonly productTypeRevision: number;
  readonly sourceProductValueRevision: null;
  readonly values: readonly { readonly kind: 'TEXT'; readonly text: string }[];
}
type Cell = string | number | boolean | Date | ValueSnapshot | readonly (string | number)[] | null | undefined;
type Row = Readonly<Record<string, Cell>>;
type Stored = Partial<Record<StoredTable, readonly Row[]>>;

const definition = {
  allowsNone: 0,
  allowsNotApplicable: 0,
  allowsUnknown: 0,
  applicableLevels: ['VARIANT'],
  attributeDefinitionId: definitionId,
  meaning: 'Size',
  multiplicity: 'SINGLE',
  name: 'Size',
  valueKind: 'TEXT',
};
const sizes = [
  { set: uuid(8, 1), text: 'S', variantId: small },
  { set: uuid(8, 2), text: 'L', variantId: large },
];
const variant = (variantId: string, productId: string, currentRevision: number) => ({
  currentRevision,
  lifecycleState: active,
  productId,
  variantId,
});
const ready = {
  attributeDefinitionRevisions: [{ ...definition, effectiveAt: past, revision: 1 }],
  attributeDefinitions: [{ ...definition, currentRevision: 1 }],
  attributeValueItems: sizes.map(({ set, text }) => ({
    attributeDefinitionId: definitionId,
    attributeValueSetId: set,
    ordinal: 0,
    textValue: text,
    valueKind: 'TEXT',
  })),
  attributeValueRevisions: sizes.map(({ set, text }) => ({
    attributeValueSetId: set,
    changeKind: 'SET',
    revision: 1,
    valueSnapshot: {
      attributeDefinitionRevision: 1,
      productTypeId: axisType,
      productTypeRevision: 2,
      sourceProductValueRevision: null,
      values: [{ kind: 'TEXT', text }],
    },
  })),
  attributeValueSets: sizes.map(({ set, variantId }) => ({
    attributeDefinitionId: definitionId,
    attributeValueSetId: set,
    currentRevision: 1,
    currentState: 'SET',
    productId: axisProduct,
    variantId,
  })),
  productAttributeApplicability: [
    {
      attributeDefinitionId: definitionId,
      currentRevision: 1,
      productId: axisProduct,
      productLevel: false,
      variantLevel: true,
    },
  ],
  productAttributeApplicabilityRevisions: [
    {
      attributeDefinitionId: definitionId,
      productId: axisProduct,
      productLevel: false,
      revision: 1,
      variantLevel: true,
    },
  ],
  productCategories: [
    { categoryId: rootCategory, currentRevision: 2, lifecycleState: active, parentCategoryId: null },
    { categoryId: leafCategory, currentRevision: 1, lifecycleState: active, parentCategoryId: rootCategory },
  ],
  productCategoryAssignments: [axisProduct, plainProduct, untypedProduct].map((productId) => ({
    categoryId: leafCategory,
    productId,
  })),
  productCategoryHierarchyRevisions: [{ assignmentRevision: 4, hierarchyRevision: 3 }],
  products: [
    { currentRevision: 4, lifecycleState: active, productId: axisProduct },
    { currentRevision: 5, lifecycleState: active, productId: plainProduct },
    { currentRevision: 6, lifecycleState: active, productId: untypedProduct },
  ],
  productTypeAssignments: [
    { assignmentRevision: 1, productId: axisProduct, productTypeId: axisType },
    { assignmentRevision: 1, productId: plainProduct, productTypeId: plainType },
  ],
  productTypeRevisionAttributes: [
    {
      attributeDefinitionId: definitionId,
      level: 'VARIANT',
      productTypeId: axisType,
      requirement: 'REQUIRED',
      revision: 2,
    },
  ],
  productTypeRevisions: [
    { effectiveAt: past, productTypeId: axisType, productTypeRevisionId: uuid(6, 12), revision: 2 },
    { effectiveAt: past, productTypeId: plainType, productTypeRevisionId: uuid(6, 21), revision: 1 },
  ],
  productTypes: [
    { currentRevision: 2, productTypeId: axisType },
    { currentRevision: 1, productTypeId: plainType },
  ],
  productTypeUntypedDecisions: [
    {
      axisRevision: 0,
      decisionRevision: 5,
      decisionState: 'CONFIRMED',
      productId: untypedProduct,
      productRevision: 6,
      structuredAttributesRequired: false,
      valueRevisionTokens: [],
      variantAxesRequired: false,
      variantRevisionTokens: [`${untyped}:3`],
    },
  ],
  productUnitRuleRevisions: [{ lifecycleState: active, revision: 2, rounding: 'UP', step: '1', unitId }],
  productUnits: [{ currentRuleRevision: 2, lifecycleState: active, unitId }],
  productVariantAxes: [
    {
      attributeDefinitionId: definitionId,
      axisRevision: 1,
      definitionRevision: 1,
      ordinal: 0,
      productId: axisProduct,
    },
  ],
  // The newest allowance first, as every reader of them orders them.
  productVariantAxisAllowanceEvents: [2, 1].map((allowanceRevision) => ({
    allowanceRevision,
    attributeDefinitionId: definitionId,
    axisRevision: 1,
    definitionRevision: 1,
    productId: axisProduct,
    valueCount: allowanceRevision,
  })),
  productVariantAxisAllowedValues: ['S', 'L'].map((text) => ({
    allowanceRevision: 2,
    attributeDefinitionId: definitionId,
    axisRevision: 1,
    productId: axisProduct,
    valueKey: allowedValueKeyHash({ kind: 'TEXT', text }),
  })),
  productVariantAxisEvents: [
    {
      attributeDefinitionIds: [definitionId],
      attributeDefinitionRevisions: [1],
      axisRevision: 1,
      productId: axisProduct,
    },
    { attributeDefinitionIds: [], attributeDefinitionRevisions: [], axisRevision: 1, productId: plainProduct },
  ],
  productVariants: [
    variant(small, axisProduct, 1),
    variant(large, axisProduct, 2),
    variant(plain, plainProduct, 4),
    variant(untyped, untypedProduct, 3),
  ],
  variantUnitDivisibility: [small, large, plain, untyped].map((variantId, index) => ({
    currentRevision: index + 1,
    divisible: false,
    unitId,
    variantId,
  })),
} satisfies Stored;

const columnKeys = (table: PgTable) => Object.keys(getTableColumns(table));
/** Whole rows: a column the fixture leaves out is null. */
const rowsIn = (stored: Stored, name: StoredTable): readonly Row[] =>
  (stored[name] ?? []).map((row) => ({
    ...Object.fromEntries(columnKeys(tables[name]).map((key) => [key, null])),
    tenantId,
    ...row,
  }));
const owned = (rows: readonly Row[], key: string, value: Cell) => rows.filter((row) => row[key] === value);
/** The joined rows of a left join, or one absent row. */
const orAbsent = (rows: readonly Row[]): readonly (Row | null)[] => (rows.length === 0 ? [null] : rows);
const wire = (value: Cell) => (Predicate.isDate(value) ? value.toISOString() : value);
const valuesOf = (name: StoredTable, row: Row | null) =>
  columnKeys(tables[name]).map((key) => (row === null ? null : wire(row[key])));
const positional = <Value>(values: readonly Value[]) =>
  Object.fromEntries(values.map((value, index) => [index, value]));

const targetRows = (stored: Stored) =>
  rowsIn(stored, 'products').flatMap((product) =>
    orAbsent(owned(rowsIn(stored, 'productVariants'), 'productId', product['productId'])).map((joined) => [
      product['lifecycleState'],
      product['productId'],
      ...valuesOf('setCompositions', null),
      ...valuesOf('productVariants', joined),
    ]),
  );

const lockedRows = (stored: Stored, asked: ReadonlySet<unknown>) =>
  rowsIn(stored, 'products')
    .filter((product) => asked.has(product['productId']))
    .map((product) => {
      const [assignment = null] = owned(rowsIn(stored, 'productTypeAssignments'), 'productId', product['productId']);
      const [type = null] = owned(rowsIn(stored, 'productTypes'), 'productTypeId', assignment?.['productTypeId']);
      const [revision = null] = owned(
        owned(rowsIn(stored, 'productTypeRevisions'), 'productTypeId', type?.['productTypeId']),
        'revision',
        type?.['currentRevision'],
      );
      return [
        ...valuesOf('products', product),
        ...valuesOf('productTypeAssignments', assignment),
        ...valuesOf('productTypes', type),
        ...valuesOf('productTypeRevisions', revision),
      ];
    });

const factFamilies = {
  allowanceEvents: 'productVariantAxisAllowanceEvents',
  allowedValues: 'productVariantAxisAllowedValues',
  applicability: 'productAttributeApplicability',
  applicabilityRevisions: 'productAttributeApplicabilityRevisions',
  assigned: 'productTypeAssignments',
  axes: 'productVariantAxes',
  axisEvents: 'productVariantAxisEvents',
  configurations: 'productConfigurationDefinitions',
  definitionRevisions: 'attributeDefinitionRevisions',
  definitions: 'attributeDefinitions',
  divisibility: 'variantUnitDivisibility',
  items: 'attributeValueItems',
  revisions: 'attributeValueRevisions',
  rules: 'productTypeRevisionAttributes',
  sets: 'attributeValueSets',
  unitRules: 'productUnitRuleRevisions',
  units: 'productUnits',
  untypedDecisions: 'productTypeUntypedDecisions',
  vocabulary: 'controlledAttributeValues',
  vocabularyRevisions: 'controlledAttributeValueRevisions',
} as const satisfies Record<string, StoredTable>;
const instantColumn = /(?:recorded|effective|updated|created)At$/u;
/** The one row of the facts statement; an instant the fixture leaves out still travels as text, as every stored one. */
const factRow = (stored: Stored) => [
  Object.fromEntries(
    Object.entries(factFamilies).map(([family, name]) => [
      family,
      rowsIn(stored, name).map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([key, value]) => [
            key,
            wire(value === null && instantColumn.test(key) ? past : value),
          ]),
        ),
      ),
    ]),
  ),
];

const quantityRows = (stored: Stored, asked: ReadonlySet<unknown>) =>
  rowsIn(stored, 'products')
    .filter((product) => asked.has(product['productId']))
    .flatMap((product) =>
      orAbsent(
        owned(rowsIn(stored, 'productVariants'), 'productId', product['productId']).filter((row) =>
          asked.has(row['variantId']),
        ),
      ).map((joined) => {
        const [target = null] = owned(rowsIn(stored, 'variantUnitDivisibility'), 'variantId', joined?.['variantId']);
        const [unit = null] = owned(rowsIn(stored, 'productUnits'), 'unitId', target?.['unitId']);
        const [rule = null] = owned(
          owned(rowsIn(stored, 'productUnitRuleRevisions'), 'unitId', unit?.['unitId']),
          'revision',
          unit?.['currentRuleRevision'],
        );
        return [
          ...valuesOf('productConfigurationDefinitions', null),
          ...valuesOf('products', product),
          ...valuesOf('productUnitRuleRevisions', rule),
          ...valuesOf('variantUnitDivisibility', target),
          ...valuesOf('productUnits', unit),
          ...valuesOf('productVariants', joined),
        ];
      }),
    );

const categoryRows = (stored: Stored) =>
  rowsIn(stored, 'productCategories').flatMap((category) =>
    orAbsent(owned(rowsIn(stored, 'productCategoryAssignments'), 'categoryId', category['categoryId'])).map(
      (assignment) => [
        category['categoryId'],
        category['currentRevision'],
        category['lifecycleState'],
        category['parentCategoryId'],
        assignment?.['productId'] ?? null,
      ],
    ),
  );

const isStoredTable = Schema.is(Schema.Literals(Struct.keys(tables)));

/** A question of one rule: the named columns of one table's rows that equal its parameters. */
const ruleRows = (stored: Stored, text: string, params: readonly unknown[]) => {
  const {
    condition = '',
    selected = '',
    sqlName = '',
  } = /^select (?<selected>.*?) from "catalog"\."(?<sqlName>\w+)" where (?<condition>.*)$/u.exec(text)?.groups ?? {};
  const name = Object.keys(tables)
    .filter(isStoredTable)
    .find((key) => getTableConfig(tables[key]).name === sqlName);
  if (name === undefined) {
    throw new Error(`Unexpected statement: ${text}`);
  }
  const keyOf = new Map(Object.entries(getTableColumns(tables[name])).map(([key, column]) => [column.name, key]));
  const equalities = [...condition.matchAll(/"(?<column>\w+)" = \$(?<position>\d+)/gu)].map(({ groups }) => ({
    key: keyOf.get(groups?.['column'] ?? ''),
    value: params[Number(groups?.['position']) - 1],
  }));
  const keys = [...selected.matchAll(/"(?<column>\w+)"/gu)].map(
    ({ groups }) => keyOf.get(groups?.['column'] ?? '') ?? '',
  );
  return rowsIn(stored, name)
    .filter((row) => equalities.every(({ key, value }) => key !== undefined && row[key] === value))
    .map((row) => keys.map((key) => wire(row[key])));
};

const answer = (stored: Stored, text: string, params: readonly unknown[]): readonly (readonly unknown[])[] => {
  if (text.includes('selection_facts')) {
    return [factRow(stored)];
  }
  if (text.includes('left join lateral')) {
    return lockedRows(stored, new Set(params));
  }
  if (text.includes('left join "catalog"."set_compositions"')) {
    return targetRows(stored);
  }
  if (text.includes('left join "catalog"."product_unit_rule_revisions"')) {
    return quantityRows(stored, new Set(params));
  }
  return text.includes('left join "catalog"."product_category_assignments"')
    ? categoryRows(stored)
    : ruleRows(stored, text, params);
};

/** Runs over the stored rows and counts the statements. */
const over = <Value, Failure>(
  stored: Stored,
  run: (
    transaction: Parameters<typeof catalogQuantityHandoffForScope>[0],
  ) => Effect.Effect<
    Value,
    Failure,
    Effect.Services<ReturnType<ReturnType<typeof catalogQuantityHandoffForScope>['prepare']>>
  >,
) => {
  let statements = 0;
  const connection = testSqlConnection((text, params) =>
    Effect.sync(() => {
      statements += 1;
      return answer(stored, text, params).map(positional);
    }),
  );
  return Effect.gen(function* runOver() {
    const databaseContext = yield* Layer.build(
      Layer.mergeAll(
        scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer)),
        NodeCrypto.layer,
      ),
    );
    yield* TestClock.setTime(now);
    const db = yield* makeWithDefaults().pipe(Effect.provideContext(databaseContext));
    // @ts-expect-error The scripted database lacks only Core's private scope brand.
    const result = yield* run(db).pipe(Effect.provideContext(databaseContext));
    return { result, statements };
  }).pipe(Effect.scoped);
};

const matches = (row: Row, match: Row) =>
  Object.entries(match).every(([key, value]) =>
    Array.isArray(value) ? value.some((item) => item === row[key]) : row[key] === value,
  );

/** Answers each question of a rule from the stored rows alone, as its own query does. */
const oneRowAtATime = (stored: Stored): CatalogRows => ({
  read: (table, match, _query, fromLoaded) =>
    Effect.sync(() => {
      const found = rowsIn(stored, table).filter((row) => matches(row, match));
      // @ts-expect-error The stored rows are typed by their table's name only.
      return found.map((row) => fromLoaded(row));
    }),
});

const priced = (selection: (typeof selections)[number]) => ({ amount: '2', purpose: 'PRICING', selection });

const rowByRowHandoffs = (stored: Stored, asked: typeof selections) =>
  over(stored, (transaction) => {
    const rows = oneRowAtATime(stored);
    const handoff = catalogQuantityHandoffWith({
      prepareQuantity: (input) =>
        catalogQuantityPreparationForScope(transaction, scope, rows).prepare({ ...input, phase: 'PREPARE' }),
      readCurrent: catalogSelectionCurrentBasisForScope(transaction, scope, rows).read,
      readPackageUnitBasis: catalogSelectionPackageUnitBasisForScope(transaction, scope, rows).read,
    });
    return Effect.forEach(asked, (selection) => handoff.prepare(priced(selection)), { concurrency: 1 });
  });
const singleHandoffs = (stored: Stored, asked: typeof selections) =>
  over(stored, (transaction) =>
    Effect.forEach(
      asked,
      (selection) => catalogQuantityHandoffForScope(transaction, scope).prepare(priced(selection)),
      { concurrency: 1 },
    ),
  );
const rosterHandoffs = (stored: Stored, asked: typeof selections) =>
  over(stored, (transaction) =>
    loadSearchPricingHandoffs(transaction, scope, asked).pipe(
      Effect.flatMap((owner) =>
        Effect.forEach(asked, (selection) => owner.prepare(priced(selection)), { concurrency: 1 }),
      ),
    ),
  );
const togetherHandoffs = (stored: Stored, asked: typeof selections) =>
  over(stored, (transaction) =>
    catalogQuantityHandoffForScope(transaction, scope)
      .prepareTogether(asked.map(priced))
      .pipe(Effect.flatMap((prepared) => Effect.forEach(prepared, Effect.fromResult, { concurrency: 1 }))),
  );

/** Each read attests its own observation; everything else must agree to the byte. */
const encoded = <Value>(value: Value) =>
  JSON.stringify(value, <Item>(key: string, item: Item) => (key === 'attestationId' ? 'attested' : item));

const without = (name: StoredTable, dropped: (row: Row) => boolean = () => true) => ({
  ...ready,
  [name]: rowsIn(ready, name).filter((row) => !dropped(row)),
});
const changed = (name: StoredTable, change: Row, of: (row: Row) => boolean = () => true) => ({
  ...ready,
  [name]: rowsIn(ready, name).map((row) => (of(row) ? { ...row, ...change } : row)),
});
const [READY, INVALID, UNVERIFIABLE] = ['READY', 'INVALID', 'UNVERIFIABLE'];
const allReady = selections.map(() => READY);

const cases: readonly (readonly [string, Stored, readonly (string | undefined)[], typeof selections?])[] = [
  ['ready', ready, allReady],
  ['a missing value revision', without('attributeValueRevisions'), [UNVERIFIABLE, UNVERIFIABLE, READY, READY]],
  [
    'a missing definition revision',
    without('attributeDefinitionRevisions'),
    [UNVERIFIABLE, UNVERIFIABLE, READY, READY],
  ],
  ['a missing allowance', without('productVariantAxisAllowanceEvents'), [UNVERIFIABLE, UNVERIFIABLE, READY, READY]],
  [
    'a missing Type revision',
    without('productTypeRevisions', ({ productTypeId }) => productTypeId === plainType),
    [READY, READY, UNVERIFIABLE, READY],
  ],
  [
    'a missing Type assignment',
    without('productTypeAssignments', ({ productId }) => productId === plainProduct),
    [READY, READY, UNVERIFIABLE, READY],
  ],
  ['a missing decision', without('productTypeUntypedDecisions'), [READY, READY, READY, UNVERIFIABLE]],
  ['a missing Unit rule', without('productUnitRuleRevisions'), allReady.map(() => UNVERIFIABLE)],
  [
    'one Variant without its Unit',
    without('variantUnitDivisibility', ({ variantId }) => variantId === large),
    [READY, UNVERIFIABLE, READY, READY],
  ],
  ['no Category', without('productCategoryAssignments'), allReady.map(() => UNVERIFIABLE)],
  [
    'a definition that differs from its revision',
    changed('attributeDefinitions', { meaning: 'Another meaning' }),
    [UNVERIFIABLE, UNVERIFIABLE, READY, READY],
  ],
  [
    'a value outside the allowed ones',
    without(
      'productVariantAxisAllowedValues',
      ({ valueKey }) => valueKey === allowedValueKeyHash({ kind: 'TEXT', text: 'L' }),
    ),
    [UNVERIFIABLE, UNVERIFIABLE, READY, READY],
  ],
  [
    'an older decision than the Product',
    changed('products', { currentRevision: 7 }, ({ productId }) => productId === untypedProduct),
    [READY, READY, READY, UNVERIFIABLE],
  ],
  [
    'a retired Variant beside an active one',
    changed('productVariants', { lifecycleState: 'RETIRED' }, ({ variantId }) => variantId === small),
    [INVALID, READY, READY, READY],
  ],
  [
    'a Variant of another Product, and none at all',
    ready,
    [INVALID, UNVERIFIABLE, UNVERIFIABLE, READY],
    [
      select(axisProduct, plain),
      select(axisProduct, uuid(3, 99)),
      select(uuid(2, 99), small),
      select(axisProduct, small),
    ],
  ],
];

it.effect.each(cases)(
  'answers the same from loaded rows as from one row at a time: %s',
  ([, stored, statuses, asked]) =>
    Effect.gen(function* sameAnswers() {
      const wanted = asked ?? selections;
      const expected = yield* rowByRowHandoffs(stored, wanted);
      expect(expected.result.map(({ status }) => status)).toStrictEqual(statuses);
      const single = yield* singleHandoffs(stored, wanted);
      expect(encoded(single.result)).toBe(encoded(expected.result));
      const roster = yield* rosterHandoffs(stored, wanted);
      expect(encoded(roster.result)).toBe(encoded(expected.result));
      const together = yield* togetherHandoffs(stored, wanted);
      expect(encoded(together.result)).toBe(encoded(expected.result));
    }).pipe(withStandInDatabaseClock),
);

it.effect('reads one handoff in eight statements and a whole roster in little more', () =>
  Effect.gen(function* handoffStatements() {
    const [first] = selections;
    if (first === undefined) {
      throw new Error('The fixture needs a selection');
    }
    // Targets, locks and facts; the Variants' lock; the Category lock and rows; one observation for each quantity step.
    expect((yield* singleHandoffs(ready, [first])).statements).toBe(8);
    // Only the Variants' lock is taken again, for each selection.
    expect((yield* rosterHandoffs(ready, selections)).statements).toBe(7 + selections.length);
    // A prepared page locks every selected Product's Variant roster in one statement before the facts.
    expect((yield* togetherHandoffs(ready, selections)).statements).toBe(8);
    expect(
      (yield* togetherHandoffs(
        ready,
        Array.from({ length: 30 }, () => first),
      )).statements,
    ).toBe(8);
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  'observes the quantities of a set only once every selection of it is assessed, separately for each step',
  () =>
    Effect.gen(function* orderedSteps() {
      const statements: string[] = [];
      const connection = testSqlConnection((text, params) =>
        Effect.sync(() => {
          statements.push(text);
          return answer(ready, text, params).map(positional);
        }),
      );
      yield* Effect.gen(function* prepareSet() {
        const databaseContext = yield* Layer.build(
          Layer.mergeAll(
            scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer)),
            NodeCrypto.layer,
          ),
        );
        yield* TestClock.setTime(now);
        const db = yield* makeWithDefaults().pipe(Effect.provideContext(databaseContext));
        // @ts-expect-error The scripted database lacks only Core's private scope brand.
        yield* catalogQuantityHandoffForScope(db, scope)
          .prepareTogether(selections.map(priced))
          .pipe(Effect.provideContext(databaseContext));
      }).pipe(Effect.scoped);
      const rosterLock = statements.findIndex(
        (text) => text.includes('from "catalog"."product_variants"') && text.includes('for share'),
      );
      expect(rosterLock).toBeGreaterThan(statements.findIndex((text) => text.includes('left join lateral')));
      expect(rosterLock).toBeLessThan(statements.findIndex((text) => text.includes('selection_facts')));
      const lastLock = statements.findLastIndex((text) => text.includes('for share'));
      const observations = statements.flatMap((text, index) =>
        text.includes('left join "catalog"."product_unit_rule_revisions"') ? [index] : [],
      );
      expect(lastLock).toBeGreaterThan(-1);
      expect(observations).toHaveLength(2);
      expect(observations.every((index) => index > lastLock)).toBe(true);
    }).pipe(withStandInDatabaseClock),
);

const statementsOf = (asked: readonly { readonly statements: number }[]) =>
  asked.reduce((total, { statements }) => total + statements, 0);

it.effect('answers a mixed set of Pricing questions as each question alone, in far fewer statements', () =>
  Effect.gen(function* mixedQuestions() {
    const stored = changed('productVariants', { lifecycleState: 'RETIRED' }, ({ variantId }) => variantId === small);
    const prepared = yield* singleHandoffs(ready, selections);
    const handoffs = prepared.result.flatMap((handoff) => (handoff.status === 'READY' ? [handoff] : []));
    const [retired, current, another, last] = handoffs;
    assert(retired !== undefined && current !== undefined && another !== undefined && last !== undefined);
    const quantityOf = (handoff: typeof current, quantityBasis = handoff.quantityBasis) => ({
      effectiveAt: handoff.evidence.assessedAt,
      handoff,
      price: { quantity: '1', quantityBasis },
    });
    const quantities = [
      quantityOf(current),
      quantityOf(retired),
      // Another purpose reads its own rows.
      quantityOf({ ...another, evidence: { ...another.evidence, purpose: 'PURCHASE_ACCEPTANCE' } }),
      quantityOf(last, current.quantityBasis),
      quantityOf(another),
    ];
    const equivalenceOf = (anchor: typeof current, ...members: readonly (typeof current)[]) => ({
      anchorSelection: anchor.selection,
      effectiveAt: anchor.evidence.assessedAt,
      members: members.map((handoff, index) => ({ handoff, occurrenceId: `line-${index}` })),
    });
    const equivalences = [
      equivalenceOf(current, current),
      equivalenceOf(current, retired),
      equivalenceOf(another, another, another),
      equivalenceOf(last, { ...last, hierarchyRevision: 'commerce.catalog.hierarchy:superseded' }),
    ];
    const askQuantities = (questions: typeof quantities) =>
      over(stored, (transaction) =>
        readQuantityBasisCompatibility({ questions }, tenantId, catalogQuantityHandoffForScope(transaction, scope)),
      );
    const askEquivalences = (questions: typeof equivalences) =>
      over(stored, (transaction) =>
        readPricingPurposeEquivalence({ questions }, tenantId, catalogQuantityHandoffForScope(transaction, scope)),
      );

    const quantitySet = yield* askQuantities(quantities);
    expect(quantitySet.result.answers.map(({ outcome }) => outcome)).toEqual([
      'NO_CONVERSION_REQUIRED',
      'INVALID',
      'UNVERIFIABLE',
      'UNVERIFIABLE',
      'NO_CONVERSION_REQUIRED',
    ]);
    const quantitiesAlone = yield* Effect.forEach(quantities, (question) => askQuantities([question]), {
      concurrency: 1,
    });
    expect(encoded(quantitySet.result.answers)).toBe(encoded(quantitiesAlone.flatMap(({ result }) => result.answers)));

    const equivalenceSet = yield* askEquivalences(equivalences);
    expect(equivalenceSet.result.answers.map(({ outcome }) => outcome)).toEqual([
      'CATALOG_EQUIVALENCE_CONFIRMED',
      'CATALOG_EQUIVALENCE_UNVERIFIABLE',
      'CATALOG_EQUIVALENCE_CONFIRMED',
      'CATALOG_EQUIVALENCE_STALE',
    ]);
    const equivalencesAlone = yield* Effect.forEach(equivalences, (question) => askEquivalences([question]), {
      concurrency: 1,
    });
    expect(encoded(equivalenceSet.result.answers)).toBe(
      encoded(equivalencesAlone.flatMap(({ result }) => result.answers)),
    );
    expect(quantitySet.statements).toBeLessThan(statementsOf(quantitiesAlone));
    // Three passes of a set, against two or three for every question.
    expect(equivalenceSet.statements).toBeLessThan(statementsOf(equivalencesAlone) / 2);
  }).pipe(withStandInDatabaseClock),
);

const stockMeanings = (stored: Stored, asked: typeof selections) =>
  over(stored, (transaction) =>
    readSelectionStockMeaningsWith(
      // @ts-expect-error The request's Unit reference is not branded here.
      asked.map((selection) => ({ amount: '2', selection, unitRef: ref('product-unit', unitId) })),
      selectionStockMeaningSourceForScope(transaction, scope),
    ),
  );

it.effect('states a stock meaning in nine statements, from two independent assessments, and a set in few more', () =>
  Effect.gen(function* stockStatements() {
    const { result, statements } = yield* stockMeanings(ready, selections.slice(0, 1));
    expect(result).toMatchObject([{ outcome: 'STATED' }]);
    expect(statements).toBe(9);
    // Each assessment takes the Variants' lock again for each selection; every other statement serves the whole set.
    const all = yield* stockMeanings(ready, selections);
    expect(all.result.map(({ outcome }) => outcome)).toEqual(selections.map(() => 'STATED'));
    expect(all.statements).toBe(7 + 2 * selections.length);
  }).pipe(withStandInDatabaseClock),
);

it.effect.each(cases)(
  'states the same stock meanings for a set as for each selection alone: %s',
  ([, stored, , asked]) =>
    Effect.gen(function* sameMeanings() {
      const wanted = asked ?? selections;
      const together = yield* stockMeanings(stored, wanted);
      const alone = yield* Effect.forEach(wanted, (selection) => stockMeanings(stored, [selection]), {
        concurrency: 1,
      });
      expect(encoded(together.result)).toBe(encoded(alone.flatMap(({ result }) => result)));
    }).pipe(withStandInDatabaseClock),
);
