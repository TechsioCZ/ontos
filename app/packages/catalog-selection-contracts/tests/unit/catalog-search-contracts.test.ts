import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';
import { executeDiscoveryClassificationsWithAuthorization } from '../../src/api/discovery-classifications-client.ts';
import { executeGuestProductClassificationWithAuthorization } from '../../src/api/guest-product-classification-client.ts';
import { Effect, Exit, Schema } from 'effect';
import { HttpApiClient } from 'effect/http-api';
import { expect, it } from 'effect-rstest';

import {
  DiscoveryClassificationsApi,
  discoveryClassificationsOperation,
} from '../../src/apis/discovery-classifications.ts';
import { GuestProductClassificationApi } from '../../src/apis/guest-product-classification.ts';
import {
  CatalogSearchSourceRequestSchema,
  CatalogSearchSourceResponseSchema,
  catalogSearchSourceResponseMatchesRequest,
} from '../../src/domain/catalog-search-source-contract.ts';
import { CatalogSearchCandidateSchema } from '../../src/domain/catalog-search-facts.ts';
import { CATALOG_SEARCH_PARSE_OPTIONS } from '../../src/domain/catalog-search-member.ts';
import {
  DiscoveryClassificationObservationSchema,
  DiscoveryClassificationsRequestSchema,
  DiscoveryClassificationsResponseSchema,
  discoveryClassificationsMatchRequest,
} from '../../src/domain/discovery-classifications-contract.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const foreignTenant = '22222222-2222-4222-8222-222222222222';
const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const productRef = (index: number, owner = tenantId) => ({
  moduleId: 'commerce.catalog',
  resourceId: id(index),
  resourceType: 'commerce.catalog.product',
  tenantId: owner,
});
const basis = {
  incarnation: '55555555-5555-4555-8555-555555555555',
  inventoryEpoch: '12',
  locale: 'cs-CZ',
  nextBoundary: '2026-12-05T00:00:00.000000Z',
  schemaVersion: '1' as const,
  sourceEpoch: '48',
  tenantId,
};
const request = Schema.decodeUnknownSync(CatalogSearchSourceRequestSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const response = Schema.decodeUnknownSync(CatalogSearchSourceResponseSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const classificationRequest = Schema.decodeUnknownSync(
  DiscoveryClassificationsRequestSchema,
  CATALOG_SEARCH_PARSE_OPTIONS,
);
const classificationResponse = Schema.decodeUnknownSync(
  DiscoveryClassificationsResponseSchema,
  CATALOG_SEARCH_PARSE_OPTIONS,
);
const refRequest = { _tag: 'BY_REFS', locale: basis.locale, productRefs: [productRef(1), productRef(2)] };
const first = { _tag: 'OVERSIZE', productRef: productRef(1) };
const second = { _tag: 'NOT_FOUND', productRef: productRef(2) };

it('decodes all four build modes, and rejects limits outside 1..30', () => {
  const root = { _tag: 'ROOT', limit: 1, locale: basis.locale };
  const after = { _tag: 'AFTER', afterProductId: id(1), basis, limit: 30 };
  const impact = { _tag: 'IMPACT_SINCE', afterImpactSeq: '0', basis, limit: 10 };
  expect([root, after, impact, refRequest].map((input) => request(input))).toEqual([root, after, impact, refRequest]);
  expect(() => request({ ...root, limit: 0 })).toThrow();
  expect(() => request({ ...after, limit: 31 })).toThrow();
  expect(() => request({ ...impact, afterImpactSeq: '-1' })).toThrow();
  expect(() => request({ ...root, locale: 'cs-cz' })).toThrow();
  const { nextBoundary: _omitted, ...unbounded } = basis;
  expect(request({ ...after, basis: unbounded })).toEqual({ ...after, basis: unbounded });
  expect(() => request({ ...after, basis: { ...basis, publicProfile: '3' } })).toThrow();
  expect(() => request({ ...impact, basis: { ...basis, nextBoundary: '2026-12-05T00:00:00.000Z' } })).toThrow();
});

it('accepts 1..30 unique Product refs in exactly one Tenant', () => {
  expect(() =>
    request({ ...refRequest, productRefs: Array.from({ length: 30 }, (_, index) => productRef(index)) }),
  ).not.toThrow();
  for (const productRefs of [
    [],
    [productRef(1), productRef(1)],
    [productRef(1), productRef(2, foreignTenant)],
    Array.from({ length: 31 }, (_, index) => productRef(index)),
  ]) {
    expect(() => request({ ...refRequest, productRefs })).toThrow();
  }
});

it('requires exactly one answer per requested ref in input order and represents oversize without a reason', () => {
  const decoded = request(refRequest);
  const result = { _tag: 'REFS', basis, rows: [first, second] };
  expect(() => response(result)).not.toThrow();
  expect(catalogSearchSourceResponseMatchesRequest(decoded, response(result))).toBe(true);
  expect(catalogSearchSourceResponseMatchesRequest(decoded, response({ ...result, rows: [second, first] }))).toBe(
    false,
  );
  expect(catalogSearchSourceResponseMatchesRequest(decoded, response({ ...result, rows: [first] }))).toBe(false);
  expect(() => response({ ...result, rows: [first, first] })).toThrow();
  expect(() => response({ ...result, rows: [{ ...first, reason: 'internal detail' }, second] })).toThrow();
});

it('covers oversize Products in a page without treating absent identities as enumerated', () => {
  const page = {
    _tag: 'PAGE',
    basis,
    interval: { _tag: 'ROOT', throughProductId: id(1) },
    position: { _tag: 'MORE', cursor: { afterProductId: id(1), basis } },
    rows: [first],
  };
  expect(() => response(page)).not.toThrow();
  expect(() => response({ ...page, rows: [{ _tag: 'NOT_FOUND', productRef: first.productRef }] })).toThrow();
  expect(() =>
    response({ ...page, position: { ...page.position, cursor: { afterProductId: id(2), basis } } }),
  ).toThrow();
});

const effectiveAt = '2026-12-04T12:00:00.000Z';
const later = '2026-12-04T12:01:00.000Z';
const classificationRevision = { assignments: 4, hierarchy: 9 };
const observation = (index: number, revision = classificationRevision, instant = effectiveAt) => ({
  completeness: {
    observedAt: effectiveAt,
    ownerRevision: `assignments:${revision.assignments};hierarchy:${revision.hierarchy}`,
    scope: {
      kind: 'EXACT_PREDICATE',
      predicateRef: `product-classification:${tenantId}:${id(index)}:effective-at:${instant}`,
    },
  },
  effectiveAt: instant,
  facts: { ancestors: [], directCategories: [], revision },
  observedAt: effectiveAt,
  productRef: productRef(index),
});

it('separates classification observation and verification and binds proofs to exact Products', () => {
  const item = observation(1);
  expect(() => classificationRequest({ _tag: 'OBSERVE', effectiveAt, productRefs: [productRef(1)] })).not.toThrow();
  expect(() => classificationRequest({ _tag: 'VERIFY', observations: [item] })).not.toThrow();
  expect(() => classificationResponse({ _tag: 'OBSERVED', observations: [item] })).not.toThrow();
  expect(() =>
    classificationResponse({ _tag: 'OBSERVED', observations: [{ ...item, productRef: productRef(2) }] }),
  ).toThrow();
  expect(() => classificationResponse({ _tag: 'OBSERVED', observations: [{ ...item, title: 'Private' }] })).toThrow();
});

const decodeObservation = Schema.decodeUnknownSync(
  DiscoveryClassificationObservationSchema,
  CATALOG_SEARCH_PARSE_OPTIONS,
);
const decodeCandidate = Schema.decodeUnknownSync(CatalogSearchCandidateSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const observed = (observations: readonly unknown[]) => ({ _tag: 'OBSERVED', observations });
const verify = (observations: readonly unknown[]) => ({ _tag: 'VERIFY', observations });

it('requires a common tenant-wide classification revision in both observation batches', () => {
  const firstObservation = observation(1);
  const batch = [firstObservation, observation(2)];
  expect(() => classificationRequest(verify(batch))).not.toThrow();
  expect(() => classificationResponse(observed(batch))).not.toThrow();
  for (const revision of [
    { assignments: 5, hierarchy: 9 },
    { assignments: 4, hierarchy: 10 },
  ]) {
    const changed = observation(2, revision);
    expect(() => decodeObservation(changed)).not.toThrow();
    expect(() => classificationRequest(verify([firstObservation, changed]))).toThrow();
    expect(() => classificationResponse(observed([firstObservation, changed]))).toThrow();
  }
});

const category = (index: number) => ({ ...productRef(index), resourceType: 'commerce.catalog.product-category' });

it('accepts a direct category as an ancestor but rejects cycles of two or three categories', () => {
  const [a, b, c] = [category(10), category(11), category(12)];
  const edge = (from: typeof a, to: typeof a) => ({ ancestorRef: to, viaDirectCategories: [from] });
  const item = observation(1);
  const withEdges = (directCategories: readonly (typeof a)[], ancestors: readonly ReturnType<typeof edge>[]) => ({
    ...item,
    facts: { ...item.facts, ancestors, directCategories },
  });
  expect(() => decodeObservation(withEdges([a, b], [edge(b, a)]))).not.toThrow();
  expect(() => decodeObservation(withEdges([a, b], [edge(b, a), edge(a, b)]))).toThrow();
  expect(() => decodeObservation(withEdges([a, b, c], [edge(b, a), edge(a, c), edge(c, b)]))).toThrow();
});

const inactive = (index: number) => ({ _tag: 'INACTIVE', productRef: productRef(index) });
const cover = (productRefs: readonly ReturnType<typeof productRef>[], terminal: boolean, afterProductId?: string) => {
  const last = productRefs.at(-1);
  const through = last === undefined ? {} : { throughProductId: last.resourceId };
  return {
    _tag: 'COVER',
    basis,
    interval:
      afterProductId === undefined ? { _tag: 'ROOT', ...through } : { _tag: 'AFTER', afterProductId, ...through },
    productRefs,
    terminal,
  };
};
const impacted = (productRefs: readonly unknown[]) => ({ _tag: 'IMPACTED', productRefs });
const targetBasis = { ...basis, sourceEpoch: '60' };
const productRefRange = (length: number) => Array.from({ length }, (_, index) => productRef(index + 1));

it('matches every classification request and response tag and binds OBSERVED to order and instant', () => {
  const items = [observation(1), observation(2)];
  const observe = classificationRequest({
    _tag: 'OBSERVE',
    effectiveAt,
    productRefs: items.map((item) => item.productRef),
  });
  const verification = classificationRequest(verify(items));
  const coverRequest = classificationRequest(cover([productRef(1), productRef(2)], false));
  const impactedRequest = classificationRequest({ _tag: 'IMPACTED', basis: targetBasis, previousBasis: basis });
  for (const [result, forObserve, forVerify, forCover, forImpacted] of [
    [observed(items), true, false, false, false],
    [observed([inactive(1), items[1]]), true, false, false, false],
    [{ _tag: 'CURRENT' }, false, true, false, false],
    [{ _tag: 'STALE' }, false, true, true, true],
    [{ _tag: 'COVERED' }, false, false, true, false],
    [{ _tag: 'NOT_COVERED' }, false, false, true, false],
    [impacted([productRef(3)]), false, false, false, true],
    [impacted([]), false, false, false, true],
    [{ _tag: 'REBUILD' }, false, false, false, true],
    [{ _tag: 'UNAVAILABLE' }, true, true, true, true],
  ] as const) {
    const decoded = classificationResponse(result);
    expect(discoveryClassificationsMatchRequest(observe, decoded)).toBe(forObserve);
    expect(discoveryClassificationsMatchRequest(verification, decoded)).toBe(forVerify);
    expect(discoveryClassificationsMatchRequest(coverRequest, decoded)).toBe(forCover);
    expect(discoveryClassificationsMatchRequest(impactedRequest, decoded)).toBe(forImpacted);
  }
  const moved = items.map((item, index) => observation(index + 1, item.facts.revision, later));
  for (const batch of [items.toReversed(), items.slice(0, 1), moved, [inactive(2), items[0]], [inactive(1)]]) {
    expect(discoveryClassificationsMatchRequest(observe, classificationResponse(observed(batch)))).toBe(false);
  }
  expect(
    discoveryClassificationsMatchRequest(
      impactedRequest,
      classificationResponse(impacted([productRef(3, foreignTenant)])),
    ),
  ).toBe(false);
  expect(() => classificationRequest(verify([observation(1), observation(2, undefined, later)]))).toThrow();
});

it('answers every OBSERVED ref with an observation or a field-less INACTIVE', () => {
  const answers = [inactive(1), observation(2), inactive(3)];
  const observe = classificationRequest({
    _tag: 'OBSERVE',
    effectiveAt,
    productRefs: answers.map((a) => a.productRef),
  });
  expect(discoveryClassificationsMatchRequest(observe, classificationResponse(observed(answers)))).toBe(true);
  expect(
    discoveryClassificationsMatchRequest(
      observe,
      classificationResponse(observed([inactive(1), inactive(2), inactive(3)])),
    ),
  ).toBe(true);
  for (const batch of [
    [inactive(1), inactive(1)],
    [inactive(1), { ...inactive(2), productRef: productRef(2, foreignTenant) }],
    [{ ...inactive(1), reason: 'ARCHIVED' }],
    [{ ...inactive(1), lifecycle: 'ARCHIVED' }],
    [inactive(1), observation(2), observation(3, { assignments: 5, hierarchy: 9 })],
    [],
  ]) {
    expect(() => classificationResponse(observed(batch))).toThrow();
  }
  expect(() => classificationRequest(verify([inactive(1)]))).toThrow();
});

it('accepts only an ascending basis page that ends its interval and is terminal when empty', () => {
  const page = [productRef(2), productRef(3)];
  for (const valid of [
    cover(page, false),
    cover(page, true),
    cover(page, false, id(1)),
    cover([], true),
    cover([], true, id(9)),
    cover(productRefRange(30), false),
  ]) {
    expect(() => classificationRequest(valid)).not.toThrow();
  }
  for (const invalid of [
    cover([], false),
    cover([], false, id(9)),
    cover(page, false, id(2)),
    cover(page, false, id(5)),
    cover(page.toReversed(), false),
    cover([productRef(2), productRef(2)], false),
    cover([productRef(2), productRef(3, foreignTenant)], false),
    cover(productRefRange(31), false),
    { ...cover(page, false), interval: { _tag: 'ROOT', throughProductId: id(2) } },
    { ...cover(page, false), interval: { _tag: 'ROOT', throughProductId: id(4) } },
    { ...cover(page, false), interval: { _tag: 'ROOT' } },
    { ...cover([], true), interval: { _tag: 'ROOT', throughProductId: id(1) } },
    { ...cover(page, false), basis: { ...basis, publicProfile: '3' } },
  ]) {
    expect(() => classificationRequest(invalid)).toThrow();
  }
});

it('carries an IMPACTED answer of at most 1000 unique ascending Products in one Tenant', () => {
  expect(() => classificationRequest({ _tag: 'IMPACTED', basis: targetBasis, previousBasis: basis })).not.toThrow();
  expect(() =>
    classificationRequest({ _tag: 'IMPACTED', basis: targetBasis, previousBasis: basis, productRefs: [] }),
  ).toThrow();
  expect(() => classificationResponse(impacted(productRefRange(1000)))).not.toThrow();
  for (const invalid of [
    productRefRange(1001),
    [productRef(2), productRef(1)],
    [productRef(1), productRef(1)],
    [productRef(1), productRef(2, foreignTenant)],
  ]) {
    expect(() => classificationResponse(impacted(invalid))).toThrow();
  }
  for (const verdict of ['COVERED', 'NOT_COVERED', 'REBUILD', 'STALE']) {
    expect(() => classificationResponse({ _tag: verdict, reason: 'detail' })).toThrow();
  }
});

const empty = (seed: string) => ({ digest: seed.repeat(64), state: 'ESTABLISHED_EMPTY' });
const candidate = (index: number, classification = empty('8'), locale = basis.locale) => ({
  _tag: 'CANDIDATE',
  brand: { kind: 'UNKNOWN' },
  categories: { ancestors: [], direct: [] },
  docDigest: 'a'.repeat(64),
  lifecycle: 'ACTIVE',
  locale,
  productRef: productRef(index),
  productValues: [],
  title: { locale, revision: 5, text: 'Kladivo', uses: ['DISPLAY', 'MATCH'] },
  validUntil: { kind: 'UNBOUNDED' },
  variants: [],
  vector: {
    attributes: empty('1'),
    brand: empty('2'),
    classification,
    codes: empty('3'),
    localized: { revision: 5, state: 'PRESENT' },
    measurementUnits: empty('4'),
    members: empty('5'),
    packages: empty('6'),
    product: 8,
    publicFields: empty('7'),
  },
});
const rootPage = (rows: readonly { readonly productRef: { readonly resourceId: string } }[], onBasis = basis) => ({
  _tag: 'PAGE',
  basis: onBasis,
  interval: { _tag: 'ROOT', throughProductId: rows.at(-1)?.productRef.resourceId },
  position: { _tag: 'SUFFIX_EXHAUSTED' },
  rows,
});
const refs = (rows: readonly unknown[], onBasis = basis) => ({ _tag: 'REFS', basis: onBasis, rows });

it('lets each candidate carry the digest of its own classification, with no tenant-wide revision', () => {
  for (const receipt of [rootPage, refs]) {
    expect(() => response(receipt([first, candidate(2), candidate(3)]))).not.toThrow();
    const changed = candidate(3, empty('9'));
    expect(() => decodeCandidate(changed)).not.toThrow();
    expect(() => response(receipt([first, candidate(2), changed]))).not.toThrow();
    const counted = { ...candidate(3), vector: { ...candidate(3).vector, classification: classificationRevision } };
    expect(() => decodeCandidate(counted)).toThrow();
    expect(() => response(receipt([first, candidate(2), counted]))).toThrow();
  }
});

it('binds PAGE and REFS rows independently to the basis Tenant and candidate locale', () => {
  const foreignRow = { ...first, productRef: productRef(1, foreignTenant) };
  const foreignLocale = candidate(1, undefined, 'en-US');
  for (const receipt of [rootPage, refs]) {
    expect(() => response(receipt([foreignRow], { ...basis, tenantId: foreignTenant }))).not.toThrow();
    expect(() => response(receipt([foreignRow]))).toThrow();
    expect(() => response(receipt([foreignLocale], { ...basis, locale: foreignLocale.locale }))).not.toThrow();
    expect(() => response(receipt([foreignLocale]))).toThrow();
  }
});

it('requires ascending PAGE IDs and caps a terminal page at 30 rows', () => {
  const rows = Array.from({ length: 31 }, (_, index) => ({ ...first, productRef: productRef(index + 1) }));
  expect(() => response(rootPage(rows.slice(0, 2)))).not.toThrow();
  expect(() => response(rootPage(rows.slice(0, 2).toReversed()))).toThrow();
  expect(() => response(rootPage(rows.slice(0, 30)))).not.toThrow();
  expect(() => response(rootPage(rows))).toThrow();
});

const matches = (input: ReturnType<typeof request>, result: ReturnType<typeof response>) =>
  catalogSearchSourceResponseMatchesRequest(input, result);

it('matches only build successes for the requested mode, scope, limit and position', () => {
  const root = { _tag: 'ROOT', limit: 1, locale: basis.locale };
  const after = { _tag: 'AFTER', afterProductId: id(1), basis, limit: 1 };
  const impact = { _tag: 'IMPACT_SINCE', afterImpactSeq: '1', basis: { ...basis, sourceEpoch: '99' }, limit: 1 };
  const third = { ...first, productRef: productRef(3) };
  const fourth = { ...first, productRef: productRef(4) };
  const page = rootPage([first]);
  const afterPage = (rows = [third], start = after.afterProductId, onBasis = basis) => ({
    ...rootPage(rows, onBasis),
    interval: { _tag: 'AFTER', afterProductId: start, throughProductId: rows.at(-1)?.productRef.resourceId },
  });
  const advancedBasis = { ...basis, sourceEpoch: '100' };
  const receipt = (onBasis = advancedBasis, start = '1', seqs = ['3']) => ({
    _tag: 'IMPACTS',
    afterImpactSeq: start,
    basis: onBasis,
    impacts: seqs.map((impactSeq) => ({ _tag: 'SHARED_FAMILY', impactSeq, sourceEpoch: onBasis.sourceEpoch })),
    position: { _tag: 'WATERMARK_REACHED' },
    throughImpactSeq: seqs.at(-1) ?? start,
  });
  const cases = [
    [root, page],
    [after, afterPage()],
    [refRequest, refs([first, second])],
    [impact, receipt()],
  ] as const;
  const newIncarnation = '66666666-6666-4666-8666-666666666666';
  for (const [input, success] of cases) {
    for (const [, result] of cases) {
      expect(matches(request(input), response(result))).toBe(success === result);
    }
    expect(matches(request(input), response({ _tag: 'UNAVAILABLE' }))).toBe(true);
    expect(
      matches(request(input), response({ _tag: 'RESTART', currentBasis: { ...basis, incarnation: newIncarnation } })),
    ).toBe(true);
    expect(matches(request(input), response({ _tag: 'RESTART', currentBasis: { ...basis, locale: 'en-US' } }))).toBe(
      false,
    );
    expect(
      matches(request(input), response({ _tag: 'RESTART', currentBasis: { ...basis, tenantId: foreignTenant } })),
    ).toBe(input === root);
  }
  for (const [input, result] of [
    [root, rootPage([first], { ...basis, locale: 'en-US' })],
    [root, rootPage([first, third])],
    [after, afterPage([third], id(2))],
    [after, afterPage([third], id(1), { ...basis, inventoryEpoch: '13' })],
    [after, afterPage([third], id(1), { ...basis, nextBoundary: '2026-12-05T00:00:00.000001Z' })],
    [after, afterPage([third, fourth])],
    [refRequest, refs([first, second], { ...basis, locale: 'en-US' })],
    [impact, receipt({ ...basis, sourceEpoch: '98' })],
    [impact, receipt(undefined, '2')],
    [impact, receipt(undefined, '1', ['2', '3'])],
    [impact, receipt({ ...basis, sourceEpoch: '100', tenantId: foreignTenant })],
    [impact, receipt({ ...basis, locale: 'en-US', sourceEpoch: '100' })],
    [impact, receipt({ ...basis, incarnation: newIncarnation, sourceEpoch: '100' })],
  ]) {
    expect(matches(request(input), response(result))).toBe(false);
  }
});

it('matches IMPACTED success only for a compatible forward range', () => {
  const emptySuccess = classificationResponse(impacted([]));
  const target = { _tag: 'IMPACTED', basis };
  for (const previousBasis of [
    { ...basis, sourceEpoch: '60' },
    { ...basis, inventoryEpoch: '13' },
    { ...basis, incarnation: id(1) },
    { ...basis, tenantId: foreignTenant },
    { ...basis, locale: 'en-US' },
  ]) {
    const input = classificationRequest({ ...target, previousBasis });
    expect(discoveryClassificationsMatchRequest(input, emptySuccess)).toBe(false);
    for (const tag of ['REBUILD', 'STALE', 'UNAVAILABLE']) {
      expect(discoveryClassificationsMatchRequest(input, classificationResponse({ _tag: tag }))).toBe(true);
    }
  }
  const { nextBoundary: _omitted, ...previousBasis } = basis;
  expect(discoveryClassificationsMatchRequest(classificationRequest({ ...target, previousBasis }), emptySuccess)).toBe(
    true,
  );
});

it('matches IMPACTS only with a nondecreasing inventory epoch and impacts strictly after the requested source epoch', () => {
  const input = request({ _tag: 'IMPACT_SINCE', afterImpactSeq: '1', basis, limit: 1 });
  const watermark = {
    _tag: 'IMPACTS',
    afterImpactSeq: '1',
    basis: { ...basis, sourceEpoch: '49' },
    impacts: [],
    position: { _tag: 'WATERMARK_REACHED' },
    throughImpactSeq: '1',
  };
  const withImpact = (sourceEpoch: string) => ({
    ...watermark,
    impacts: [{ _tag: 'SHARED_FAMILY', impactSeq: '2', sourceEpoch }],
    throughImpactSeq: '2',
  });
  const inventoryRegression = response({ ...watermark, basis: { ...watermark.basis, inventoryEpoch: '11' } });
  const impactAtLowerBound = response(withImpact('48'));
  expect(matches(input, inventoryRegression)).toBe(false);
  expect(matches(input, impactAtLowerBound)).toBe(false);
  expect(matches(input, response(withImpact('49')))).toBe(true);
  expect(matches(input, response(watermark))).toBe(true);
});

it('matches the build fence only to OBSERVE_FENCE and rejects caller-selected evidence', () => {
  const fence = classificationRequest({ _tag: 'OBSERVE_FENCE' });
  const observedFence = classificationResponse({
    _tag: 'FENCE_OBSERVED',
    classificationBasis: 'assignments:0;hierarchy:2147483647',
  });
  expect(discoveryClassificationsMatchRequest(fence, observedFence)).toBe(true);
  expect(discoveryClassificationsMatchRequest(fence, classificationResponse({ _tag: 'UNAVAILABLE' }))).toBe(true);
  expect(discoveryClassificationsMatchRequest(fence, classificationResponse({ _tag: 'CURRENT' }))).toBe(false);
  expect(discoveryClassificationsMatchRequest(classificationRequest(cover([], true)), observedFence)).toBe(false);
  for (const extra of [{ tenantId }, { productRefs: [] }, { effectiveAt: basis.nextBoundary }, { revision: 0 }]) {
    expect(() => classificationRequest({ _tag: 'OBSERVE_FENCE', ...extra })).toThrow();
  }
  for (const stamp of [
    'assignments:01;hierarchy:0',
    'assignments:0;hierarchy:2147483648',
    'assignments:-1;hierarchy:0',
    'assignments:0;hierarchy:0\n',
    'assignments:0;hierarchy:+1',
  ]) {
    expect(() => classificationResponse({ _tag: 'FENCE_OBSERVED', classificationBasis: stamp })).toThrow();
  }
});

it.effect('rejects unknown keys at the build operation codecs without caller parse options', () =>
  Effect.gen(function* closedBuildFence() {
    const encode = Schema.encodeUnknownEffect(discoveryClassificationsOperation.request);
    const decode = Schema.decodeUnknownEffect(discoveryClassificationsOperation.response);
    const fenceRequest = { _tag: 'OBSERVE_FENCE' };
    const observedVerdict = { _tag: 'FENCE_OBSERVED', classificationBasis: 'assignments:0;hierarchy:2147483647' };
    const unavailable = { _tag: 'UNAVAILABLE' };
    const wireRequest = yield* encode(fenceRequest);
    expect({ wireRequest }).toEqual({ wireRequest: fenceRequest });
    const decodedObserved = yield* decode(observedVerdict);
    expect({ decodedObserved }).toEqual({ decodedObserved: observedVerdict });
    const decodedUnavailable = yield* decode(unavailable);
    expect({ decodedUnavailable }).toEqual({ decodedUnavailable: unavailable });
    yield* Effect.forEach(
      [{ tenantId }, { productRefs: [] }, { effectiveAt: basis.nextBoundary }, { revision: 0 }],
      (extra) =>
        Effect.gen(function* checkExtra() {
          expect(Exit.isFailure(yield* Effect.exit(encode({ ...fenceRequest, ...extra })))).toBe(true);
          expect(Exit.isFailure(yield* Effect.exit(decode({ ...observedVerdict, ...extra })))).toBe(true);
          expect(Exit.isFailure(yield* Effect.exit(decode({ ...unavailable, ...extra })))).toBe(true);
        }),
      { discard: true },
    );
  }),
);

const classificationBasis = 'assignments:0;hierarchy:0';
const revision = 42;

it.effect('rejects excess fence fields through the public Guest HTTP client', () =>
  Effect.gen(function* checkGuestFenceClient() {
    const payload = {
      channel: 'B2C',
      request: { expectedBasis: basis, operation: 'OBSERVE_FENCE' },
      storefrontAppId: 'storefront',
    } as const;
    const fenceAnswer = { classificationBasis, operation: 'OBSERVE_FENCE', searchBasis: 'CURRENT', status: 'OBSERVED' };
    let includeRevision = false;
    let requests = 0;
    const httpClient = HttpClient.make((outgoing) => {
      requests += 1;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          outgoing,
          Response.json(includeRevision ? { ...fenceAnswer, revision } : fenceAnswer),
        ),
      );
    });
    const { guestProductClassification } = yield* HttpApiClient.makeWith(GuestProductClassificationApi, {
      baseUrl: 'https://catalog.example',
      httpClient,
    });
    const invalidPayload = { ...payload, request: { ...payload.request, revision } };
    expect(Exit.isFailure(yield* Effect.exit(guestProductClassification.execute({ payload: invalidPayload })))).toBe(
      true,
    );
    expect(requests).toBe(0);
    expect(yield* guestProductClassification.execute({ payload })).toEqual(fenceAnswer);
    includeRevision = true;
    expect(Exit.isFailure(yield* Effect.exit(guestProductClassification.execute({ payload })))).toBe(true);
    expect(requests).toBe(2);
  }),
);

it.effect('rejects excess fence fields through the public build HTTP client', () =>
  Effect.gen(function* checkBuildFenceClient() {
    const payload = { _tag: 'OBSERVE_FENCE' } as const;
    const fenceAnswer = { _tag: 'FENCE_OBSERVED', classificationBasis };
    let includeRevision = false;
    let requests = 0;
    const httpClient = HttpClient.make((outgoing) => {
      requests += 1;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          outgoing,
          Response.json(includeRevision ? { ...fenceAnswer, revision } : fenceAnswer),
        ),
      );
    });
    const { discoveryClassifications } = yield* HttpApiClient.makeWith(DiscoveryClassificationsApi, {
      baseUrl: 'https://catalog.example',
      httpClient,
    });
    const invalidPayload = { ...payload, revision };
    expect(Exit.isFailure(yield* Effect.exit(discoveryClassifications.execute({ payload: invalidPayload })))).toBe(
      true,
    );
    expect(requests).toBe(0);
    const accepted = yield* discoveryClassifications.execute({ payload });
    expect(discoveryClassificationsMatchRequest(payload, accepted)).toBe(true);
    includeRevision = true;
    expect(Exit.isFailure(yield* Effect.exit(discoveryClassifications.execute({ payload })))).toBe(true);
    expect(requests).toBe(2);
  }),
);

