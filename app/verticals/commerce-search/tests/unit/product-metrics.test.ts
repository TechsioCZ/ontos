import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import { DateTime, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { mapAuthorizedFacetValues } from '../../src/facets/evidence.ts';
import { compileDiscoveryFilters } from '../../src/facets/model.ts';
import { orderProductPrices, resolveProductMetrics } from '../../src/facets/product-metrics.ts';
import type { ProductMetricInput } from '../../src/facets/product-metrics.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const ref = <const Kind extends string>(kind: Kind, digit: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`,
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId,
});
const productRef = ref('product', '1');
const red = ref('variant', '2');
const blue = ref('variant', '3');
const unitRef = ref('product-unit', '4');
const definitionRef = ref('attribute-definition', '5');
const optionRef = ref('package-definition', '6');
const at = '2026-12-01T10:00:00.000Z';
const atAdmission = TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
const context = {
  claims: {
    customer: { kind: 'guest' },
    language: 'cs',
    legalEntityRef: {
      moduleId: 'core.identity',
      resourceId: ref('product', '7').resourceId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    purpose: 'storefront_discovery',
    storefront: {
      allowedChannels: ['B2C'],
      allowedOrigins: [],
      effectiveAt: at,
      effectiveInterval: { effectiveFrom: '2026-11-01T00:00:00.000Z' },
      lifecycle: 'ACTIVE',
      observedAt: at,
      outcome: 'CURRENT',
      ownerRevision: '1',
      requestedChannel: 'B2C',
      storefrontAppId: 'storefront-a',
      tenantId,
    },
    tenantId,
  },
  currency: 'CZK',
  marketId: 'domestic',
  quantity: '1',
  selectionBasis: 'single-unit',
  taxBasis: 'tax-included',
  unitRef,
  unitRuleRevision: 7,
} as const satisfies ProductMetricInput['context'];
const b2b = (digit: string) =>
  ({
    ...context,
    claims: {
      ...context.claims,
      customer: {
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId: ref('product', digit).resourceId,
          resourceType: 'party.registry.counterparty',
          tenantId,
        },
        kind: 'b2b',
        principal: { principalId: red.resourceId, tenantId },
      },
      storefront: {
        ...context.claims.storefront,
        allowedChannels: ['B2B'],
        requestedChannel: 'B2B',
      },
    },
  }) as const satisfies ProductMetricInput['context'];
const member = (variantRef: typeof red, text: string) =>
  ({
    axes: [
      {
        definitionRef,
        definitionRevision: 1,
        values: [{ uses: ['FACET'], value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text } }],
      },
    ],
    codes: [],
    effectiveValues: [],
    identityUses: ['MATCH'],
    lifecycle: 'ACTIVE',
    packages: [],
    productRef,
    revision: 3,
    variantRef,
  }) as const;
