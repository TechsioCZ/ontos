import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CATALOG_SEARCH_REF_LIMIT,
  CatalogSearchBasisSchema,
  CatalogSearchCurrentnessRequestSchema,
  CatalogSearchCurrentnessResponseSchema,
  CatalogSearchIntervalSchema,
  CatalogSearchPageCoverageSchema,
  CatalogSearchRestartSchema,
  catalogSearchBasisBelongsToTenant,
  sameCatalogSearchBasis,
} from '../../src/domain/catalog-search-basis.ts';
import { CatalogSearchImpactReceiptSchema } from '../../src/domain/catalog-search-impact.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const foreignTenantId = '22222222-2222-4222-8222-222222222222';
const firstProductId = '33333333-3333-4333-8333-333333333333';
const secondProductId = '44444444-4444-4444-8444-444444444444';
const docDigest = 'a3f1c2d4e5b60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

const basis = {
  incarnation: '55555555-5555-4555-8555-555555555555',
  inventoryEpoch: '12',
  locale: 'cs-CZ',
  publicProfile: '3',
  schemaVersion: '1',
  sourceEpoch: '48',
  tenantId,
};
const productRef = (resourceId: string, owner = tenantId) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId: owner,
});
const lower = 'aaaaaaaa-0000-4000-8000-000000000001';
const next = 'aaaaaaaa-0000-4000-8000-000000000002';
const memberOf = (resourceId: string) => ({ docDigest, productRef: productRef(resourceId) });
const currentFor = (validFrom: string, validUntil: string) => ({
  _tag: 'CURRENT',
  validity: { validFrom, validUntil },
});
const numberedProductId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const members = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ docDigest, productRef: productRef(numberedProductId(index)) }));

const decodeBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema);
const decodeRequest = Schema.decodeUnknownSync(CatalogSearchCurrentnessRequestSchema);
const decodeResponse = Schema.decodeUnknownSync(CatalogSearchCurrentnessResponseSchema);
const decodeCoverage = Schema.decodeUnknownSync(CatalogSearchPageCoverageSchema);
const decodeInterval = Schema.decodeUnknownSync(CatalogSearchIntervalSchema);
const decodeReceipt = Schema.decodeUnknownSync(CatalogSearchImpactReceiptSchema);

it('carries exactly tenant, incarnation, both epochs, public profile, locale and schema version', () => {
  const decoded = decodeBasis(basis);
  expect(decoded).toEqual(basis);
  expect(Object.keys(decoded).toSorted()).toEqual([
    'incarnation',
    'inventoryEpoch',
    'locale',
    'publicProfile',
    'schemaVersion',
    'sourceEpoch',
    'tenantId',
  ]);
  expect(Schema.encodeSync(CatalogSearchBasisSchema)(decoded)).toEqual(basis);
});

it.each(['incarnation', 'inventoryEpoch', 'locale', 'publicProfile', 'schemaVersion', 'sourceEpoch', 'tenantId'])(
  'rejects a basis without %s',
  (missing) => {
    expect(() => decodeBasis(Object.fromEntries(Object.entries(basis).filter(([key]) => key !== missing)))).toThrow();
  },
);

it.each([
  { incarnation: 'restore-1' },
  { inventoryEpoch: '-1' },
  { sourceEpoch: '012' },
  { sourceEpoch: '9223372036854775808' },
  { publicProfile: '' },
  { schemaVersion: '2' },
  { locale: ' cs-CZ' },
  { locale: 'cs_CZ' },
  { locale: 'cs-cz' },
  { incarnation: basis.incarnation.replace('5555-4555', 'AAAA-4AAA') },
  { tenantId: 'AAAAAAAA-1111-4111-8111-111111111111' },
  { tenantId: 'tenant' },
])('rejects a basis with the invalid stamp %j', (replacement) => {
  expect(() => decodeBasis({ ...basis, ...replacement })).toThrow();
});

