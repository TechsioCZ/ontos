import { DateTime, Schema, Struct } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  CatalogSearchPricingRequestSchema,
  CatalogSearchPricingResponseSchema,
  CatalogSearchSelectionsResponseSchema,
  catalogSearchPricingMatchesRequest,
} from '../../src/domain/catalog-search-pricing.ts';

import { makeCatalogSearchPricingWire } from '../../src/testing/catalog-search-pricing.ts';

const {
  bare,
  expectedBasis,
  fact,
  group,
  id,
  optionRef,
  pack,
  productRef,
  ref,
  request,
  response,
  unitRef,
  validUntil,
  variantRef,
} = makeCatalogSearchPricingWire({
  amount: '2',
  assessedAt: DateTime.makeUnsafe('2026-12-10T09:00:00.000Z'),
  tenantId: '11111111-1111-4111-8111-000000000001',
  validUntil: DateTime.makeUnsafe('2026-12-10T09:01:00.000Z'),
});
const decodeRequest = Schema.decodeUnknownSync(CatalogSearchPricingRequestSchema);
const decode = Schema.decodeUnknownSync(CatalogSearchPricingResponseSchema);
it('pins the ordered request roster and exact amount, including Products without current choices', () => {
  const parsed = decodeRequest(request);
  const result = decode(response);
  if (result.kind !== 'verified') {
    throw new Error('Expected the complete Catalog roster');
  }
  const independent = Schema.decodeUnknownSync(CatalogSearchSelectionsResponseSchema)({
    basis: expectedBasis,
    kind: 'verified',
    products: [group],
  });
  if (independent.kind !== 'verified') {
    throw new Error('Expected the independent selection roster');
  }
  const roster = independent.products;
  expect(catalogSearchPricingMatchesRequest(parsed, result, roster)).toBe(true);
  expect(catalogSearchPricingMatchesRequest({ ...parsed, amount: '2.00' }, result, roster)).toBe(true);
  expect(catalogSearchPricingMatchesRequest({ ...parsed, amount: '2.0000000000000000001' }, result, roster)).toBe(
    false,
  );
  const reduced = decode({
    ...response,
    handoffs: [bare.handoff],
    products: [{ ...group, selections: [bare.choice] }],
  });
  expect(catalogSearchPricingMatchesRequest(parsed, reduced, roster)).toBe(false);
  const stale = decode({ ...response, basis: { ...expectedBasis, sourceEpoch: '3' } });
  expect(catalogSearchPricingMatchesRequest(parsed, stale, roster)).toBe(false);
  expect(() => decode({ ...response, basis: { ...expectedBasis, tenantId: id(10) } })).toThrow();
  expect(
    catalogSearchPricingMatchesRequest(
      decodeRequest({ ...request, productRefs: [productRef, ref('product', 9)] }),
      result,
      roster,
    ),
  ).toBe(false);
  expect(decode({ ...response, handoffs: [], products: [{ ...group, selections: [] }] })).toMatchObject({
    kind: 'verified',
  });
  for (const kind of ['incomplete', 'unavailable']) {
    expect(decode({ kind })).toEqual({ kind });
  }
  for (const invalid of [
    { amount: '0' },
    { productRefs: [productRef, productRef] },
    { expectedBasis: { ...expectedBasis, tenantId: id(10) } },
  ]) {
    expect(() => decodeRequest({ ...request, ...invalid })).toThrow();
  }
});

it('rejects partial, repeated, foreign, reordered and revision-substituted answers', () => {
  for (const invalid of [
    { products: [group, group] },
    { products: [{ ...group, productRef: ref('product', 9) }] },
    { handoffs: [bare.handoff] },
    { handoffs: [pack.handoff, bare.handoff] },
    { handoffs: [pack.handoff], products: [{ ...group, selections: [pack.choice] }] },
    { handoffs: [bare.handoff, bare.handoff], products: [{ ...group, selections: [bare.choice, bare.choice] }] },
    { products: [{ ...group, selections: [bare.choice, { ...pack.choice, packageRoleRevision: 5 }] }] },
    { products: [{ ...group, selections: group.selections.map((choice) => ({ ...choice, variantRevision: 3 })) }] },
    { handoffs: [bare.handoff, Struct.omit(pack.handoff, ['packageRevision'])] },
    { handoffs: [bare.handoff, { ...pack.handoff, quantity: { ...pack.handoff.quantity, resulting: '3' } }] },
  ]) {
    expect(() => decode({ ...response, ...invalid })).toThrow();
  }
});