const family = { digest: 'a'.repeat(64), state: 'PRESENT' } as const;
const classification = { assignments: 0, hierarchy: 0 };
const candidate = {
  _tag: 'CANDIDATE',
  brand: { kind: 'UNKNOWN' },
  categories: { ancestors: [], direct: [], revision: classification },
  docDigest: 'b'.repeat(64),
  lifecycle: 'ACTIVE',
  locale: 'cs',
  productRef,
  productValues: [],
  title: { locale: 'cs', revision: 1, text: 'Nářadí', uses: ['MATCH'] },
  validUntil: { kind: 'UNBOUNDED' },
  variants: [member(red, 'red'), member(blue, 'blue')],
  vector: {
    attributes: family,
    brand: family,
    classification,
    codes: family,
    localized: { revision: 1, state: 'PRESENT' },
    measurementUnits: family,
    members: family,
    packages: family,
    product: 1,
    publicFields: family,
  },
} as const satisfies ProductMetricInput['candidate'];
const quantityBasis = (targetRef: typeof red | typeof optionRef, targetDivisibilityRevision: number) => ({
  targetDivisibilityRevision,
  targetRef,
  unitRef,
  unitRuleRevision: context.unitRuleRevision,
});
const redTarget = {
  quantityBasis: quantityBasis(red, 2),
  selection: { productRef, variantRef: red },
  variantRevision: 3,
};
const blueTarget = {
  quantityBasis: quantityBasis(blue, 8),
  selection: { productRef, variantRef: blue },
  variantRevision: 3,
};
const optionTarget = {
  ...blueTarget,
  packageRoleRevision: 5,
  quantityBasis: quantityBasis(optionRef, 9),
  selection: {
    ...blueTarget.selection,
    packageOption: { contentRevision: { resourceRef: optionRef, revision: 4 }, optionRef },
  },
};
const redPrice = {
  ...redTarget,
  amount: '100.00',
  context,
  evidenceRef: 'price-red',
  observedAt: at,
};
const bluePrice = {
  ...blueTarget,
  amount: '500',
  context,
  evidenceRef: 'price-blue',
  observedAt: at,
};
const redAvailability = {
  ...redTarget,
  context,
  evidenceRef: 'availability-red',
  observedAt: at,
  outcome: 'AVAILABLE',
  purpose: 'INFORMATIONAL',
} as const;
const blueAvailability = {
  ...redAvailability,
  ...blueTarget,
  evidenceRef: 'availability-blue',
  outcome: 'UNAVAILABLE',
} as const;
const expectedPredicateRef = 'owner-granted-targets';
const completeness = {
  observedAt: at,
  ownerRevision: 'snapshot-3',
  scope: { kind: 'EXACT_PREDICATE', predicateRef: expectedPredicateRef },
} as const;
const evidence = {
  availability: [redAvailability, blueAvailability],
  catalogDigest: candidate.docDigest,
  completeness,
  context,
  kind: 'complete',
  prices: [bluePrice, redPrice],
  productRef,
  receipt: { ownerRevision: completeness.ownerRevision, selectionCount: 2 },
  selections: [blueTarget, redTarget],
} as const;
const { priceAvailabilityPolicy, variantPolicy } = discoveryDefaultsV1.options;
const options = { priceAvailabilityPolicy, variantPolicy };
const productLevel = { ...options, priceAvailabilityPolicy: 'PRODUCT_LEVEL' } as const;
const broad = { ...options, variantPolicy: 'BROAD_PRODUCT' } as const;
const input = {
  candidate,
  context,
  evidence,
  expectedPredicateRef,
  options,
  requireAvailable: false,
} satisfies ProductMetricInput;
const unknown = { kind: 'unknown' };

const product = (
  digit: string,
  amounts: readonly string[],
  priceSort: 'PRICE_ASC' | 'PRICE_DESC',
  basis: ProductMetricInput['context'] = context,
) => {
  const refOfProduct = ref('product', digit);
  const targets = evidence.selections.map((target) => {
    const variantRef = {
      ...target.selection.variantRef,
      resourceId: `${digit}${target.selection.variantRef.resourceId.slice(1)}`,
    };
    return {
      ...target,
      quantityBasis: {
        ...target.quantityBasis,
        targetRef: variantRef,
        unitRef: basis.unitRef,
        unitRuleRevision: basis.unitRuleRevision,
      },
      selection: { productRef: refOfProduct, variantRef },
    };
  });
  return {
    ...input,
    candidate: {
      ...candidate,
      productRef: refOfProduct,
      variants: targets.map(({ selection }, index) => ({
        ...member(selection.variantRef, `variant-${index}`),
        productRef: refOfProduct,
      })),
    },
    context: basis,
    evidence: {
      ...evidence,
      availability: [],
      context: basis,
      prices: targets.flatMap((target, index) => {
        const amount = amounts[index];
        return amount === undefined
          ? []
          : [{ ...target, amount, context: basis, evidenceRef: `price-${index}`, observedAt: at }];
      }),
      productRef: refOfProduct,
      selections: targets,
    },
    priceSort,
  } satisfies ProductMetricInput;
};