const assertRaw = <A, E>(call: Effect.Effect<A, E>, valid: Readonly<Record<string, string>>) =>
  Effect.gen(function* checkRaw() {
    expect(
      yield* Effect.provideService(call, FetchHttpClient.Fetch, () => Promise.resolve(Response.json(valid))),
    ).toEqual(valid);
    const malformed = () => Promise.resolve(Response.json({ ...valid, revision }));
    expect(Exit.isFailure(yield* call.pipe(Effect.provideService(FetchHttpClient.Fetch, malformed), Effect.exit))).toBe(
      true,
    );
  });

it.effect('decodes raw verdicts through the authorized generated clients', () =>
  Effect.gen(function* authorizedVerdicts() {
    const baseUrl = 'https://catalog.example/catalog-api';
    const credentials = ['Bearer fixture', 'classification-client-test', { baseUrl }] as const;
    const build = { _tag: 'OBSERVE_FENCE' } as const;
    const guest = {
      channel: 'B2C',
      request: { expectedBasis: basis, operation: 'OBSERVE_FENCE' },
      storefrontAppId: 'storefront',
    } as const;
    const buildVerdict = { _tag: 'UNAVAILABLE' };
    const guestVerdict = { operation: 'OBSERVE_FENCE', status: 'UNAVAILABLE' };
    yield* assertRaw(executeGuestProductClassificationWithAuthorization(guest, ...credentials), guestVerdict);
    yield* assertRaw(executeDiscoveryClassificationsWithAuthorization(build, ...credentials), buildVerdict);
    const coverRequest = classificationRequest(cover([], true));
    yield* assertRaw(executeDiscoveryClassificationsWithAuthorization(coverRequest, ...credentials), {
      _tag: 'COVERED',
    });
  }),
);