it('treats a repeated epoch of another incarnation as a different basis', () => {
  const restored = { ...basis, incarnation: '66666666-6666-4666-8666-666666666666' };
  expect(sameCatalogSearchBasis(basis, { ...basis })).toBe(true);
  expect(sameCatalogSearchBasis(basis, restored)).toBe(false);
  expect(sameCatalogSearchBasis(basis, { ...basis, sourceEpoch: '49' })).toBe(false);
});

it('accepts a currentness request with zero Product refs', () => {
  expect(decodeRequest({ expectedBasis: basis, products: [] })).toEqual({ expectedBasis: basis, products: [] });
});

it('accepts the largest currentness request and rejects one more Product ref', () => {
  expect(decodeRequest({ expectedBasis: basis, products: members(CATALOG_SEARCH_REF_LIMIT) }).products).toHaveLength(
    30,
  );
  expect(() => decodeRequest({ expectedBasis: basis, products: members(CATALOG_SEARCH_REF_LIMIT + 1) })).toThrow();
});

it.each(['', '   ', 'A3F1', docDigest.toUpperCase(), `${docDigest}0`])('rejects the digest %j', (digest) => {
  expect(() =>
    decodeRequest({ expectedBasis: basis, products: [{ docDigest: digest, productRef: productRef(firstProductId) }] }),
  ).toThrow();
});

it('rejects a basis of another Tenant than the named Products', () => {
  const products = [{ docDigest, productRef: productRef(firstProductId) }];
  expect(decodeRequest({ expectedBasis: basis, products }).products).toHaveLength(1);
  expect(() => decodeRequest({ expectedBasis: { ...basis, tenantId: foreignTenantId }, products })).toThrow();
  expect(() =>
    decodeRequest({
      expectedBasis: basis,
      products: [...products, { docDigest, productRef: productRef(secondProductId, foreignTenantId) }],
    }),
  ).toThrow();
});

it('rejects a basis of another Tenant than the verified scope', () => {
  expect(catalogSearchBasisBelongsToTenant(decodeBasis(basis), tenantId)).toBe(true);
  expect(catalogSearchBasisBelongsToTenant(decodeBasis(basis), foreignTenantId)).toBe(false);
});

it('rejects a Product named twice in one currentness request', () => {
  const member = { docDigest, productRef: productRef(firstProductId) };
  expect(() => decodeRequest({ expectedBasis: basis, products: [member, member] })).toThrow();
});

it('rejects the same Product named in both hex cases', () => {
  expect(decodeRequest({ expectedBasis: basis, products: [memberOf(lower)] }).products).toHaveLength(1);
  expect(() => decodeRequest({ expectedBasis: basis, products: [memberOf(lower.toUpperCase())] })).toThrow();
  expect(() =>
    decodeRequest({ expectedBasis: basis, products: [memberOf(lower), memberOf(lower.toUpperCase())] }),
  ).toThrow();
  expect(() =>
    decodeRequest({
      expectedBasis: basis,
      products: [{ docDigest, productRef: productRef(lower, tenantId.replace('1111-4111', 'AAAA-4AAA')) }],
    }),
  ).toThrow();
});

it('orders a validity interval by instant across both timestamp spellings', () => {
  expect(Object.keys(decodeResponse(currentFor('2026-12-04T10:00:00Z', '2026-12-04T10:00:00.500Z')))).toHaveLength(2);
  expect(Object.keys(decodeResponse(currentFor('2026-12-04T10:00:00.500Z', '2026-12-04T10:00:01Z')))).toHaveLength(2);
  expect(() => decodeResponse(currentFor('2026-12-04T10:00:00.500Z', '2026-12-04T10:00:00Z'))).toThrow();
  expect(() => decodeResponse(currentFor('2026-12-04T10:00:00Z', '2026-12-04T10:00:00.000Z'))).toThrow();
  expect(() => decodeResponse(currentFor('2026-12-04T10:00:00.000Z', '2026-12-04T10:00:00Z'))).toThrow();
});