it('requires a finite shared lease, not merely two independently valid observations', () => {
  const { completeness, evidence } = pack.handoff;
  const later = '2026-12-10T09:02:00.000Z';
  for (const handoff of [
    {
      ...pack.handoff,
      completeness: Struct.omit(completeness, ['nextApplicabilityBoundary']),
      evidence: Struct.omit(evidence, ['validUntil']),
    },
    { ...pack.handoff, completeness: { ...completeness, ownerRevision: 'other' } },
    {
      ...pack.handoff,
      completeness: { ...completeness, nextApplicabilityBoundary: later, observedAt: validUntil },
      evidence: {
        ...evidence,
        assessedAt: validUntil,
        membership: { ...evidence.membership, observedAt: validUntil },
        validUntil: later,
      },
    },
  ]) {
    expect(() => decode({ ...response, handoffs: [bare.handoff, handoff] })).toThrow();
  }
});

it('requires the selected Product axis or an exclusive owner-confirmed untyped decision', () => {
  const { evidence } = bare.handoff;
  const withoutAxis = evidence.basis.filter(({ role }) => role !== 'VARIANT_AXIS');
  const decision = {
    ...fact('PRODUCT_TYPE_UNTYPED_DECISION', productRef),
    provenance: 'CATALOG_OWNER_CONFIRMED_UNTYPED_DECISION',
  };
  const untyped = [...withoutAxis.filter(({ role }) => role !== 'PRODUCT_TYPE'), decision];
  const answer = (basis: typeof evidence.basis) => ({
    basis: expectedBasis,
    handoffs: [{ ...bare.handoff, evidence: { ...evidence, basis } }],
    kind: 'verified',
    products: [{ ...group, selections: [bare.choice] }],
  });
  expect(decode(answer(untyped)).kind).toBe('verified');
  expect(() => decode({ ...response, handoffs: [...answer(untyped).handoffs, pack.handoff] })).toThrow();
  for (const role of ['VARIANT_AXIS', 'PRODUCT_TYPE', 'CATEGORY']) {
    const changed = evidence.basis.map((entry) =>
      entry.role === role ? { ...entry, source: { ...entry.source, revision: 2 } } : entry,
    );
    expect(decode(answer(changed)).kind).toBe('verified');
    expect(() => decode({ ...response, handoffs: [...answer(changed).handoffs, pack.handoff] })).toThrow();
  }
  for (const basis of [
    withoutAxis,
    [...withoutAxis, fact('VARIANT_AXIS', productRef)],
    [...withoutAxis, { ...fact('VARIANT_AXIS', ref('product', 9)), axisAllowances: [] }],
    [...untyped, { ...fact('VARIANT_AXIS', productRef), axisAllowances: [] }],
    [...evidence.basis, fact('PACKAGE_CONTENT', optionRef, 7)],
    [...evidence.basis, fact('VARIANT', ref('variant', 10))],
  ]) {
    expect(() => decode(answer(basis))).toThrow();
  }
});

