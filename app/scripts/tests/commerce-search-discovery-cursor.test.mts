import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  isDiscoveryCursorProof,
  isDiscoveryOrderProof,
  isDiscoveryOmissionProof,
  verifyDiscoveryOmissions,
  startDiscoveryOrder,
  isDiscoveryLocaleProof,
  verifyDiscoveryLocaleChange,
  isDiscoveryRevocationProof,
  startDiscoveryCursor,
  verifyDiscoveryRevocation,
} from '../integration/support/commerce-search-discovery-cursor.mts';
import { discoveryOfferedSorts } from '../integration/support/commerce-search-discovery-expected.mts';
import { exercise } from './support/commerce-search-discovery-configuration.spec.mts';
import { detailJourney } from './support/commerce-search-discovery-detail.spec.mts';
import { groupFixture, limitHits } from './support/commerce-search-discovery-groups.spec.mts';

import { exactSku } from './support/commerce-search-discovery-retail.spec.mts';

const englishRevision = randomUUID();
const englishItem = { ...exactSku, name: 'Highland mug - visible' };
const axis = {
  attributeId: randomUUID(),
  blueId: randomUUID(),
  blueVariantId: randomUUID(),
  capacityAttributeId: randomUUID(),
  foreignUnitId: randomUUID(),
  largeId: randomUUID(),
  productId: groupFixture.limitProductIds[5],
  redId: randomUUID(),
  redVariantId: randomUUID(),
  sizeAttributeId: randomUUID(),
  smallId: randomUUID(),
  unitId: randomUUID(),
};
const input = { ...groupFixture, axis, projectionRevision: randomUUID() };
const cursor = 'v1.fixture.0123456789abcdef.Abcd-ef_gh';
const question = { limit: 2, locale: 'cs-CZ', query: 'Kameninová sada' };
const continuation = { ...question, cursor };
const requests = [
  question,
  continuation,
  { ...question, cursor: cursor.replace('.A', '.B') },
  { ...continuation, query: 'Horní hrnek' },
  continuation,
  question,
  { locale: 'cs-CZ', query: 'Horní hrnek' },
  { locale: 'cs-CZ', query: 'NATIVE-MUG-CS-001' },
];
const page = (index: number) => ({
  items: limitHits.products.slice(index === 1 ? 2 : 0, index === 1 ? 4 : 2),
  nextCursor: index === 0 ? cursor : `${cursor.slice(0, -1)}${index}`,
  sort: 'RELEVANCE',
  sorts: discoveryOfferedSorts,
  state: 'results',
  total: 6,
});
const fresh = { ...question, cursor: `${cursor.slice(0, -1)}5` };
const localizedRequests = [
  ...requests.slice(0, 6),
  fresh,
  { ...fresh, locale: 'en-US' },
  { ...question, locale: 'en-US' },
  { locale: 'en-US', query: 'NATIVE-MUG-CS-001' },
];
const localeResponses: readonly (Schema.JsonObject | undefined)[] = [
  { ...page(6), items: page(1).items },
  undefined,
  { items: [], sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results', total: 0 },
  { items: [englishItem], sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results', total: 1 },
];
const orderedQuestion = { ...question, facets: true, sort: 'TITLE_ASC' };
const firstToken = 'v1.fixture.0123456789abcdef.orderOne';
const secondToken = 'v1.fixture.0123456789abcdef.orderTwo';
const orderedContinuation = { ...orderedQuestion, cursor: firstToken };
const orderedRequests = [
  ...requests.slice(0, 6),
  orderedQuestion,
  orderedContinuation,
  { ...orderedQuestion, cursor: secondToken },
  orderedContinuation,
  ...requests.slice(6),
  { ...orderedQuestion, cursor: secondToken },
  orderedQuestion,
  ...Array.from({ length: 3 }, () => ({ ...question, sort: 'TITLE_ASC' })),
];
const orderedHits = limitHits.products.toSorted((left, right) => left.name.localeCompare(right.name, 'cs-CZ'));
const orderedPage = (offset: number) => ({
  items: orderedHits.slice(offset, offset + 2),
  sort: 'TITLE_ASC',
  sorts: discoveryOfferedSorts,
  state: 'results',
});
const bucket = (valueId: string) => ({ count: 1, value: { kind: 'controlled', valueId } });
const red = bucket(axis.redId);
const blue = bucket(axis.blueId);
const small = bucket(axis.smallId);
const large = bucket(axis.largeId);
const group = (attributeId: string, values: readonly Schema.JsonObject[]) => ({
  key: { attributeId, kind: 'attribute' },
  kind: 'values',
  values,
});
const color = group(axis.attributeId, [red, blue]);
const size = group(axis.sizeAttributeId, [small, large]);
const measurement = (amount: string, unitId: string = axis.unitId) => ({
  count: 1,
  value: { amount, kind: 'measurement', unitId },
});
const low = measurement('250');
const high = measurement('350');
const capacity = group(axis.capacityAttributeId, [low, high]);
const range = { key: capacity.key, kind: 'range', max: '350', min: '250', unitId: axis.unitId };
const groups = (...items: readonly Schema.JsonObject[]) => ({ items, state: 'ready' });
const facets = (values: readonly Schema.JsonObject[], attributeId: string = axis.attributeId) =>
  groups(group(attributeId, values), size, capacity, range);
const ready = { facets: groups(color, size, capacity, range), total: 6 };
const orderedResponses = new Map<number, Schema.JsonObject>([
  [6, { ...orderedPage(0), ...ready, nextCursor: firstToken }],
  [
    7,
    {
      ...orderedPage(2),
      ...ready,
      facets: groups(
        range,
        group(axis.sizeAttributeId, [large, small]),
        group(axis.capacityAttributeId, [high, low]),
        color,
      ),
      nextCursor: secondToken,
    },
  ],
  [8, { ...orderedPage(4), ...ready, facets: facets([blue, red]) }],
  [14, orderedPage(0)],
  // An omitted Product never uses up a slot: the page is refilled from the following Products.
  [15, orderedPage(1)],
  [16, orderedPage(2)],
  [13, { ...orderedPage(0), facets: { state: 'unavailable' } }],
]);
const journey = (
  change?: (index: number, headers: Headers, body: Readonly<Record<string, Schema.Json>>) => Schema.JsonObject,
  unavailableAt?: number,
  localized: boolean | 'order' = false,
) => {
  const ordered = localized === 'order';
  const ordinaryRequests = localized === true ? localizedRequests : requests;
  const expectedRequests = ordered ? orderedRequests : ordinaryRequests;
  const ordinaryRefusals = localized === true ? [7] : [];
  const refusals = ordered ? [9, 12] : ordinaryRefusals;
  let calls = 0;
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const index = calls;
      calls += 1;
      expect(url.href).toBe('https://storefront.invalid/storefront/v1/product-searches');
      expect(request.method).toBe('POST');
      expect(request.headers['authorization']).toBe('Bearer offline-category-bearer');
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      const raw = Match.value(request.body).pipe(
        Match.tag('Uint8Array', (value) => new TextDecoder().decode(value.body)),
        Match.orElse(() => ''),
      );
      expect(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject))(raw)).toStrictEqual(
        expectedRequests[index],
      );
      const id = randomUUID();
      const refusal = (index >= 2 && index <= 4) || refusals.includes(index);
      const headers = new Headers({
        'cache-control': 'no-store',
        'content-type': refusal ? 'application/problem+json' : 'application/json',
        'x-correlation-id': id,
      });
      const success =
        (ordered ? orderedResponses.get(index) : undefined) ??
        (localized === true ? localeResponses[index - 6] : undefined) ??
        (index > 6 ? { items: [], sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' } : page(index));
      const body = refusal ? yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, id) : success;
      const status = refusal ? 409 : 200;
      return HttpClientResponse.fromWeb(
        request,
        Response.json(change?.(index, headers, body) ?? body, {
          headers,
          status: index === unavailableAt ? 503 : status,
        }),
      );
    }).pipe(
      Effect.mapError(
        (cause) => new HttpClientError.HttpClientError({ reason: new HttpClientError.EncodeError({ cause, request }) }),
      ),
    ),
  );
  const provide = Effect.provideService(HttpClient.HttpClient, client);
  return Effect.gen(function* run() {
    const { afterActivation } = yield* startDiscoveryCursor(input).pipe(provide);
    expect(calls).toBe(4);
    const { configurationProof } = yield* exercise().run;
    const proof = yield* afterActivation(configurationProof).pipe(provide);
    expect(calls).toBe(6);
    const revoke = (detail: Parameters<typeof verifyDiscoveryRevocation>[1]) =>
      verifyDiscoveryRevocation(proof, detail).pipe(provide);
    const locale = verifyDiscoveryLocaleChange(proof, englishRevision).pipe(provide);
    return { configurationProof, count: () => calls, locale, proof, provide, revoke };
  });
};