it('answers with a verdict and a validity interval only', () => {
  const validity = { validFrom: '2026-12-04T10:00:00.000Z', validUntil: '2026-12-04T10:05:00.000Z' };
  const current = { _tag: 'CURRENT', validity };
  const withLeaks = { ...current, inventory: [], products: [productRef(firstProductId)], row: { title: 'Kolo' } };
  expect(Object.values(decodeResponse(current))).toContainEqual(validity);
  expect(Object.keys(decodeResponse(current))).toHaveLength(2);
  expect(Object.keys(decodeResponse(withLeaks))).toEqual(Object.keys(decodeResponse(current)));
  expect(Object.keys(decodeResponse({ _tag: 'STALE', productRef: productRef(firstProductId), validity }))).toHaveLength(
    1,
  );
  expect(Object.keys(decodeResponse({ _tag: 'UNAVAILABLE' }))).toHaveLength(1);
});

it.each([
  { _tag: 'CURRENT' },
  { _tag: 'CURRENT', validity: { validFrom: '2026-12-04T10:00:00.000Z' } },
  { _tag: 'CURRENT', validity: { validFrom: '2026-12-04T10:05:00.000Z', validUntil: '2026-12-04T10:05:00.000Z' } },
  { _tag: 'UNVERIFIABLE' },
])('rejects the currentness answer %j', (answer) => {
  expect(() => decodeResponse(answer)).toThrow();
});

it('keeps basis and interval on an empty terminal page', () => {
  const emptyRoot = { basis, interval: { _tag: 'ROOT' }, position: { _tag: 'SUFFIX_EXHAUSTED' } };
  const emptySuffix = {
    basis,
    interval: { _tag: 'AFTER', afterProductId: firstProductId },
    position: { _tag: 'SUFFIX_EXHAUSTED' },
  };
  expect(decodeCoverage(emptyRoot).basis).toEqual(basis);
  expect(Object.keys(decodeCoverage(emptyRoot))).toEqual(['basis', 'interval', 'position']);
  expect(decodeCoverage(emptySuffix).basis).toEqual(basis);
  expect(Object.values(decodeCoverage(emptySuffix).interval)).toContain(firstProductId);
  expect(() => decodeCoverage({ interval: emptyRoot.interval, position: emptyRoot.position })).toThrow();
  expect(() => decodeCoverage({ basis, position: emptyRoot.position })).toThrow();
});

it('continues only on the page basis at the end of the page interval', () => {
  const interval = { _tag: 'AFTER', afterProductId: firstProductId, throughProductId: secondProductId };
  const more = (afterProductId: string, cursorBasis = basis) => ({
    basis,
    interval,
    position: { _tag: 'MORE', cursor: { afterProductId, basis: cursorBasis } },
  });
  expect(decodeCoverage(more(secondProductId)).basis).toEqual(basis);
  expect(() => decodeCoverage(more(firstProductId))).toThrow();
  expect(() => decodeCoverage(more(secondProductId, { ...basis, sourceEpoch: '49' }))).toThrow();
  expect(() =>
    decodeCoverage({
      basis,
      interval: { _tag: 'ROOT' },
      position: { _tag: 'MORE', cursor: { afterProductId: firstProductId, basis } },
    }),
  ).toThrow();
});

it('rejects an interval that ends before it starts', () => {
  expect(() =>
    decodeInterval({ _tag: 'AFTER', afterProductId: secondProductId, throughProductId: firstProductId }),
  ).toThrow();
});

