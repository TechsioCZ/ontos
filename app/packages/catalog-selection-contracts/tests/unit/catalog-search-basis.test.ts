import { Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CatalogSearchBasisSchema,
  CatalogSearchCurrentnessRequestSchema,
  CatalogSearchCurrentnessResponseSchema,
  CatalogSearchIntervalSchema,
  CatalogSearchPageCoverageSchema,
  CatalogSearchRestartSchema,
  catalogSearchBasisBelongsToTenant,
  catalogSearchBasisStamp,
  parseCatalogSearchBasisStamp,
  sameCatalogSearchBasis,
} from '../../src/domain/catalog-search-basis.ts';
import { CatalogSearchImpactReceiptSchema } from '../../src/domain/catalog-search-impact.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const foreignTenantId = '22222222-2222-4222-8222-222222222222';
const firstProductId = '33333333-3333-4333-8333-333333333333';
const secondProductId = '44444444-4444-4444-8444-444444444444';
const boundary = '2026-12-04T10:00:00.123456Z';
const laterBoundary = '2026-12-04T10:00:00.123457Z';

const basis = {
  incarnation: '55555555-5555-4555-8555-555555555555',
  inventoryEpoch: '12',
  locale: 'cs-CZ',
  schemaVersion: '1',
  sourceEpoch: '48',
  tenantId,
};
const bounded = { ...basis, nextBoundary: boundary };
const basisKeys = ['incarnation', 'inventoryEpoch', 'locale', 'schemaVersion', 'sourceEpoch', 'tenantId'];
const productRef = (resourceId: string, owner = tenantId) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId: owner,
});
const lower = 'aaaaaaaa-0000-4000-8000-000000000001';
const next = 'aaaaaaaa-0000-4000-8000-000000000002';
const strict = { onExcessProperty: 'error' } as const;

const decodeBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema);
const decodeStrictBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema, strict);
const decodeRequest = Schema.decodeUnknownSync(CatalogSearchCurrentnessRequestSchema);
const decodeStrictRequest = Schema.decodeUnknownSync(CatalogSearchCurrentnessRequestSchema, strict);
const decodeResponse = Schema.decodeUnknownSync(CatalogSearchCurrentnessResponseSchema);
const decodeStrictResponse = Schema.decodeUnknownSync(CatalogSearchCurrentnessResponseSchema, strict);
const decodeCoverage = Schema.decodeUnknownSync(CatalogSearchPageCoverageSchema);
const decodeInterval = Schema.decodeUnknownSync(CatalogSearchIntervalSchema);
const decodeReceipt = Schema.decodeUnknownSync(CatalogSearchImpactReceiptSchema);

it('carries exactly tenant, incarnation, both epochs, locale and schema version without a boundary', () => {
  const decoded = decodeStrictBasis(basis);
  expect(decoded).toEqual(basis);
  expect(Object.keys(decoded).toSorted()).toEqual(basisKeys);
  expect(Schema.encodeSync(CatalogSearchBasisSchema)(decoded)).toEqual(basis);
});

it('carries the next boundary when one exists', () => {
  const decoded = decodeStrictBasis(bounded);
  expect(decoded).toEqual(bounded);
  expect(Object.keys(decoded).toSorted()).toEqual([...basisKeys, 'nextBoundary'].toSorted());
  expect(Schema.encodeSync(CatalogSearchBasisSchema)(decoded)).toEqual(bounded);
});

it.each(['incarnation', 'inventoryEpoch', 'locale', 'schemaVersion', 'sourceEpoch', 'tenantId'])(
  'rejects a basis without %s',
  (missing) => {
    expect(() => decodeBasis(Object.fromEntries(Object.entries(basis).filter(([key]) => key !== missing)))).toThrow();
  },
);

it('treats the removed public profile revision as an excess property', () => {
  const withProfile = { ...basis, publicProfile: '3' };
  expect(() => decodeStrictBasis(withProfile)).toThrow();
  expect(Object.keys(decodeBasis(withProfile)).toSorted()).toEqual(basisKeys);
});