const omissionJourney = Effect.fnUntraced(function* omissionJourney(
  change?: Parameters<typeof journey>[0],
  unavailableAt?: number,
) {
  const { count, proof, provide, revoke } = yield* journey(change, unavailableAt, 'order');
  const finish = yield* startDiscoveryOrder(proof).pipe(provide);
  const order = yield* finish(yield* revoke(yield* detailJourney(input.projectionRevision).run)).pipe(provide);
  const events: string[] = [];
  const generations = [randomUUID(), randomUUID(), randomUUID()];
  const record = (label: string) =>
    Effect.sync(() => {
      events.push(`${label}:${count()}`);
    });
  const controls = {
    conflictFirst: record('first'),
    conflictSecond: record('second'),
    observe: (omitted: 0 | 1 | 2) => record(String(omitted)).pipe(Effect.as(generations[omitted] ?? '')),
  };
  return { controls, count, events, order, provide, run: verifyDiscoveryOmissions(order, controls).pipe(provide) };
});

describe('Guest discovery omissions', () => {
  it.effect('brackets each fresh read, binds the receipt and refuses replay', () =>
    Effect.gen(function* verify() {
      const { controls, count, events, order, provide, run } = yield* omissionJourney();
      yield* Effect.flip(verifyDiscoveryOmissions({ ...order }, controls).pipe(provide));
      expect(count()).toBe(14);
      const receipt = yield* run;
      expect(Reflect.ownKeys(receipt)).toStrictEqual([]);
      expect(isDiscoveryOmissionProof(receipt, order)).toBe(true);
      expect(isDiscoveryOmissionProof({ ...receipt }, order)).toBe(false);
      expect(isDiscoveryOmissionProof(receipt, (yield* omissionJourney()).order)).toBe(false);
      yield* Effect.flip(run);
      expect(count()).toBe(17);
      expect(events).toStrictEqual(['0:14', '0:15', 'first:15', '1:15', '1:16', 'second:16', '2:16', '2:17']);
    }),
  );
  it.effect.each([14, 15, 16])('rejects failed read %i', (step) =>
    Effect.gen(function* verify() {
      const { count, run } = yield* omissionJourney(undefined, step);
      yield* Effect.flip(run);
      expect(count()).toBe(step + 1);
    }),
  );
  it.effect.each([
    { patch: { items: orderedPage(0).items.toReversed() }, step: 14 },
    { patch: { facets: ready.facets }, step: 14 },
    { patch: { items: orderedPage(0).items }, step: 15 },
    { patch: { items: orderedHits.slice(1, 2) }, step: 15 },
    { patch: { nextCursor: firstToken }, step: 15 },
    { patch: { total: 0 }, step: 16 },
    { patch: { items: orderedHits.slice(2, 3) }, step: 16 },
    { patch: { extra: true }, step: 16 },
  ] as const)('rejects wrong omission body %#', ({ patch, step }) =>
    Effect.gen(function* verify() {
      const { run } = yield* omissionJourney((index, _, body) => (index === step ? { ...body, ...patch } : body));
      expect(yield* Effect.flip(run)).toBeInstanceOf(Error);
    }),
  );
  it.effect.each([
    { step: 15, value: orderedHits[0]?.name },
    { step: 15, value: orderedHits[0]?.productId },
    { step: 16, value: orderedHits[1]?.productId },
  ])('rejects omitted header data %#', ({ step, value }) =>
    Effect.gen(function* verify() {
      const { run } = yield* omissionJourney((index, headers, body) => {
        if (index === step) {
          headers.set('x-debug', value ?? '');
        }
        return body;
      });
      yield* Effect.flip(run);
    }),
  );
  it.effect.each(['decimal', 'uppercase', 'stale', 'reused', 'drift', 'first', 'second', 'observe'])(
    'rejects %s without leaking control data',
    (fault) =>
      Effect.gen(function* verify() {
        const { controls, count, order, provide } = yield* omissionJourney();
        const secret = Effect.fail(new Error('sensitive'));
        const first = randomUUID();
        const second = randomUUID();
        const third = randomUUID();
        const run = verifyDiscoveryOmissions(order, {
          conflictFirst: fault === 'first' ? secret : controls.conflictFirst,
          conflictSecond: fault === 'second' ? secret : controls.conflictSecond,
          observe: (omitted) => {
            if (fault === 'observe') {
              return secret;
            }
            if (fault === 'decimal') {
              return Effect.succeed('1');
            }
            if (fault === 'uppercase') {
              return Effect.succeed('AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA');
            }
            if (fault === 'drift' && count() === 16) {
              return Effect.succeed(third);
            }
            if (omitted === 0 || (fault === 'stale' && omitted === 1) || (fault === 'reused' && omitted === 2)) {
              return Effect.succeed(first);
            }
            return Effect.succeed(omitted === 1 ? second : third);
          },
        }).pipe(provide);
        expect(yield* Effect.flip(run)).toBeInstanceOf(Error);
        const stopped = count();
        yield* Effect.flip(run);
        expect(count()).toBe(stopped);
      }),
  );
});