it('rejects an interval that advances only by hex case', () => {
  expect(Object.values(decodeInterval({ _tag: 'AFTER', afterProductId: lower, throughProductId: next }))).toContain(
    next,
  );
  expect(() =>
    decodeInterval({ _tag: 'AFTER', afterProductId: lower.toUpperCase(), throughProductId: lower }),
  ).toThrow();
  expect(() =>
    decodeInterval({ _tag: 'AFTER', afterProductId: lower, throughProductId: next.toUpperCase() }),
  ).toThrow();
  expect(() => decodeInterval({ _tag: 'ROOT', throughProductId: lower.toUpperCase() })).toThrow();
  expect(() =>
    decodeCoverage({
      basis,
      interval: { _tag: 'ROOT', throughProductId: lower },
      position: { _tag: 'MORE', cursor: { afterProductId: lower.toUpperCase(), basis } },
    }),
  ).toThrow();
});

it('restarts on the current basis', () => {
  const restart = { _tag: 'RESTART', currentBasis: { ...basis, sourceEpoch: '49' } };
  expect(Schema.decodeUnknownSync(CatalogSearchRestartSchema)(restart).currentBasis).toEqual(restart.currentBasis);
  expect(() => Schema.decodeUnknownSync(CatalogSearchRestartSchema)({ _tag: 'RESTART' })).toThrow();
});

const receipt = {
  _tag: 'IMPACTS',
  afterImpactSeq: '100',
  basis,
  impacts: [
    { _tag: 'PRODUCT', impactSeq: '101', productRef: productRef(firstProductId), sourceEpoch: '47' },
    { _tag: 'PRODUCT', impactSeq: '102', productRef: productRef(secondProductId), sourceEpoch: '47' },
    { _tag: 'SHARED_FAMILY', impactSeq: '110', sourceEpoch: '48' },
  ],
  position: { _tag: 'WATERMARK_REACHED' },
  throughImpactSeq: '110',
};

it('reads an ordered impact receipt with old and new parents and a shared-family marker', () => {
  const decoded = decodeReceipt(receipt);
  expect(decoded.impacts.map(({ impactSeq }) => impactSeq)).toEqual(['101', '102', '110']);
  expect(decoded.basis).toEqual(basis);
  expect(decoded.throughImpactSeq).toBe(receipt.throughImpactSeq);
});

it('accepts an empty receipt as the proof that nothing changed', () => {
  const unchanged = { ...receipt, impacts: [], throughImpactSeq: '100' };
  expect(decodeReceipt(unchanged).impacts).toEqual([]);
});

const [firstImpact, secondImpact] = receipt.impacts;
const single = { throughImpactSeq: '101' };

it.each([
  { ...single, impacts: [firstImpact] },
  { ...single, impacts: [{ ...firstImpact, sourceEpoch: '48' }] },
  { ...single, impacts: [firstImpact], position: { _tag: 'MORE' } },
  { ...single, impacts: [{ ...firstImpact, productRef: productRef(lower) }] },
  { impacts: [firstImpact, secondImpact], throughImpactSeq: '102' },
])('accepts the impact receipt control %j', (replacement) => {
  expect(decodeReceipt({ ...receipt, ...replacement }).throughImpactSeq).toBe(replacement.throughImpactSeq);
});

it.each([
  { impacts: [secondImpact, firstImpact], throughImpactSeq: '101' },
  { impacts: [firstImpact, firstImpact], throughImpactSeq: '101' },
  { impacts: [{ ...firstImpact, impactSeq: '100' }], throughImpactSeq: '100' },
  { throughImpactSeq: '109' },
  { throughImpactSeq: '111' },
  { ...single, impacts: [{ ...firstImpact, productRef: productRef(firstProductId, foreignTenantId) }] },
  { ...single, impacts: [{ ...firstImpact, productRef: productRef(lower.toUpperCase()) }] },
  { ...single, impacts: [{ ...firstImpact, sourceEpoch: '49' }] },
  { impacts: [], position: { _tag: 'MORE' }, throughImpactSeq: '100' },
])('rejects the impact receipt change %j', (replacement) => {
  expect(() => decodeReceipt({ ...receipt, ...replacement })).toThrow();
});
