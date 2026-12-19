import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { ConfigurationScopeSchema } from '../../src/configuration/policy/schema.ts';
import { resolveLaneListing } from '../../src/query/listing-facets.ts';
import { FacetDecimalInvalid, toCoreDecimal } from '../../src/facets/decimal.ts';
import { facetMappingBinding, mapAuthorizedFacetValues } from '../../src/facets/evidence.ts';
import {
  DiscoveryFacetInvalid,
  compileDiscoveryFilters,
  facetKeyOf,
  facetTermOf,
  groupFacetDictionary,
} from '../../src/facets/model.ts';
import type { DiscoveryFacetKey } from '../../src/facets/model.ts';

type FixtureInput = typeof Schema.Unknown.Type;

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const ref = <const Kind extends string>(kind: Kind, digit: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`,
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId,
});
const productRef = ref('product', '2');
const variantRef = ref('variant', '3');
const otherVariantRef = ref('variant', '4');
const categoryRef = ref('product-category', '5');
const ancestorRef = ref('product-category', '6');
const definitionRef = ref('attribute-definition', '7');
const ancestorOnlyRef = ref('product-category', 'b');
const sizeRef = ref('attribute-definition', 'c');
const brandRef = ref('brand', 'a');
const unitRef = ref('unit', '8');
const otherUnitRef = ref('unit', '9');
const colorKey = { definitionRef, kind: 'attribute' } as const;
const axisKey = { ...colorKey, kind: 'axis' } as const;
const dimension = 'length';
const unit = { dimension, revision: 3, unitRef };
const measurement = { amount: '12.5000', dimension, kind: 'MEASUREMENT', unit: { revision: 3, unitRef } };
const exact = { ...unit, amount: '12.5', kind: 'measurement' } as const;
const red = { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: 'red' };
const blue = { ...red, text: 'blue' };
const valueFact = (value: FixtureInput, sourceLevel = 'PRODUCT', uses = ['FACET']) => ({
  definitionRef,
  definitionRevision: 1,
  scope: 'B2C_GUEST_DISCOVERY',
  sourceLevel,
  sourceRevision: 2,
  uses,
  value,
});
const member = {
  axes: [{ definitionRef, definitionRevision: 1, values: [{ uses: ['FACET'], value: red }] }],
  codes: [],
  effectiveValues: [],
  identityUses: ['MATCH'],
  lifecycle: 'ACTIVE',
  packages: [],
  productRef,
  revision: 1,
  variantRef,
};
const family = { digest: 'a'.repeat(64), state: 'PRESENT' };
const candidate = {
  _tag: 'CANDIDATE',
  brand: { kind: 'UNKNOWN' },
  categories: {
    ancestors: [{ ancestorRef, uses: ['FACET'], viaDirectCategories: [categoryRef] }],
    direct: [{ categoryRef, uses: ['FACET'] }],
  },
  docDigest: 'b'.repeat(64),
  lifecycle: 'ACTIVE',
  locale: 'cs-CZ',
  productRef,
  productValues: [],
  title: { locale: 'cs-CZ', revision: 1, text: 'Nářadí', uses: ['DISPLAY', 'MATCH'] },
  validUntil: { kind: 'UNBOUNDED' },
  variants: [
    member,
    {
      ...member,
      axes: [{ ...member.axes[0], definitionRef, definitionRevision: 1, values: [{ uses: ['FACET'], value: blue }] }],
      variantRef: otherVariantRef,
    },
  ],
  vector: {
    attributes: family,
    brand: { ...family, state: 'ESTABLISHED_EMPTY' },
    classification: family,
    codes: { ...family, state: 'ESTABLISHED_EMPTY' },
    localized: { revision: 1, state: 'PRESENT' },
    measurementUnits: family,
    members: family,
    packages: { ...family, state: 'ESTABLISHED_EMPTY' },
    product: 1,
    publicFields: family,
  },
};
const options = { attributes: [colorKey], axes: [], brand: true, categories: true, variantAxes: true };
const memberless = {
  ...candidate,
  variants: [],
  vector: { ...candidate.vector, members: { ...family, state: 'ESTABLISHED_EMPTY' } },
};
const textSelection = (key: FixtureInput, text: string) => ({ key, kind: 'terms', values: [{ kind: 'text', text }] });
const categorySelection = (...refs: readonly (typeof categoryRef)[]) => ({
  key: { kind: 'category' },
  kind: 'terms',
  values: refs.map((selected) => ({ categoryRef: selected, kind: 'category' })),
});
type CompiledFilter = Effect.Success<ReturnType<typeof compileDiscoveryFilters>>[number];
type Mapped = Effect.Success<ReturnType<typeof mapAuthorizedFacetValues>>;
const matchesTerms = (facets: Mapped['facets'], filter: CompiledFilter | undefined) =>
  filter?.kind === 'terms' &&
  facets.some(
    ({ facet, values }) =>
      facet === filter.facet && values.some((value) => value.kind === 'term' && filter.values.includes(value.value)),
  );
const invalidFilters = Effect.fn('Test.invalidFacetFilters')(function* invalidFilters(input: FixtureInput) {
  const error = yield* compileDiscoveryFilters(input).pipe(Effect.flip);
  expect(error.code).toBe('invalid_facet_filter');
});

describe('owner-authorized facet mapping', () => {
  it.effect('SUBTREE is direct union ancestors on the Product, deduplicated across paths', () =>
    Effect.gen(function* verify() {
      const mapped = yield* mapAuthorizedFacetValues(
        {
          ...candidate,
          categories: {
            ...candidate.categories,
            ancestors: [
              ...candidate.categories.ancestors,
              {
                ancestorRef: ancestorOnlyRef,
                uses: ['FACET'],
                viaDirectCategories: [categoryRef],
              },
            ],
            direct: [...candidate.categories.direct, { categoryRef: ancestorRef, uses: ['FACET'] }],
          },
        },
        options,
      );
      const [ancestorOnly] = yield* compileDiscoveryFilters([categorySelection(ancestorOnlyRef)]);
      const [overlap] = yield* compileDiscoveryFilters([categorySelection(ancestorRef)]);
      expect(matchesTerms(mapped.facets, ancestorOnly)).toBe(true);
      expect(mapped.members.every(({ facets }) => !matchesTerms(facets, ancestorOnly))).toBe(true);
      const values = mapped.facets.find(({ facet }) => facet === 'category')?.values;
      expect(values).toHaveLength(3);
      expect(
        values?.filter(
          (value) => value.kind === 'term' && overlap?.kind === 'terms' && overlap.values.includes(value.value),
        ),
      ).toHaveLength(1);
    }),
  );

  it.effect(
    'H3-06 follows the Current subtree for a standalone Product without variants, codes or ERP correlation',
    () =>
      Effect.gen(function* reparent() {
        const [oldBranch] = yield* compileDiscoveryFilters([categorySelection(ancestorRef)]);
        const [newBranch] = yield* compileDiscoveryFilters([categorySelection(ancestorOnlyRef)]);
        const [direct] = yield* compileDiscoveryFilters([categorySelection(categoryRef)]);
        for (const [hierarchy, parent, uses, expected] of [
          [2, ancestorRef, ['FACET'], [true, false, true]],
          [3, ancestorOnlyRef, ['FACET'], [false, true, true]],
          [4, ancestorOnlyRef, ['MATCH'], [false, false, true]],
        ] as const) {
          // Each reparent is another public classification of this Product, so another digest.
          const classification = { digest: String(hierarchy).repeat(64), state: 'PRESENT' };
          const mapped = yield* mapAuthorizedFacetValues(
            {
              ...memberless,
              categories: {
                ancestors: [{ ancestorRef: parent, uses, viaDirectCategories: [categoryRef] }],
                direct: memberless.categories.direct,
              },
              vector: { ...memberless.vector, classification },
            },
            options,
          );
          expect(mapped.members).toEqual([]);
          expect([oldBranch, newBranch, direct].map((filter) => matchesTerms(mapped.facets, filter))).toEqual(expected);
        }
      }),
  );

  it.effect('axis overrides and descriptive opt-in are independent', () =>
    Effect.gen(function* verify() {
      const row = {
        ...candidate,
        variants: [
          {
            ...member,
            axes: [
              ...member.axes,
              { definitionRef: sizeRef, definitionRevision: 1, values: [{ uses: ['FACET'], value: red }] },
            ],
            effectiveValues: [valueFact(blue, 'VARIANT')],
          },
        ],
      };
      const [axis] = yield* compileDiscoveryFilters([textSelection(axisKey, 'red')]);
      const [descriptive] = yield* compileDiscoveryFilters([textSelection(colorKey, 'blue')]);
      const [size] = yield* compileDiscoveryFilters([textSelection({ ...axisKey, definitionRef: sizeRef }, 'red')]);
      const mapped = yield* mapAuthorizedFacetValues(row, { ...options, axes: [{ definitionRef, enabled: false }] });
      const facets = mapped.members[0]?.facets ?? [];
      expect(facets).toHaveLength(2);
      expect(matchesTerms(facets, axis)).toBe(false);
      expect(matchesTerms(facets, size)).toBe(true);
      expect(matchesTerms(facets, descriptive)).toBe(true);

      const enabled = yield* mapAuthorizedFacetValues(row, {
        ...options,
        axes: [{ definitionRef, enabled: true }],
        variantAxes: false,
      });
      const enabledFacets = enabled.members[0]?.facets ?? [];
      expect(matchesTerms(enabledFacets, axis)).toBe(true);
      expect(matchesTerms(enabledFacets, descriptive)).toBe(true);
      expect(matchesTerms(enabledFacets, size)).toBe(false);
      const [axisBlue] = yield* compileDiscoveryFilters([textSelection(axisKey, 'blue')]);
      const [descriptiveRed] = yield* compileDiscoveryFilters([textSelection(colorKey, 'red')]);
      expect(matchesTerms(enabledFacets, axisBlue)).toBe(false);
      expect(matchesTerms(enabledFacets, descriptiveRed)).toBe(false);
      const { options: omittedOptions }: { readonly options?: typeof options } = {};
      const omitted = mapAuthorizedFacetValues(row, omittedOptions);
      expect((yield* omitted.pipe(Effect.flip)).code).toBe('invalid_facet_owner_facts');
    }),
  );

  it.effect('one descriptive filter matches memberless Products and only the qualifying effective members', () =>
    Effect.gen(function* verify() {
      const [filter] = yield* compileDiscoveryFilters([textSelection(colorKey, 'red')]);
      const standalone = yield* mapAuthorizedFacetValues({ ...memberless, productValues: [valueFact(red)] }, options);
      expect(matchesTerms(standalone.facets, filter)).toBe(true);
      const row = {
        ...candidate,
        productValues: [valueFact(red)],
        variants: [
          { ...member, axes: [], effectiveValues: [valueFact(blue, 'VARIANT')] },
          { ...member, axes: [], effectiveValues: [valueFact(red)], variantRef: otherVariantRef },
        ],
      };
      const mapped = yield* mapAuthorizedFacetValues(row, options);
      expect(mapped.facets.map(({ facet }) => facet)).toEqual(['category']);
      expect(mapped.members.map(({ facets }) => matchesTerms([...mapped.facets, ...facets], filter))).toEqual([
        false,
        true,
      ]);
      const overrideOnly = yield* mapAuthorizedFacetValues(
        {
          ...candidate,
          variants: [{ ...member, axes: [], effectiveValues: [valueFact(red, 'VARIANT')] }],
        },
        options,
      );
      expect(matchesTerms(overrideOnly.members[0]?.facets ?? [], filter)).toBe(true);
    }),
  );

  it.effect('MATCH/DISPLAY-only values, categories and brand labels never seed facets', () =>
    Effect.gen(function* verify() {
      const row = {
        ...candidate,
        brand: {
          brandRef,
          kind: 'ASSIGNED',
          label: { locale: 'cs-CZ', revision: 1, text: 'Secret', uses: ['DISPLAY'] },
          revision: 1,
          uses: ['MATCH'],
        },
        categories: { ...candidate.categories, ancestors: [], direct: [{ categoryRef, uses: ['MATCH'] }] },
        productValues: [valueFact(red, 'PRODUCT', ['MATCH'])],
        variants: [
          {
            ...member,
            axes: [{ definitionRef, definitionRevision: 1, values: [{ uses: ['DISPLAY'], value: blue }] }],
            effectiveValues: [valueFact(red, 'PRODUCT', ['MATCH'])],
          },
        ],
        vector: { ...candidate.vector, brand: family },
      };
      const mapped = yield* mapAuthorizedFacetValues(row, options);
      expect(mapped.facets).toEqual([]);
      expect(mapped.members[0]?.facets).toEqual([]);
      expect(mapped.values).toEqual([]);
      const error = yield* mapAuthorizedFacetValues(
        { ...row, productValues: [valueFact(red, 'PRODUCT', [])] },
        options,
      ).pipe(Effect.flip);
      expect(Schema.is(DiscoveryFacetInvalid)(error)).toBe(true);
    }),
  );

  it.effect('explicit UNKNOWN is a special value, never zero or the text UNKNOWN; absence is no value', () =>
    Effect.gen(function* verify() {
      const mapped = yield* mapAuthorizedFacetValues(
        { ...memberless, productValues: [valueFact({ kind: 'SPECIAL', state: 'UNKNOWN' })] },
        options,
      );
      expect(mapped.values.find(({ facet }) => facet.startsWith('attribute.'))?.value).toEqual({
        kind: 'special',
        state: 'UNKNOWN',
      });
      expect(mapped.facets.flatMap(({ values }) => values).every(({ kind }) => kind === 'term')).toBe(true);
      expect(facetTermOf({ kind: 'special', state: 'UNKNOWN' })).not.toBe(
        facetTermOf({ kind: 'text', text: 'UNKNOWN' }),
      );
      const absent = yield* mapAuthorizedFacetValues(candidate, options);
      expect(absent.facets.some(({ facet }) => facet.startsWith('attribute.'))).toBe(false);
    }),
  );

  it.effect('exact measurement terms and ranges share their bound unit identity', () =>
    Effect.gen(function* verify() {
      const differentDimension = 'width';
      const variants = [
        measurement,
        { ...measurement, unit: { ...measurement.unit, revision: 4 } },
        { ...measurement, dimension: differentDimension },
        { ...measurement, unit: { ...measurement.unit, unitRef: otherUnitRef } },
      ];
      const mapped = yield* mapAuthorizedFacetValues(
        { ...memberless, productValues: variants.map((value) => valueFact(value)) },
        options,
      );
      const [filter] = yield* compileDiscoveryFilters([{ key: colorKey, kind: 'terms', values: [exact] }]);
      expect(filter?.kind).toBe('terms');
      const indexedRows = yield* Effect.all(
        variants.map((value) =>
          mapAuthorizedFacetValues({ ...memberless, productValues: [valueFact(value)] }, options),
        ),
      );
      expect(indexedRows.map(({ facets }) => matchesTerms(facets, filter))).toEqual([true, false, false, false]);
      const dictionary = mapped.values.filter(({ value }) => value.kind === 'measurement');
      expect(dictionary).toHaveLength(4);
      expect(
        dictionary
          .filter(({ term }) => filter?.kind === 'terms' && filter.values.includes(term))
          .map(({ value }) => value),
      ).toEqual([exact]);
      const measured = mapped.facets
        .flatMap(({ values }) => values)
        .flatMap((value) => (value.kind === 'number' ? [value] : []));
      expect(measured).toHaveLength(4);
      expect(new Set(measured.map(({ unit: key }) => key)).size).toBe(4);
      expect(measured.every(({ value }) => value === '12.5')).toBe(true);
      const ranges = yield* Effect.forEach(
        variants,
        (value) =>
          compileDiscoveryFilters([
            {
              key: colorKey,
              kind: 'range',
              max: '15',
              min: '10.00000',
              unit: { dimension: value.dimension, ...value.unit },
            },
          ]),
        { concurrency: 1 },
      );
      const compiled = ranges.map(([range]) => range);
      expect(compiled.map((range) => range?.kind === 'range' && range.unit)).toEqual(
        measured.map(({ unit: key }) => key),
      );
      expect(compiled[0]?.kind === 'range' && compiled[0].min?.value).toBe('10');
      yield* invalidFilters([
        { key: colorKey, kind: 'terms', values: [{ amount: '12.5', kind: 'measurement', unitRef }] },
      ]);
      yield* invalidFilters([{ key: colorKey, kind: 'range', min: '12.5', unit: { revision: 3, unitRef } }]);
    }),
  );

  it.effect('strict decoding refuses malformed/foreign owner evidence and never truncates an oversized amount', () =>
    Effect.gen(function* verify() {
      const invalidRows = [
        { ...candidate, privateField: true },
        { ...memberless, productValues: [valueFact({ ...measurement, amount: '1000000000000000000' })] },
        { ...candidate, productRef: { ...productRef, tenantId: tenantId.toUpperCase() } },
        {
          ...candidate,
          productValues: [
            valueFact({
              ...measurement,
              unit: { ...unit, unitRef: { ...unitRef, tenantId: ref('unit', 'a').resourceId } },
            }),
          ],
        },
      ];
      yield* Effect.forEach(
        invalidRows,
        (row) =>
          Effect.gen(function* verifyRejection() {
            const error = yield* mapAuthorizedFacetValues(row, options).pipe(Effect.flip);
            expect(Schema.is(DiscoveryFacetInvalid)(error) || Schema.is(FacetDecimalInvalid)(error)).toBe(true);
          }),
        { concurrency: 1 },
      );
    }),
  );
});

describe('typed filter compilation and exact decimals', () => {
  it.effect('ORs repeated values within a facet, ANDs distinct facets and ignores empty selections', () =>
    Effect.gen(function* verify() {
      const filters = yield* compileDiscoveryFilters([
        { key: axisKey, kind: 'terms', values: [{ kind: 'text', text: 'red' }] },
        {
          key: axisKey,
          kind: 'terms',
          values: [
            { kind: 'text', text: 'blue' },
            { kind: 'text', text: 'red' },
          ],
        },
        { key: { kind: 'category' }, kind: 'terms', values: [{ categoryRef, kind: 'category' }] },
        { key: { kind: 'brand' }, kind: 'terms', values: [] },
      ]);
      expect(filters).toHaveLength(2);
      expect(filters[0]?.kind === 'terms' && filters[0].values).toHaveLength(2);
    }),
  );

  it.effect('rejects reversed bounds, duplicate ranges, wrong typed values and excess properties', () =>
    Effect.gen(function* verify() {
      const range = { key: colorKey, kind: 'range', min: '10', unit };
      yield* Effect.forEach(
        [
          [{ ...range, max: '9.999999999999' }],
          [range, range],
          [range, { ...range, unit: { ...unit, unitRef: otherUnitRef } }],
          [{ ...range, mode: 'DIRECT' }],
          [{ key: colorKey, kind: 'terms', values: [{ categoryRef, kind: 'category' }] }],
          [{ key: colorKey, kind: 'range', unit }],
        ],
        (filters) =>
          Effect.gen(function* verifyRejection() {
            const error = yield* compileDiscoveryFilters(filters).pipe(Effect.flip);
            expect(Schema.is(DiscoveryFacetInvalid)(error)).toBe(true);
          }),
        { concurrency: 1 },
      );
    }),
  );

  it.effect('rejects mixed terms and ranges in either order; empty terms are a no-op', () =>
    Effect.gen(function* verify() {
      const terms = { key: colorKey, kind: 'terms', values: [{ ...exact, amount: '1' }] };
      const range = { key: colorKey, kind: 'range', max: '3', min: '2', unit };
      yield* invalidFilters([terms, range]);
      yield* invalidFilters([range, terms]);
      expect(yield* compileDiscoveryFilters([{ ...terms, values: [] }, range])).toEqual(
        yield* compileDiscoveryFilters([range]),
      );
    }),
  );

  it.effect('checks the tenant before merging split selections', () =>
    Effect.gen(function* verify() {
      const foreignTenant = 'ac111111-1111-4111-8111-111111111111';
      const foreign = { ...ancestorRef, tenantId: foreignTenant };
      yield* invalidFilters([categorySelection(categoryRef, foreign)]);
      yield* invalidFilters([categorySelection(categoryRef), categorySelection(foreign)]);
      yield* invalidFilters([
        categorySelection(categoryRef),
        {
          key: { ...colorKey, definitionRef: { ...definitionRef, tenantId: foreignTenant } },
          kind: 'terms',
          values: [],
        },
      ]);
      yield* invalidFilters([
        { key: colorKey, kind: 'terms', values: [{ ...exact, unitRef: { ...unitRef, tenantId: foreignTenant } }] },
      ]);
      const split = yield* compileDiscoveryFilters([categorySelection(categoryRef), categorySelection(ancestorRef)]);
      expect(split).toEqual(yield* compileDiscoveryFilters([categorySelection(categoryRef, ancestorRef)]));
      expect(split).toHaveLength(1);
      expect(split[0]?.kind === 'terms' && split[0].values).toHaveLength(2);
    }),
  );

  it.effect('bounds raw clauses and values separately from the merged Core result', () =>
    Effect.gen(function* verify() {
      const clause = textSelection(colorKey, 'red');
      const repeated = (length: number) => Array.from({ length }, () => clause);
      yield* invalidFilters([{ ...clause, values: Array.from({ length: 51 }, () => ({ kind: 'text', text: 'red' })) }]);
      yield* invalidFilters(repeated(23));
      const brand = { key: { kind: 'brand' }, kind: 'terms', values: [{ brandRef, kind: 'brand' }] };
      const category = categorySelection(categoryRef);
      expect(yield* compileDiscoveryFilters([...repeated(20), category, brand])).toHaveLength(3);
      const distinct = Array.from({ length: 19 }, (_, index) => {
        const resourceId = `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`;
        return textSelection({ ...colorKey, definitionRef: { ...definitionRef, resourceId } }, 'red');
      });
      yield* invalidFilters([...distinct, category, brand]);
      const fifty = {
        ...clause,
        values: Array.from({ length: 50 }, (_, index) => ({ kind: 'text', text: String(index) })),
      };
      yield* invalidFilters([fifty, clause]);
    }),
  );

  it.effect('rejects size and significant precision overflow on both exact and range requests', () =>
    Effect.gen(function* verify() {
      const selections = ['1000000000000000000', '0.1234567890123'].flatMap((amount) => [
        { key: colorKey, kind: 'terms', values: [{ ...exact, amount }] },
        { key: colorKey, kind: 'range', min: amount, unit },
      ]);
      const errors = yield* Effect.forEach(
        selections,
        (selection) => compileDiscoveryFilters([selection]).pipe(Effect.flip),
        { concurrency: 1 },
      );
      expect(errors.every(Schema.is(FacetDecimalInvalid))).toBe(true);
    }),
  );

  it.effect('canonicalizes exact amounts without floating point loss and rejects precision/size overflow', () =>
    Effect.gen(function* verify() {
      expect(yield* toCoreDecimal('999999999999999999.123456789012000')).toBe('999999999999999999.123456789012');
      expect(yield* toCoreDecimal('-0.0000')).toBe('0');
      expect(yield* toCoreDecimal('0.10000000000000000000')).toBe('0.1');
      yield* Effect.forEach(
        ['0.1234567890123', '1000000000000000000', 'NaN', '1e3', 0.1],
        (value) =>
          Effect.gen(function* verifyRejection() {
            const error = yield* toCoreDecimal(value).pipe(Effect.flip);
            expect(Schema.is(FacetDecimalInvalid)(error)).toBe(true);
          }),
        { concurrency: 1 },
      );
    }),
  );
});

const listingPolicy = {
  options: {
    ...discoveryDefaultsV1.options,
    facetSelections: [
      ...discoveryDefaultsV1.options.facetSelections,
      { enabled: true, key: { definitionRef, kind: 'DESCRIPTIVE_ATTRIBUTE' as const }, order: 5 },
    ],
  },
  scope: Schema.decodeUnknownSync(ConfigurationScopeSchema)({
    languageTag: 'cs-CZ',
    storefrontAppId: 'shop-test',
    tenantId,
  }),
};
const readDictionary = (mapped: Mapped) => (binding: string) => {
  expect(binding).toBe(facetMappingBinding(options));
  return Effect.succeed({
    basis: { activeRevision: '3', invalidationRevision: '2', scopeId: '4' },
    entries: mapped.values.map(({ facet, term, value }) => ({ facet, payload: coreSearchStableJson(value), term })),
  });
};
const listingRequest = { facets: 'include', languageTag: 'cs-CZ', query: 'table' } as const;
/** A released lane whose Products carry no FACET value at all, read under any binding. */
const emptyDictionary = () =>
  Effect.succeed({ basis: { activeRevision: '3', invalidationRevision: '2', scopeId: '4' }, entries: [] });
type Attributes = NonNullable<NonNullable<Parameters<typeof resolveLaneListing>[0]['filters']>['attributes']>;

it.effect('resolves descriptive controlled and special filters only from the authorized lane dictionary', () =>
  Effect.gen(function* descriptiveTerms() {
    const valueRef = ref('controlled-attribute-value', 'd');
    const values = [
      { kind: 'controlled', valueRef },
      { kind: 'special', state: 'UNKNOWN' },
    ] as const;
    const controlled = yield* mapAuthorizedFacetValues(
      {
        ...memberless,
        productValues: [valueFact({ kind: 'CONTROLLED', revision: 1, valueRef }), valueFact(red, 'PRODUCT', ['MATCH'])],
      },
      options,
    );
    const special = yield* mapAuthorizedFacetValues(
      {
        ...memberless,
        productRef: ref('product', 'e'),
        productValues: [valueFact({ kind: 'SPECIAL', state: 'UNKNOWN' })],
      },
      options,
    );
    const mapped = { ...controlled, values: [...controlled.values, ...special.values] };
    const filters = { attributes: [{ definitionRef, values }] };
    const result = yield* resolveLaneListing({ ...listingRequest, filters }, listingPolicy, readDictionary(mapped));
    expect(result.listingTerms.filters).toEqual([{ key: colorKey, kind: 'terms', values }]);
    expect(result.listingTerms.counts).toMatchObject([
      { facet: 'category' },
      { facet: expect.stringMatching(/^attribute[.]/u) },
    ]);
    // MATCH-only red and an unknown text are not in the dictionary: Core is asked for them and matches nothing.
    for (const text of ['red', 'UNKNOWN']) {
      const unseen = { attributes: [{ definitionRef, values: [{ kind: 'text', text }] }] } as const;
      const answer = yield* resolveLaneListing(
        { ...listingRequest, filters: unseen },
        listingPolicy,
        readDictionary(mapped),
      );
      expect(answer).toEqual({
        ...result,
        listingTerms: {
          ...result.listingTerms,
          filters: [{ key: colorKey, kind: 'terms', values: [{ kind: 'text', text }] }],
        },
      });
    }
  }),
);

it.effect('takes an unseen attribute value’s role from the dictionary or the offered facets, never the request', () =>
  Effect.gen(function* unseenAttributeRoles() {
    const mapped = yield* mapAuthorizedFacetValues({ ...memberless, productValues: [valueFact(measurement)] }, options);
    const resolve = (attributes: Attributes, policy = listingPolicy, read = readDictionary(mapped)) =>
      resolveLaneListing({ ...listingRequest, filters: { attributes } }, policy, read).pipe(
        Effect.map(({ listingTerms }) => listingTerms.filters),
      );
    // An amount no released Product has, in the Unit a released value names: its exact Unit from that value.
    expect(yield* resolve([{ definitionRef, values: [{ amount: '99', kind: 'measurement', unitRef }] }])).toEqual([
      { key: colorKey, kind: 'terms', values: [{ ...unit, amount: '99', kind: 'measurement' }] },
    ]);
    // A definition no released Product carries: the storefront offers it only through the axes wildcard.
    expect(yield* resolve([{ definitionRef: sizeRef, values: [{ kind: 'text', text: 'XL' }] }])).toEqual([
      { key: { definitionRef: sizeRef, kind: 'axis' }, kind: 'terms', values: [{ kind: 'text', text: 'XL' }] },
    ]);
    // Only a released value names a Unit's exact identity: a measured term or range without one stays unavailable.
    const unnamedUnits: readonly Attributes[] = [
      [{ definitionRef, values: [{ amount: '1', kind: 'measurement', unitRef: otherUnitRef }] }],
      [{ definitionRef: sizeRef, range: { min: '1', unitRef } }],
    ];
    for (const attributes of unnamedUnits) {
      expect(yield* Effect.flip(resolve(attributes))).toMatchObject({ code: 'commerce_search_unavailable' });
    }
    // A definition the storefront offers in no role is an invalid filter, whatever the lane holds.
    const withoutAxes = {
      ...listingPolicy,
      options: {
        ...listingPolicy.options,
        facetSelections: listingPolicy.options.facetSelections.map((entry) =>
          entry.key.kind === 'VARIANT_AXES' ? { ...entry, enabled: false } : entry,
        ),
      },
    };
    expect(
      yield* Effect.flip(
        resolve([{ definitionRef: sizeRef, values: [{ kind: 'text', text: 'XL' }] }], withoutAxes, emptyDictionary),
      ),
    ).toMatchObject({ code: 'commerce_search_invalid' });
  }),
);

const withFacet = (kind: 'PRICE' | 'AVAILABILITY') => ({
  ...listingPolicy,
  options: {
    ...listingPolicy.options,
    facetSelections: listingPolicy.options.facetSelections.map((entry) =>
      entry.key.kind === kind ? { ...entry, enabled: true } : entry,
    ),
  },
});

it.effect('keeps facet counts where the Price facet only admits a priced range, but not under Availability', () =>
  Effect.gen(function* priceFacetCounts() {
    const valueRef = ref('controlled-attribute-value', 'd');
    const mapped = yield* mapAuthorizedFacetValues(
      { ...memberless, productValues: [valueFact({ kind: 'CONTROLLED', revision: 1, valueRef })] },
      options,
    );
    // Core holds no customer price: a Guest listing on a storefront that offers the range keeps its counts.
    const priced = yield* resolveLaneListing(listingRequest, withFacet('PRICE'), readDictionary(mapped));
    expect(priced.listingTerms.counts).toEqual(
      expect.arrayContaining([expect.objectContaining({ facet: 'category' })]),
    );
    const stocked = yield* resolveLaneListing(listingRequest, withFacet('AVAILABILITY'), readDictionary(mapped));
    expect(stocked.listingTerms.counts).toBe('unavailable');
  }),
);

it.effect('withholds conflicting unit revisions and mismatched terms and refuses ambiguous filter roles', () =>
  Effect.gen(function* invalidDictionary() {
    const measured = yield* mapAuthorizedFacetValues(
      { ...memberless, productValues: [valueFact(measurement)] },
      options,
    );
    const mixed = yield* mapAuthorizedFacetValues(
      {
        ...memberless,
        productValues: [valueFact(measurement), valueFact({ ...measurement, unit: { revision: 4, unitRef } })],
      },
      options,
    );
    const damaged = { ...measured, values: measured.values.map((entry) => ({ ...entry, term: 'a'.repeat(64) })) };
    const filters = { attributes: [{ definitionRef, range: { min: '1', unitRef } }] };
    for (const invalid of [mixed, damaged]) {
      const read = readDictionary(invalid);
      expect((yield* resolveLaneListing(listingRequest, listingPolicy, read)).listingTerms.counts).toBe('unavailable');
      expect(yield* Effect.flip(resolveLaneListing({ ...listingRequest, filters }, listingPolicy, read))).toMatchObject(
        { code: 'commerce_search_unavailable' },
      );
    }
    const axis = yield* mapAuthorizedFacetValues(candidate, options);
    const ambiguous = { ...measured, values: [...measured.values, ...axis.values] };
    expect(
      yield* Effect.flip(resolveLaneListing({ ...listingRequest, filters }, listingPolicy, readDictionary(ambiguous))),
    ).toMatchObject({ code: 'commerce_search_unavailable' });
  }),
);

describe('facet dictionary grouping', () => {
  const absentKey = { definitionRef: ref('attribute-definition', 'e'), kind: 'attribute' } as const;
  const sizeKey = { definitionRef: sizeRef, kind: 'attribute' } as const;
  const interleaved: readonly DiscoveryFacetKey[] = [
    colorKey,
    { kind: 'category' },
    axisKey,
    colorKey,
    { kind: 'brand' },
    sizeKey,
    { kind: 'category' },
    axisKey,
    colorKey,
    sizeKey,
    { kind: 'brand' },
    colorKey,
  ];
  const dictionary = interleaved.map((key, position) => ({ key, position }));
  const facets = [...interleaved, absentKey].map(facetKeyOf);

  it('gives every facet, present or absent, the same entries in the same order as a filter of the dictionary', () => {
    const entriesOf = groupFacetDictionary(dictionary);
    for (const facet of facets) {
      const filtered = dictionary.filter(({ key }) => facetKeyOf(key) === facet);
      const grouped = entriesOf(facet);
      expect(grouped).toStrictEqual(filtered);
      for (const [index, entry] of grouped.entries()) {
        expect(entry).toBe(filtered[index]);
      }
    }
    expect(entriesOf(facetKeyOf(absentKey))).toStrictEqual([]);
  });

  it('walks the dictionary once, on the first lookup, however many facets are looked up', () => {
    let keyReads = 0;
    const counted = dictionary.map(({ key, position }) => ({
      get key() {
        keyReads += 1;
        return key;
      },
      position,
    }));
    const entriesOf = groupFacetDictionary(counted);
    expect(keyReads).toBe(0);
    for (const facet of [...facets, ...facets]) {
      entriesOf(facet);
    }
    expect(keyReads).toBe(counted.length);
  });
});
