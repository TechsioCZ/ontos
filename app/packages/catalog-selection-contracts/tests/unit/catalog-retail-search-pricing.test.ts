import { DateTime, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  CatalogRetailSearchPricingRequestSchema,
  CatalogRetailSearchPricingResponseSchema,
  catalogRetailSearchPricingMatchesRequest,
} from '../../src/domain/catalog-retail-search-pricing.ts';
import { CATALOG_SEARCH_PARSE_OPTIONS } from '../../src/domain/catalog-search-member.ts';
import { makeCatalogSearchPricingWire } from '../../src/testing/catalog-search-pricing.ts';

const {
  bare,
  group,
  ref,
  request,
  response: pricing,
} = makeCatalogSearchPricingWire({
  amount: '2',
  assessedAt: DateTime.makeUnsafe('2026-12-10T09:00:00.000Z'),
  tenantId: '11111111-1111-4111-8111-000000000001',
  validUntil: DateTime.makeUnsafe('2026-12-10T09:01:00.000Z'),
});
const selections = { basis: pricing.basis, kind: 'verified', products: pricing.products };
const wire = { kind: 'verified', pricing, selections };
const decode = Schema.decodeUnknownSync(CatalogRetailSearchPricingResponseSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const parseRequest = Schema.decodeUnknownSync(CatalogRetailSearchPricingRequestSchema);

it('pins the requested amount, basis and Product refs to both verified reads', () => {
  const result = decode(wire);
  expect(catalogRetailSearchPricingMatchesRequest(parseRequest(request), result)).toBe(true);
  expect(catalogRetailSearchPricingMatchesRequest(parseRequest({ ...request, amount: '1' }), result)).toBe(false);
  expect(
    catalogRetailSearchPricingMatchesRequest(parseRequest({ ...request, productRefs: [ref('product', 10)] }), result),
  ).toBe(false);
  expect(
    catalogRetailSearchPricingMatchesRequest(
      parseRequest({ ...request, expectedBasis: { ...pricing.basis, sourceEpoch: '3' } }),
      result,
    ),
  ).toBe(false);
  expect(catalogRetailSearchPricingMatchesRequest(parseRequest(request), decode({ kind: 'unavailable' }))).toBe(false);
});

it('rejects split snapshots, changed revisions, missing choices and incomplete evidence', () => {
  for (const other of [
    { ...selections, basis: { ...pricing.basis, sourceEpoch: '3' } },
    { ...selections, products: [{ ...group, productRevision: 2 }] },
    { ...selections, products: [{ ...group, selections: [bare.choice] }] },
    { ...selections, products: [...pricing.products, { ...group, productRef: ref('product', 10), selections: [] }] },
    { kind: 'incomplete' },
  ]) {
    expect(() => decode({ ...wire, selections: other })).toThrow();
  }
  expect(() => decode({ ...wire, pricing: { ...pricing, handoffs: [] } })).toThrow();
  expect(() => decode({ ...wire, pricing: { kind: 'unavailable' } })).toThrow();
  expect(() => decode({ kind: 'unavailable', pricing })).toThrow();
});