describe('Guest discovery cursor', () => {
  it.effect.each([
    { capacityAttributeId: axis.attributeId },
    { unitId: axis.foreignUnitId },
    { foreignUnitId: axis.smallId },
    { capacityAttributeId: 'capacity' },
    { unitId: 'ml' },
    { foreignUnitId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
  ])('rejects invalid axis identities before sending requests %#', (patch) =>
    Effect.gen(function* verify() {
      const { count, provide } = yield* journey();
      yield* Effect.flip(startDiscoveryCursor({ ...input, axis: { ...axis, ...patch } }).pipe(provide));
      expect(count()).toBe(6);
    }),
  );
  it.effect.each([
    { step: 6, values: [low] },
    { step: 7, values: [low, high, high] },
    { step: 8, values: [low, low] },
    { step: 6, values: [low, measurement('351')] },
    { step: 7, values: [low, measurement('350', axis.foreignUnitId)] },
    { step: 8, values: [low, { ...high, count: 2 }] },
    { step: 6, values: [low, { ...high, value: { ...high.value, amount: 350 } }] },
  ])('rejects altered capacity terms %#', ({ step, values }) =>
    Effect.gen(function* verify() {
      const altered = groups(color, size, group(axis.capacityAttributeId, values), range);
      const { count, proof, provide } = yield* journey(
        (index, _, body) => (index === step ? { ...body, facets: altered } : body),
        undefined,
        'order',
      );
      expect(yield* Effect.flip(startDiscoveryOrder(proof).pipe(provide))).toBeInstanceOf(Error);
      expect(count()).toBe(step + 1);
    }),
  );
  it.effect('binds three title pages and the post-denial replay to the same activated cursor', () =>
    Effect.gen(function* verify() {
      const { count, proof, provide, revoke } = yield* journey(undefined, undefined, 'order');
      yield* Effect.flip(startDiscoveryOrder({ ...proof }).pipe(provide));
      expect(count()).toBe(6);
      const finish = yield* startDiscoveryOrder(proof).pipe(provide);
      expect(count()).toBe(9);
      const detail = yield* detailJourney(input.projectionRevision).run;
      const other = yield* journey(undefined, undefined, 'order');
      yield* startDiscoveryOrder(other.proof).pipe(other.provide);
      const unrelated = yield* other.revoke(detail);
      yield* Effect.flip(finish(unrelated).pipe(provide));
      expect(count()).toBe(9);
      const denial = yield* revoke(detail);
      yield* Effect.flip(finish({ ...denial }).pipe(provide));
      expect(count()).toBe(12);
      const receipt = yield* finish(denial).pipe(provide);
      expect(count()).toBe(14);
      expect(Reflect.ownKeys(receipt)).toStrictEqual([]);
      expect(isDiscoveryOrderProof(receipt, proof, denial)).toBe(true);
      expect(isDiscoveryOrderProof({ ...receipt }, proof, denial)).toBe(false);
      expect(isDiscoveryOrderProof(receipt, other.proof, denial)).toBe(false);
      expect(isDiscoveryOrderProof(receipt, proof, unrelated)).toBe(false);
      expect(isDiscoveryOrderProof(receipt, proof, { ...denial })).toBe(false);
    }),
  );
  it.effect.each([6, 7, 8, 12, 13])('requires the exact status for order step %i', (step) =>
    Effect.gen(function* verify() {
      const { count, proof, provide, revoke } = yield* journey(undefined, step, 'order');
      const run = Effect.gen(function* run() {
        const finish = yield* startDiscoveryOrder(proof);
        return yield* finish(yield* revoke(yield* detailJourney(input.projectionRevision).run));
      });
      expect(yield* Effect.flip(run.pipe(provide))).toBeInstanceOf(Error);
      expect(count()).toBe(step + 1);
    }),
  );
  it.effect.each([
    { patch: { facets: { items: [], state: 'ready' } }, step: 6 },
    { patch: { facets: groups(color, capacity, range) }, step: 6 },
    { patch: { facets: groups(size, size, capacity, range) }, step: 7 },
    { patch: { facets: groups(color, size, size, capacity, range) }, step: 8 },
    {
      patch: {
        facets: groups(
          group(axis.attributeId, [red, large]),
          group(axis.sizeAttributeId, [small, blue]),
          capacity,
          range,
        ),
      },
      step: 7,
    },
    { patch: { facets: groups(color, group(axis.sizeAttributeId, [small, small]), capacity, range) }, step: 8 },
    {
      patch: { facets: groups(color, group(axis.sizeAttributeId, [small, { ...large, count: 2 }]), capacity, range) },
      step: 6,
    },
    { patch: { facets: groups(color, size, range) }, step: 6 },
    { patch: { facets: groups(color, size, capacity) }, step: 7 },
    { patch: { facets: groups(color, size, capacity, range, range) }, step: 8 },
    { patch: { facets: groups(color, size, capacity, { ...range, unitId: axis.foreignUnitId }) }, step: 6 },
    { patch: { facets: groups(color, size, capacity, { ...range, min: '249' }) }, step: 7 },
    { patch: { facets: groups(color, size, capacity, { ...range, max: '351' }) }, step: 8 },
    { patch: { facets: facets([red]) }, step: 6 },
    { patch: { facets: facets([red, blue], randomUUID()) }, step: 6 },
    { patch: { facets: facets([red, bucket(axis.blueVariantId)]) }, step: 7 },
    { patch: { facets: facets([red, red]) }, step: 7 },
    { patch: { facets: facets([red, { ...blue, count: 2 }]) }, step: 8 },
    { patch: { facets: facets([red, blue, red]) }, step: 8 },
    { patch: { facets: ready.facets }, step: 12 },
    { patch: { nextCursor: 'plain' }, step: 6 },
    { patch: { total: 5 }, step: 6 },
    { patch: { sort: 'RELEVANCE' }, step: 6 },
    { patch: { items: orderedPage(0).items.toReversed() }, step: 6 },
    { patch: { nextCursor: firstToken }, step: 7 },
    { patch: { items: orderedPage(1).items }, step: 7 },
    { patch: { facets: { state: 'unavailable' } }, step: 7 },
    { patch: { nextCursor: 'unexpected' }, step: 8 },
    { patch: { items: orderedPage(4).items.map((item) => ({ ...item, name: 'wrong' })) }, step: 8 },
    { patch: { items: orderedPage(4).items.map((item) => ({ ...item, productId: randomUUID() })) }, step: 8 },
    { patch: { items: orderedPage(4).items.map((item) => ({ ...item, matches: [] })) }, step: 8 },
    { patch: { items: orderedPage(4).items.map((item) => ({ ...item, exactTarget: exactSku.exactTarget })) }, step: 8 },
    { patch: { code: 'CONFLICT' }, step: 12 },
    { patch: { total: 6 }, step: 13 },
    { patch: { nextCursor: 'unexpected' }, step: 13 },
    { patch: { facets: ready.facets }, step: 13 },
    { patch: { items: orderedPage(2).items }, step: 13 },
  ] as const)('rejects altered order step $step case %#', ({ patch, step }) =>
    Effect.gen(function* verify() {
      const { count, proof, provide, revoke } = yield* journey(
        (index, _, body) => (index === step ? { ...body, ...patch } : body),
        undefined,
        'order',
      );
      const run = Effect.gen(function* run() {
        const finish = yield* startDiscoveryOrder(proof);
        return yield* finish(yield* revoke(yield* detailJourney(input.projectionRevision).run));
      });
      expect(yield* Effect.flip(run.pipe(provide))).toBeInstanceOf(Error);
      expect(count()).toBe(step + 1);
    }),
  );
  it.effect('binds the language switch to the exact cursor and revision without consuming denial', () =>
    Effect.gen(function* verify() {
      const { count, locale, proof, revoke } = yield* journey(undefined, undefined, true);
      const other = yield* journey();
      const receipt = yield* locale;
      expect(count()).toBe(10);
      expect(Reflect.ownKeys(receipt)).toStrictEqual([]);
      expect(isDiscoveryLocaleProof(receipt, proof, englishRevision)).toBe(true);
      expect(isDiscoveryLocaleProof({ ...receipt }, proof, englishRevision)).toBe(false);
      expect(isDiscoveryLocaleProof(receipt, other.proof, englishRevision)).toBe(false);
      expect(isDiscoveryLocaleProof(receipt, proof, randomUUID())).toBe(false);
      yield* Effect.flip(revoke(yield* detailJourney(input.projectionRevision).run));
      expect(count()).toBe(10);
    }),
  );
  it.effect('rejects forged cursors and identical lane identities before sending requests', () =>
    Effect.gen(function* verify() {
      const { count, proof, provide } = yield* journey();
      yield* Effect.flip(verifyDiscoveryLocaleChange({ ...proof }, englishRevision).pipe(provide));
      yield* Effect.flip(verifyDiscoveryLocaleChange(proof, input.projectionRevision).pipe(provide));
      const sameLane = `${input.projectionRevision.split(':')[0]}:12:34:56`;
      yield* Effect.flip(verifyDiscoveryLocaleChange(proof, sameLane).pipe(provide));
      expect(count()).toBe(6);
    }),
  );
  it.effect.each([6, 7, 8, 9])('requires the exact status for locale step %i', (step) =>
    Effect.gen(function* verify() {
      const { count, locale } = yield* journey(undefined, step, true);
      expect(yield* Effect.flip(locale)).toBeInstanceOf(Error);
      expect(count()).toBe(step + 1);
    }),
  );
  it.effect.each([6, 7, 8, 9])('rejects excess fields in locale step %i', (step) =>
    Effect.gen(function* verify() {
      const { locale } = yield* journey(
        (index, _, body) => (index === step ? { ...body, extra: true } : body),
        undefined,
        true,
      );
      expect(yield* Effect.flip(locale)).toBeInstanceOf(Error);
    }),
  );
  it.effect.each(['overlap', 'conflict', 'total', 'fallback', 'target', 'match', 'product', 'title'])(
    'rejects locale fault %s',
    (fault) =>
      Effect.gen(function* verify() {
        const { locale } = yield* journey(
          (index, _, body) => {
            if (index === 6 && fault === 'overlap') {
              return { ...body, items: page(5).items };
            }
            if (index === 7 && fault === 'conflict') {
              return { ...body, code: 'CONFLICT' };
            }
            if (index === 8 && fault === 'total') {
              return { ...body, total: 1 };
            }
            if (index === 8 && fault === 'fallback') {
              return page(8);
            }
            if (index !== 9) {
              return body;
            }
            if (fault === 'target') {
              return {
                ...body,
                items: [{ ...englishItem, exactTarget: { kind: 'variant', variantId: randomUUID() } }],
              };
            }
            if (fault === 'match') {
              return { ...body, items: [{ ...englishItem, matches: [] }] };
            }
            if (fault === 'product') {
              return { ...body, items: [{ ...englishItem, productId: randomUUID() }] };
            }
            return fault === 'title' ? { ...body, items: [exactSku] } : body;
          },
          undefined,
          true,
        );
        expect(yield* Effect.flip(locale)).toBeInstanceOf(Error);
      }),
  );
  it.effect.each([
    englishRevision,
    input.projectionRevision,
    input.catalog.hidden,
    'Highland mug - hidden',
    exactSku.name,
  ])('rejects private English response headers for %s', (value) =>
    Effect.gen(function* verify() {
      const { locale } = yield* journey(
        (index, headers, body) => {
          if (index === 9) {
            headers.set('x-debug', value);
          }
          return body;
        },
        undefined,
        true,
      );
      expect(yield* Effect.flip(locale)).toBeInstanceOf(Error);
    }),
  );
  it.effect('binds two disjoint pages, three identical refusals and a fresh search to one activation', () =>
    Effect.gen(function* verify() {
      const { configurationProof, proof } = yield* journey();
      const { catalog, projectionRevision } = input;
      expect(Reflect.ownKeys(proof)).toStrictEqual([]);
      expect(isDiscoveryCursorProof(proof, catalog, projectionRevision, configurationProof)).toBe(true);
      expect(isDiscoveryCursorProof({ ...proof }, catalog, projectionRevision, configurationProof)).toBe(false);
      expect(isDiscoveryCursorProof(proof, { ...catalog }, projectionRevision, configurationProof)).toBe(false);
      expect(isDiscoveryCursorProof(proof, catalog, 'other', configurationProof)).toBe(false);
      expect(isDiscoveryCursorProof(proof, catalog, projectionRevision, { ...configurationProof })).toBe(false);
    }),
  );
  it.effect('replays the first ordered cursor and binds both empty searches to the exact detail journey', () =>
    Effect.gen(function* verify() {
      const { count, proof, provide, revoke } = yield* journey(undefined, undefined, 'order');
      yield* startDiscoveryOrder(proof).pipe(provide);
      const detail = yield* detailJourney(input.projectionRevision).run;
      const other = yield* detailJourney('other').run;
      yield* Effect.flip(revoke(other));
      yield* Effect.flip(revoke({ ...detail }));
      expect(count()).toBe(9);
      const receipt = yield* revoke(detail);
      expect(count()).toBe(12);
      expect(Reflect.ownKeys(receipt)).toStrictEqual([]);
      expect(isDiscoveryRevocationProof(receipt, proof, detail)).toBe(true);
      expect(isDiscoveryRevocationProof({ ...receipt }, proof, detail)).toBe(false);
      expect(isDiscoveryRevocationProof(receipt, { ...proof }, detail)).toBe(false);
      expect(isDiscoveryRevocationProof(receipt, proof, other)).toBe(false);
    }),
  );
  it.effect.each([9, 10, 11])('rejects 503 even with the expected body at step %i', (step) =>
    Effect.gen(function* verify() {
      const { proof, provide, revoke } = yield* journey(undefined, step, 'order');
      yield* startDiscoveryOrder(proof).pipe(provide);
      const error = yield* Effect.flip(revoke(yield* detailJourney(input.projectionRevision).run));
      expect(error).toBeInstanceOf(Error);
    }),
  );
  it.effect.each([9, 10, 11])('rejects generic conflicts and nonempty response metadata at step %i', (step) =>
    Effect.gen(function* verify() {
      const { proof, provide, revoke } = yield* journey(
        (index, _, body) => {
          if (index !== step) {
            return body;
          }
          if (step === 9) {
            return { ...body, code: 'CONFLICT' };
          }
          return step === 10 ? { ...body, total: 0 } : { ...body, nextCursor: cursor };
        },
        undefined,
        'order',
      );
      yield* startDiscoveryOrder(proof).pipe(provide);
      const error = yield* Effect.flip(revoke(yield* detailJourney(input.projectionRevision).run));
      expect(error).toBeInstanceOf(Error);
    }),
  );
  it.effect.each([0, 1, 2, 3, 4, 5])('rejects excess fields without exposing the response at step %i', (step) =>
    Effect.gen(function* verify() {
      const error = yield* Effect.flip(
        journey((index, _, body) => (index === step ? { ...body, leaked: cursor } : body)),
      );
      expect(error).toBeInstanceOf(Error);
    }),
  );
  it.effect.each(['overlap', 'total', 'target', 'wrong name', 'cookie', 'cache', 'echo', 'detail', 'correlation'])(
    'rejects %s',
    (fault) =>
      Effect.gen(function* verify() {
        const error = yield* Effect.flip(
          journey((index, headers, body) => {
            if (index === 1) {
              if (fault === 'overlap') {
                return { ...page(1), items: page(0).items };
              }
              if (fault === 'total') {
                return { ...body, total: 5 };
              }
              if (fault === 'target') {
                return {
                  ...body,
                  items: page(1).items.map((item) => ({
                    ...item,
                    exactTarget: { kind: 'variant', variantId: randomUUID() },
                  })),
                };
              }
              if (fault === 'wrong name') {
                return { ...body, items: page(1).items.map((item) => ({ ...item, name: 'other' })) };
              }
            }
            if (index === 4) {
              if (fault === 'cookie') {
                headers.set('set-cookie', 'session=private');
              }
              if (fault === 'cache') {
                headers.set('cache-control', 'public');
              }
              if (fault === 'echo') {
                headers.set('x-debug', cursor);
              }
              if (fault === 'detail') {
                return { ...body, detail: 'stale' };
              }
              if (fault === 'correlation') {
                return { ...body, correlationId: randomUUID() };
              }
            }
            return body;
          }),
        );
        expect(error).toBeInstanceOf(Error);
      }),
  );
});