it.each([
  { incarnation: 'restore-1' },
  { inventoryEpoch: '-1' },
  { sourceEpoch: '012' },
  { sourceEpoch: '9223372036854775808' },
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

it.each([
  '2026-12-04T10:00:00.123Z',
  '2026-12-04T10:00:00Z',
  '2026-12-04T10:00:00.1234567Z',
  '2026-12-04T10:00:00.123456+00:00',
  '2026-12-04T11:00:00.123456+01:00',
  '2026-12-04T10:00:00.123456',
  '2026-12-04 10:00:00.123456Z',
  '2026-12-04T10:00:00.123456z',
  '2026-13-04T10:00:00.123456Z',
  '2026-02-30T10:00:00.123456Z',
  '2026-12-04T24:00:00.123456Z',
  '2026-12-04T10:00:00.12345aZ',
  '+02026-12-04T10:00:00.123456Z',
  '',
  '-',
])('rejects the boundary spelling %j', (nextBoundary) => {
  expect(() => decodeBasis({ ...basis, nextBoundary })).toThrow();
});

it('treats a repeated epoch of another incarnation as a different basis', () => {
  const restored = { ...basis, incarnation: '66666666-6666-4666-8666-666666666666' };
  expect(sameCatalogSearchBasis(basis, { ...basis })).toBe(true);
  expect(sameCatalogSearchBasis(basis, restored)).toBe(false);
  expect(sameCatalogSearchBasis(basis, { ...basis, sourceEpoch: '49' })).toBe(false);
  expect(sameCatalogSearchBasis(basis, { ...basis, inventoryEpoch: '13' })).toBe(false);
});

it('distinguishes two boundaries and an absent boundary from a present one', () => {
  expect(sameCatalogSearchBasis(bounded, { ...bounded })).toBe(true);
  expect(sameCatalogSearchBasis(bounded, { ...bounded, nextBoundary: laterBoundary })).toBe(false);
  expect(sameCatalogSearchBasis(basis, bounded)).toBe(false);
  expect(sameCatalogSearchBasis(bounded, basis)).toBe(false);
  expect(sameCatalogSearchBasis(basis, { ...basis })).toBe(true);
});

it('rejects a basis of another Tenant than the verified scope', () => {
  expect(catalogSearchBasisBelongsToTenant(decodeBasis(basis), tenantId)).toBe(true);
  expect(catalogSearchBasisBelongsToTenant(decodeBasis(basis), foreignTenantId)).toBe(false);
});

const stampText = `v1|${tenantId}|${basis.incarnation}|12|48|-|cs-CZ`;
const boundedStampText = `v1|${tenantId}|${basis.incarnation}|12|48|${boundary}|cs-CZ`;
const hexTenantId = 'abcdef01-1111-4111-8111-111111111111';
const hexIncarnation = 'fedcba98-5555-4555-8555-555555555555';
const hexStampText = `v1|${hexTenantId}|${hexIncarnation}|12|48|-|cs-CZ`;

it('spells the basis stamp with every part in its fixed position', () => {
  expect(catalogSearchBasisStamp(decodeBasis(basis))).toBe(stampText);
  expect(catalogSearchBasisStamp(decodeBasis(bounded))).toBe(boundedStampText);
});

it('round-trips the basis stamp with and without a boundary', () => {
  expect(parseCatalogSearchBasisStamp(stampText)).toEqual(Result.succeed(decodeBasis(basis)));
  expect(parseCatalogSearchBasisStamp(boundedStampText)).toEqual(Result.succeed(decodeBasis(bounded)));
  const restored = Result.getOrThrow(parseCatalogSearchBasisStamp(boundedStampText));
  expect(sameCatalogSearchBasis(restored, bounded)).toBe(true);
  expect(catalogSearchBasisStamp(restored)).toBe(boundedStampText);
});

it('gives bases that differ only in the boundary different stamps', () => {
  expect(catalogSearchBasisStamp(decodeBasis(bounded))).not.toBe(
    catalogSearchBasisStamp(decodeBasis({ ...bounded, nextBoundary: laterBoundary })),
  );
  expect(catalogSearchBasisStamp(decodeBasis(bounded))).not.toBe(catalogSearchBasisStamp(decodeBasis(basis)));
});

it('accepts the lowercase identity spelling the uppercase controls change', () => {
  expect(parseCatalogSearchBasisStamp(hexStampText)).toEqual(
    Result.succeed(decodeBasis({ ...basis, incarnation: hexIncarnation, tenantId: hexTenantId })),
  );
});

it.each([
  { label: 'a wrong version', text: stampText.replace(/^v1/u, 'v2') },
  { label: 'an uppercase version', text: stampText.replace(/^v1/u, 'V1') },
  { label: 'a missing version', text: stampText.replace(/^v1\|/u, '') },
  { label: 'a missing part', text: stampText.replace('|12|', '|') },
  { label: 'an empty boundary part', text: stampText.replace('|-|', '||') },
  { label: 'an extra part', text: `${stampText}|x` },
  { label: 'an uppercase Tenant', text: hexStampText.replace(hexTenantId, hexTenantId.toUpperCase()) },
  { label: 'an uppercase incarnation', text: hexStampText.replace(hexIncarnation, hexIncarnation.toUpperCase()) },
  { label: 'trailing text', text: `${stampText} ` },
  { label: 'a trailing newline', text: `${stampText}\n` },
  { label: 'leading text', text: ` ${stampText}` },
  { label: 'a padded epoch', text: stampText.replace('|48|', '|048|') },
  { label: 'a millisecond boundary', text: stampText.replace('|-|', '|2026-12-04T10:00:00.123Z|') },
  { label: 'an offset boundary', text: stampText.replace('|-|', '|2026-12-04T10:00:00.123456+00:00|') },
  { label: 'a non-canonical locale', text: stampText.replace(/cs-CZ$/u, 'cs-cz') },
  { label: 'an empty text', text: '' },
])('rejects a stamp with $label', ({ text }) => {
  expect(Result.isFailure(parseCatalogSearchBasisStamp(text))).toBe(true);
});

it('asks currentness with the expected basis only', () => {
  expect(decodeStrictRequest({ expectedBasis: basis })).toEqual({ expectedBasis: basis });
  expect(decodeStrictRequest({ expectedBasis: bounded })).toEqual({ expectedBasis: bounded });
  expect(Object.keys(decodeRequest({ expectedBasis: basis, products: [] }))).toEqual(['expectedBasis']);
  expect(() => decodeStrictRequest({ expectedBasis: basis, products: [] })).toThrow();
  expect(() => decodeRequest({})).toThrow();
});

it.each(['CURRENT', 'STALE', 'UNAVAILABLE'])('answers %s as a verdict without any field', (verdict) => {
  expect(Object.keys(decodeStrictResponse({ _tag: verdict }))).toEqual(['_tag']);
  const withLeaks = {
    _tag: verdict,
    inventory: [],
    products: [productRef(firstProductId)],
    validity: { validFrom: '2026-12-04T10:00:00.000Z', validUntil: '2026-12-04T10:05:00.000Z' },
  };
  expect(Object.keys(decodeResponse(withLeaks))).toEqual(['_tag']);
  expect(() => decodeStrictResponse(withLeaks)).toThrow();
});

it.each([{ _tag: 'UNVERIFIABLE' }, {}])('rejects the currentness answer %j', (answer) => {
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
  expect(() => decodeCoverage(more(secondProductId, bounded))).toThrow();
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

const keyedImpact = (productRefs: readonly unknown[]) => ({
  _tag: 'SHARED_KEYED',
  impactSeq: '101',
  productRefs,
  sourceEpoch: '47',
});
const keyedIds = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    productRef(`aaaaaaaa-0000-4000-8000-${index.toString(16).padStart(12, '0')}`),
  );

it.each([
  { ...single, impacts: [keyedImpact([])] },
  { ...single, impacts: [keyedImpact([productRef(lower), productRef(next)])] },
  { ...single, impacts: [keyedImpact(keyedIds(1000))] },
])('accepts the keyed impact control %#', (replacement) => {
  expect(decodeReceipt({ ...receipt, ...replacement }).throughImpactSeq).toBe(replacement.throughImpactSeq);
});

it.each([
  { ...single, impacts: [keyedImpact([productRef(next), productRef(lower)])] },
  { ...single, impacts: [keyedImpact([productRef(lower), productRef(lower)])] },
  { ...single, impacts: [keyedImpact([productRef(lower, foreignTenantId)])] },
  { ...single, impacts: [keyedImpact(keyedIds(1001))] },
  {
    impacts: [keyedImpact(keyedIds(600)), { ...keyedImpact(keyedIds(401)), impactSeq: '102' }],
    throughImpactSeq: '102',
  },
])('rejects the keyed impact change %#', (replacement) => {
  expect(() => decodeReceipt({ ...receipt, ...replacement })).toThrow();
});