describe('owner-backed Product Search Price Metric', () => {
  it.effect(
    'checks the inclusive range only after the minimum, retaining the exact winning selection and owner proof',
    () =>
      Effect.gen(function* verify() {
        yield* atAdmission;
        const lower = yield* resolveProductMetrics({
          ...input,
          priceRange: { max: '500', min: '150' },
        });
        expect(lower.matches).toBe(false);
        expect(lower.price).toEqual({
          ...redTarget,
          evidenceRef: 'price-red',
          kind: 'known',
          value: '100',
        });
        const exact = '999999999999999999.000000000001';
        const precise = yield* resolveProductMetrics({
          ...input,
          evidence: {
            ...evidence,
            prices: [
              { ...bluePrice, amount: '999999999999999999.000000000002' },
              { ...redPrice, amount: `${exact}00` },
            ],
          },
          priceRange: { max: exact, min: exact },
        });
        expect(precise).toMatchObject({ matches: true, price: { value: exact } });
        for (const priceRange of [{}, { max: '1', min: '1.000000000001' }, { min: '0.1234567890123' }]) {
          expect(yield* Effect.flip(resolveProductMetrics({ ...input, priceRange }))).toMatchObject({
            code: 'invalid_facet_filter',
          });
        }
      }),
  );

  it.effect('uses the same minimum both ways, with a stable ProductRef tie-break and unknown last', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      for (const sort of ['PRICE_ASC', 'PRICE_DESC'] as const) {
        const products = yield* orderProductPrices([
          product('9', [], sort),
          product('8', ['120'], sort),
          product('6', ['150', '200'], sort),
          product('2', ['900', '100'], sort, { ...context, quantity: '1.00' }),
          product('5', ['150', '900'], sort),
        ]);
        const ids = products.map(({ productRef: refOfProduct }) => refOfProduct.resourceId[0]);
        expect(ids).toEqual(sort === 'PRICE_ASC' ? ['2', '5', '6', '8', '9'] : ['5', '6', '2', '8', '9']);
        expect(products.every(({ matches }) => matches)).toBe(true);
      }
    }),
  );

  it.effect('rejects repeated Products before filtering, regardless of revision', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      const first = product('1', ['1', '2'], 'PRICE_ASC');
      const revised = {
        ...first,
        candidate: {
          ...first.candidate,
          vector: { ...first.candidate.vector, product: 2 },
        },
        matchingVariantKeys: [],
      };
      expect((yield* resolveProductMetrics(revised)).matches).toBe(false);
      for (const duplicate of [first, revised]) {
        expect(yield* Effect.flip(orderProductPrices([first, duplicate]))).toMatchObject({
          code: 'invalid_facet_owner_facts',
        });
      }
    }),
  );

  it.effect('requires one exact range across Products, distinguishing absent bounds from zero', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      const first = product('1', ['1', '2'], 'PRICE_DESC');
      const second = product('2', ['3', '4'], 'PRICE_DESC');
      const ranged = { ...first, priceRange: { max: '9007199254740992', min: '0' } };
      const ordered = yield* orderProductPrices([
        ranged,
        { ...product('3', ['9007199254740993', '9007199254740994'], 'PRICE_DESC'), priceRange: ranged.priceRange },
        { ...second, priceRange: { max: '9007199254740992.0', min: '0.00' } },
      ]);
      expect(ordered.map((item) => item.productRef)).toEqual([second.candidate.productRef, first.candidate.productRef]);
      expect(
        yield* Effect.flip(orderProductPrices([ranged, { ...second, priceRange: { max: '1', min: '2' } }])),
      ).toMatchObject({
        code: 'invalid_facet_filter',
      });
      for (const other of [
        second,
        { ...second, priceRange: { max: '9007199254740992' } },
        { ...second, priceRange: { max: '9007199254740993', min: '0' } },
        { ...second, priceRange: { max: '9007199254740992', min: '5' } },
      ]) {
        expect(yield* Effect.flip(orderProductPrices([ranged, other]))).toMatchObject({
          code: 'invalid_facet_owner_facts',
        });
      }
    }),
  );

  it.effect('refuses to order independently valid prices without one authorized comparison basis', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      const first = product('1', ['1', '2'], 'PRICE_ASC');
      const second = product('2', ['3', '4'], 'PRICE_ASC');
      for (const other of [
        { ...second, options: productLevel },
        { ...second, options: broad },
        ...[
          b2b('1'),
          { ...context, marketId: 'other' },
          { ...context, currency: 'EUR' },
          { ...context, taxBasis: 'tax-excluded' },
          { ...context, selectionBasis: 'other-owner-basis' },
          { ...context, quantity: '10' },
          { ...context, unitRef: ref('product-unit', '9') },
          { ...context, unitRuleRevision: 8 },
        ].map((basis) => product('2', ['3', '4'], 'PRICE_ASC', basis)),
      ]) {
        expect((yield* resolveProductMetrics(other)).price).toMatchObject({
          kind: 'known',
          value: '3',
        });
        expect(yield* Effect.flip(orderProductPrices([first, other]))).toMatchObject({
          code: 'invalid_facet_owner_facts',
        });
      }
    }),
  );

  it.effect('binds each decision to its own Variant, Product Unit rule and target divisibility revision', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      const valid = yield* resolveProductMetrics(input);
      expect(valid).toMatchObject({
        availability: { ...redTarget, kind: 'available' },
        price: { ...redTarget, kind: 'known', value: '100' },
      });
      const basis = redTarget.quantityBasis;
      for (const changed of [
        { ...basis, targetRef: blue },
        { ...basis, targetRef: ref('package-definition', '2') },
        { ...basis, unitRef: ref('unit', '4') },
        { ...basis, unitRef: ref('product-unit', '9') },
        { ...basis, unitRuleRevision: 6 },
      ]) {
        // Even agreement between roster and both decisions cannot substitute the target or admitted Unit.
        const result = yield* resolveProductMetrics({
          ...input,
          evidence: {
            ...evidence,
            availability: [blueAvailability, { ...redAvailability, quantityBasis: changed }],
            prices: [bluePrice, { ...redPrice, quantityBasis: changed }],
            selections: [blueTarget, { ...redTarget, quantityBasis: changed }],
          },
          priceRange: { min: '0' },
        });
        expect(result).toMatchObject({ availability: unknown, matches: false, price: unknown });
      }
      for (const changed of [
        { ...basis, targetDivisibilityRevision: 1 },
        { ...basis, unitRuleRevision: 6 },
        blueTarget.quantityBasis,
      ]) {
        const stalePrice = yield* resolveProductMetrics({
          ...input,
          evidence: { ...evidence, prices: [bluePrice, { ...redPrice, quantityBasis: changed }] },
        });
        expect(stalePrice).toMatchObject({
          availability: { kind: 'available' },
          matches: true,
          price: unknown,
        });
        const staleAvailability = yield* resolveProductMetrics({
          ...input,
          evidence: {
            ...evidence,
            availability: [blueAvailability, { ...redAvailability, quantityBasis: changed }],
          },
          requireAvailable: true,
        });
        expect(staleAvailability).toMatchObject({
          availability: unknown,
          matches: false,
          price: unknown,
        });
      }
    }),
  );

  it.effect(
    'uses the trusted clock, not a replayed admission time, for inclusive observations and exclusive ends',
    () =>
      Effect.gen(function* verify() {
        yield* atAdmission;
        const edge = '2026-12-01T10:00:00.001Z';
        const expiring = {
          ...evidence,
          availability: [blueAvailability, { ...redAvailability, nextApplicabilityBoundary: edge }],
          prices: [bluePrice, { ...redPrice, nextApplicabilityBoundary: edge }],
        };
        expect(yield* resolveProductMetrics({ ...input, evidence: expiring })).toMatchObject({
          availability: { kind: 'available' },
          price: { kind: 'known' },
        });
        const future = {
          ...evidence,
          availability: [blueAvailability, { ...redAvailability, observedAt: edge }],
          prices: [bluePrice, { ...redPrice, observedAt: edge }],
        };
        expect(yield* resolveProductMetrics({ ...input, evidence: future })).toMatchObject({
          availability: unknown,
          price: unknown,
        });
        yield* TestClock.adjust(1);
        for (const request of [
          { ...input, evidence: expiring },
          {
            ...input,
            evidence: {
              ...evidence,
              completeness: { ...completeness, nextApplicabilityBoundary: edge },
            },
          },
          {
            ...input,
            candidate: { ...candidate, validUntil: { at: edge, kind: 'BOUNDED' } as const },
          },
        ]) {
          expect(yield* resolveProductMetrics(request)).toMatchObject({
            availability: unknown,
            matches: true,
            price: unknown,
          });
        }
        const { claims } = context;
        for (const storefront of [
          { ...claims.storefront, effectiveAt: '2026-12-01T10:00:00.002Z' },
          { ...claims.storefront, nextApplicabilityBoundary: edge },
          {
            ...claims.storefront,
            effectiveInterval: { ...claims.storefront.effectiveInterval, effectiveTo: edge },
          },
        ]) {
          const staleScope = { ...context, claims: { ...claims, storefront } };
          expect(yield* Effect.flip(resolveProductMetrics({ ...input, context: staleScope }))).toMatchObject({
            code: 'invalid_facet_owner_facts',
          });
        }
      }),
  );

  it.effect('does not drop an unknown, mismatched, expired or duplicated target to make a partial minimum', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      for (const changed of [
        { ...evidence, prices: [] },
        { ...evidence, prices: [bluePrice] },
        { ...evidence, prices: [...evidence.prices, redPrice] },
        { ...evidence, prices: [bluePrice, { ...redPrice, amount: '0.1234567890123' }] },
        { ...evidence, prices: [bluePrice, { ...redPrice, amount: '-1' }] },
        { ...evidence, prices: [bluePrice, { ...redPrice, variantRevision: 1 }] },
        { ...evidence, selections: [blueTarget, blueTarget] },
        { ...evidence, selections: [blueTarget] },
        { ...evidence, receipt: { ...evidence.receipt, ownerRevision: 'stale' } },
        { ...evidence, selections: [blueTarget, { ...redTarget, variantRevision: 1 }] },
        { ...evidence, productRef: ref('product', '6') },
        { ...evidence, catalogDigest: 'c'.repeat(64) },
        {
          ...evidence,
          completeness: {
            ...completeness,
            nextApplicabilityBoundary: at,
            observedAt: '2026-11-01T10:00:00.000Z',
          },
        },
        {
          ...evidence,
          completeness: { ...completeness, observedAt: '2026-12-02T10:00:00.000Z' },
        },
        {
          ...evidence,
          completeness: {
            ...completeness,
            scope: { ...completeness.scope, predicateRef: 'other-predicate' },
          },
        },
        { kind: 'incomplete' } as const,
      ]) {
        const result = yield* resolveProductMetrics({
          ...input,
          evidence: changed,
          priceRange: { min: '0' },
        });
        expect(result).toMatchObject({ matches: false, price: unknown });
      }
      const explicitZero = yield* resolveProductMetrics({
        ...input,
        evidence: { ...evidence, prices: [bluePrice, { ...redPrice, amount: '0.000' }] },
      });
      expect(explicitZero.price).toMatchObject({ kind: 'known', value: '0' });
    }),
  );

  it.effect('compares only one Current customer, market, commercial and quantity basis', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      const { claims } = context;
      const otherTenant = 'ac111111-1111-4111-8111-111111111111';
      for (const foreign of [
        {
          ...context,
          claims: {
            ...claims,
            legalEntityRef: { ...claims.legalEntityRef, tenantId: otherTenant },
            storefront: { ...claims.storefront, tenantId: otherTenant },
            tenantId: otherTenant,
          },
          unitRef: { ...unitRef, tenantId: otherTenant },
        },
        b2b('1'),
        {
          ...context,
          claims: {
            ...claims,
            storefront: { ...claims.storefront, storefrontAppId: 'other-shop' },
          },
        },
        {
          ...context,
          claims: {
            ...claims,
            legalEntityRef: { ...claims.legalEntityRef, resourceId: blue.resourceId },
          },
        },
        { ...context, marketId: 'other' },
        { ...context, currency: 'USD' },
        { ...context, taxBasis: 'tax-excluded' },
        { ...context, selectionBasis: 'case' },
        { ...context, quantity: '10' },
        { ...context, unitRuleRevision: 2 },
        { ...context, unitRef: ref('product-unit', '9') },
        {
          ...context,
          claims: {
            ...claims,
            storefront: { ...claims.storefront, effectiveAt: '2026-12-02T10:00:00.000Z' },
          },
        },
      ]) {
        const result = yield* resolveProductMetrics({
          ...input,
          evidence: { ...evidence, prices: [bluePrice, { ...redPrice, context: foreign }] },
        });
        expect(result.price).toEqual(unknown);
      }
      const switched = yield* resolveProductMetrics({
        ...input,
        context: b2b('2'),
        evidence: {
          ...evidence,
          context: b2b('2'),
          prices: [
            { ...redPrice, context: b2b('1') },
            { ...bluePrice, context: b2b('2') },
          ],
        },
      });
      expect(switched.price).toEqual(unknown);
      const hidden = yield* resolveProductMetrics({
        ...input,
        evidence: {
          ...evidence,
          prices: [bluePrice, { ...redPrice, context: b2b('1') }],
          receipt: { ...evidence.receipt, selectionCount: 1 },
          selections: [blueTarget],
        },
      });
      expect(hidden.price).toMatchObject({ kind: 'known', value: '500' });
    }),
  );
});