it('rejects substituted predicates, excessive leases, incorrect package totals and mixed purchase rules', () => {
  const { completeness, evidence, packageContent } = pack.handoff;
  const late = '2026-12-10T09:10:00.001Z';
  for (const change of [
    {
      completeness: {
        ...completeness,
        scope: { ...completeness.scope, predicateRef: bare.handoff.completeness.scope.predicateRef },
      },
    },
    {
      completeness: {
        ...completeness,
        scope: { ...completeness.scope, declaredScopeRef: 'all', kind: 'SAFELY_BROADER_SCOPE' },
      },
    },
    { completeness: { ...completeness, nextApplicabilityBoundary: late }, evidence: { ...evidence, validUntil: late } },
    { packageContent: { ...packageContent, amount: '20.000000000000000001' } },
    { quantity: { ...pack.handoff.quantity, targetId: variantRef.resourceId } },
    { quantity: { ...pack.handoff.quantity, step: '2' } },
    { quantity: { ...pack.handoff.quantity, rounding: 'DOWN' } },
  ]) {
    expect(() => decode({ ...response, handoffs: [bare.handoff, { ...pack.handoff, ...change }] })).toThrow();
  }
  for (const [unit, revision] of [
    [unitRef, 2],
    [ref('product-unit', 11), 1],
  ] as const) {
    const quantityBasis = { ...pack.choice.quantityBasis, unitRef: unit, unitRuleRevision: revision };
    const handoff = {
      ...pack.handoff,
      evidence: {
        ...evidence,
        basis: evidence.basis.map((f) => (f.role === 'UNIT_RULE' ? fact('UNIT_RULE', unit, revision) : f)),
      },
      quantity: { ...pack.handoff.quantity, unitId: unit.resourceId, unitRuleRevision: revision },
      quantityBasis,
      unitRef: unit,
    };
    expect(() =>
      decode({
        ...response,
        handoffs: [bare.handoff, handoff],
        products: [{ ...group, selections: [bare.choice, { ...pack.choice, quantityBasis }] }],
      }),
    ).toThrow();
  }
});

it('requires a positive whole lower package count on a nested content path', () => {
  const { evidence, packageContent, packageRevision } = pack.handoff;
  const lower = fact('PACKAGE_CONTENT', ref('package-definition', 12), 3);
  const nested = (count: string) => ({
    ...response,
    handoffs: [
      bare.handoff,
      {
        ...pack.handoff,
        evidence: { ...evidence, basis: [...evidence.basis, lower] },
        packageContent: { ...packageContent, path: [...packageContent.path, lower.source] },
        packageRevision: { ...packageRevision, lower: { count, revision: lower.source } },
      },
    ],
  });
  expect(decode(nested('2')).kind).toBe('verified');
  for (const count of ['0', '0.5', '1.0', 'unknown']) {
    expect(() => decode(nested(count))).toThrow();
  }
});

it('binds even a unanimously changed Product revision to the independent roster', () => {
  const handoffs = response.handoffs.map((handoff) => ({
    ...handoff,
    evidence: {
      ...handoff.evidence,
      basis: handoff.evidence.basis.map((entry) => (entry.role === 'PRODUCT' ? fact('PRODUCT', productRef, 2) : entry)),
    },
  }));
  expect(() => decode({ ...response, handoffs })).toThrow();
  const substituted = decode({ ...response, handoffs, products: [{ ...group, productRevision: 2 }] });
  const original = decode(response);
  if (original.kind !== 'verified') {
    throw new Error('Expected original owner revision');
  }
  expect(catalogSearchPricingMatchesRequest(decodeRequest(request), substituted, original.products)).toBe(false);
});
it('rejects unchanged off-step quantities and indivisible fractions', () => {
  const { handoff } = bare;
  const answer = (requested: string, step: string, divisible: boolean) => ({
    ...response,
    handoffs: [
      {
        ...handoff,
        completeness: {
          ...handoff.completeness,
          scope: {
            ...handoff.completeness.scope,
            predicateRef: `commerce.catalog.quantity-preparation:${handoff.equivalentSelectionKey}:PRICING:${requested}`,
          },
        },
        divisible,
        quantity: { ...handoff.quantity, requested, resulting: requested, step },
      },
    ],
    products: [{ ...group, selections: [bare.choice] }],
  });
  expect(() => decode(answer('2', '3', true))).toThrow();
  expect(() => decode(answer('0.5', '0.5', false))).toThrow();
  expect(decode(answer('0.5', '0.5', true)).kind).toBe('verified');
});