describe('one coherent non-price cohort, two independent policy choices', () => {
  it.effect('joins mapped facet members, not sibling facts, and keeps broad exact evidence separate', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      const mapped = yield* mapAuthorizedFacetValues(candidate, {
        attributes: [],
        axes: [],
        brand: false,
        categories: false,
        variantAxes: true,
      });
      const [color] = yield* compileDiscoveryFilters([
        {
          key: { definitionRef, kind: 'axis' },
          kind: 'terms',
          values: [{ kind: 'text', text: 'blue' }],
        },
      ]);
      const matchingVariantKeys = mapped.members
        .filter(
          ({ facets }) =>
            color?.kind === 'terms' &&
            facets.some(
              ({ facet, values }) =>
                facet === color.facet &&
                values.some((value) => value.kind === 'term' && color.values.includes(value.value)),
            ),
        )
        .map(({ key }) => key);
      expect(matchingVariantKeys).toEqual([catalogSearchRefKey(blue)]);
      const filtered = { ...input, matchingVariantKeys };
      expect(yield* resolveProductMetrics(filtered)).toMatchObject({
        availability: unknown,
        matches: true,
        price: { value: '500' },
      });
      expect(yield* resolveProductMetrics({ ...filtered, requireAvailable: true })).toMatchObject({
        availability: unknown,
        matches: false,
      });
      const onePrice = { ...filtered, evidence: { ...evidence, prices: [bluePrice] } };
      expect((yield* resolveProductMetrics(onePrice)).price).toMatchObject({ value: '500' });
      expect((yield* resolveProductMetrics({ ...onePrice, options: productLevel })).price).toEqual(unknown);
      const conflict = {
        ...filtered,
        exactTargets: [{ kind: 'variant', variantRef: red }],
      } as const;
      for (const policy of [options, productLevel]) {
        expect((yield* resolveProductMetrics({ ...conflict, options: policy })).matches).toBe(false);
        const broadInput = {
          ...conflict,
          options: { ...policy, variantPolicy: broad.variantPolicy },
        };
        expect((yield* resolveProductMetrics({ ...broadInput, matchingVariantKeys: [] })).matches).toBe(false);
        const result = yield* resolveProductMetrics(broadInput);
        expect(result).toMatchObject({
          matches: true,
          price: { value: policy === options ? '500' : '100' },
        });
      }
      const active = { ...filtered, priceRange: { max: '200' }, requireAvailable: true };
      expect(yield* resolveProductMetrics(active)).toMatchObject({
        matches: false,
        price: unknown,
      });
      expect(yield* resolveProductMetrics({ ...active, options: productLevel })).toMatchObject({
        availability: { kind: 'available', selection: redTarget.selection },
        matches: true,
        price: { selection: redTarget.selection, value: '100' },
      });
    }),
  );

  it.effect(
    'narrows matching prices by positive Current availability before range, never the Product-level minimum',
    () =>
      Effect.gen(function* verify() {
        yield* atAdmission;
        const changed = {
          ...evidence,
          availability: [
            { ...redAvailability, outcome: 'UNAVAILABLE' },
            { ...blueAvailability, outcome: 'AVAILABLE' },
          ],
        } as const;
        const request = {
          ...input,
          evidence: changed,
          priceRange: { max: '200' },
          requireAvailable: true,
        };
        expect(yield* resolveProductMetrics(request)).toMatchObject({
          matches: false,
          price: { value: '500' },
        });
        expect(yield* resolveProductMetrics({ ...request, options: productLevel })).toMatchObject({
          availability: { kind: 'available', selection: blueTarget.selection },
          matches: true,
          price: { value: '100' },
        });
        for (const availability of [
          [],
          [{ ...redAvailability, outcome: 'INDETERMINATE' } as const],
          [{ ...redAvailability, context: { ...context, quantity: '2' } }],
          [redAvailability, redAvailability],
        ]) {
          const result = yield* resolveProductMetrics({
            ...request,
            evidence: { ...evidence, availability },
          });
          expect(result).toMatchObject({ availability: unknown, matches: false, price: unknown });
        }
      }),
  );

  it.effect('keeps an availability witness without inferring a minimum from incomplete membership', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      const offered = { ...blueAvailability, outcome: 'AVAILABLE' } as const;
      const excluded = { ...redAvailability, outcome: 'UNAVAILABLE' } as const;
      const witness = { ...blueTarget, evidenceRef: offered.evidenceRef, kind: 'available' };
      for (const other of [
        [],
        [{ ...redAvailability, outcome: 'INDETERMINATE' } as const],
        [{ ...excluded, nextApplicabilityBoundary: at, observedAt: '2026-12-01T09:00:00.000Z' }],
        [excluded, excluded],
      ]) {
        const request = {
          ...input,
          evidence: { ...evidence, availability: [offered, ...other] },
          requireAvailable: true,
        };
        const result = yield* resolveProductMetrics(request);
        expect(result.availability).toEqual(witness);
        expect(result.matches).toBe(true);
        expect(result.price).toEqual(unknown);
        const ranged = { ...request, priceRange: { max: '500', min: '100' } };
        expect(yield* resolveProductMetrics(ranged)).toMatchObject({
          availability: witness,
          matches: false,
          price: unknown,
        });
        expect(yield* resolveProductMetrics({ ...ranged, options: productLevel })).toMatchObject({
          matches: true,
          price: { value: '100' },
        });
        expect(
          yield* resolveProductMetrics({
            ...ranged,
            matchingVariantKeys: [catalogSearchRefKey(blue)],
          }),
        ).toMatchObject({ matches: true, price: { value: '500' } });
      }
      expect(
        yield* resolveProductMetrics({
          ...input,
          evidence: { ...evidence, availability: [offered, excluded], prices: [bluePrice] },
          requireAvailable: true,
        }),
      ).toMatchObject({ matches: true, price: { value: '500' } });
    }),
  );

  it.effect('sorts an available Product with uncertain matching membership last in either direction', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      for (const priceSort of ['PRICE_ASC', 'PRICE_DESC'] as const) {
        const known = product('2', ['200', '300'], priceSort);
        const availability = known.evidence.selections.map((target) => ({
          ...redAvailability,
          ...target,
        }));
        const ordered = yield* orderProductPrices([
          {
            ...input,
            evidence: {
              ...evidence,
              availability: [{ ...blueAvailability, outcome: 'AVAILABLE' }],
            },
            priceSort,
            requireAvailable: true,
          },
          { ...known, evidence: { ...known.evidence, availability }, requireAvailable: true },
        ]);
        expect(ordered.map((entry) => entry.productRef)).toEqual([known.candidate.productRef, productRef]);
        expect(ordered[1]?.price).toEqual(unknown);
      }
    }),
  );

  it.effect('checks the exact selectable Option and both revisions; a packaging level cannot supply a price', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      const entry = {
        ...optionTarget,
        amount: '220',
        context,
        evidenceRef: 'option-price',
        observedAt: at,
      };
      const option = {
        contentRevision: 4,
        definitionRef: optionRef,
        role: 'SELECTABLE_OPTION',
        roleRevision: 5,
        uses: ['MATCH'],
      } as const;
      const withOption = {
        ...input,
        candidate: {
          ...candidate,
          variants: [candidate.variants[0], { ...candidate.variants[1], packages: [option] }],
        },
        evidence: {
          ...evidence,
          prices: [...evidence.prices, entry],
          receipt: { ...evidence.receipt, selectionCount: 3 },
          selections: [...evidence.selections, optionTarget],
        },
      } as const;
      const exactTargets = [{ kind: 'package_option', packageDefinitionRef: optionRef, variantRef: blue }] as const;
      expect(yield* resolveProductMetrics({ ...withOption, exactTargets })).toMatchObject({
        price: { ...optionTarget, value: '220' },
      });
      expect(yield* resolveProductMetrics({ ...withOption, exactTargets, options: broad })).toMatchObject({
        price: { value: '100' },
      });
      expect(yield* resolveProductMetrics({ ...withOption, exactTargets, requireAvailable: true })).toMatchObject({
        availability: unknown,
        matches: false,
        price: unknown,
      });
      const offered = { ...redAvailability, ...optionTarget, evidenceRef: 'option-availability' };
      const optionRequest = {
        ...withOption,
        evidence: { ...withOption.evidence, availability: [...evidence.availability, offered] },
        exactTargets,
        requireAvailable: true,
      };
      expect(yield* resolveProductMetrics(optionRequest)).toMatchObject({
        availability: { ...optionTarget, kind: 'available' },
        matches: true,
        price: { ...optionTarget, value: '220' },
      });
      for (const changed of [
        { ...optionTarget, quantityBasis: blueTarget.quantityBasis },
        { ...optionTarget, packageRoleRevision: 4 },
        { ...optionTarget, variantRevision: 2 },
        {
          ...optionTarget,
          selection: {
            ...optionTarget.selection,
            packageOption: {
              contentRevision: { resourceRef: optionRef, revision: 3 },
              optionRef,
            },
          },
        },
      ]) {
        const stale = yield* resolveProductMetrics({
          ...optionRequest,
          evidence: {
            ...optionRequest.evidence,
            availability: [{ ...offered, ...changed }],
            prices: [{ ...entry, ...changed }],
          },
        });
        expect(stale).toMatchObject({ availability: unknown, matches: false, price: unknown });
      }
      for (const changed of [
        { ...option, roleRevision: 4 },
        { ...option, contentRevision: 3 },
        {
          contentRevision: 4,
          definitionRef: optionRef,
          role: 'PACKAGE_LEVEL',
          uses: ['MATCH'],
        } as const,
      ]) {
        const row = {
          ...candidate,
          variants: [candidate.variants[0], { ...candidate.variants[1], packages: [changed] }],
        };
        expect((yield* resolveProductMetrics({ ...withOption, candidate: row })).price).toEqual(unknown);
      }
      const mixed = { ...entry, context: { ...context, quantity: '10' } };
      expect(
        (yield* resolveProductMetrics({
          ...withOption,
          evidence: { ...withOption.evidence, prices: [...evidence.prices, mixed] },
        })).price,
      ).toEqual(unknown);
    }),
  );

  it.effect('fails required owner outages without a fallback and permits omission for unfiltered safe hits', () =>
    Effect.gen(function* verify() {
      yield* atAdmission;
      const outage = { ...input, evidence: { kind: 'unavailable' } } as const;
      expect(yield* resolveProductMetrics(outage)).toMatchObject({
        availability: unknown,
        matches: true,
        price: unknown,
      });
      const { availability, prices, ...roster } = evidence;
      for (const request of [
        { ...outage, priceRange: { min: '1' } },
        { ...outage, requireAvailable: true },
        { ...input, evidence: { ...roster, prices }, requireAvailable: true },
        { ...input, evidence: { ...roster, availability }, priceSort: 'PRICE_DESC' } as const,
      ]) {
        expect(yield* Effect.flip(resolveProductMetrics(request))).toMatchObject({
          code: 'invalid_facet_owner_facts',
        });
      }
      const invalid = { ...redAvailability, stock: 100 };
      expect(
        yield* Effect.flip(
          resolveProductMetrics({
            ...input,
            evidence: { ...evidence, availability: [invalid] },
            requireAvailable: true,
          }),
        ),
      ).toMatchObject({ code: 'invalid_facet_owner_facts' });
    }),
  );
});
