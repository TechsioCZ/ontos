import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  isDiscoveryCursorProof,
  isDiscoveryLocaleProof,
  verifyDiscoveryLocaleChange,
  isDiscoveryRevocationProof,
  startDiscoveryCursor,
  verifyDiscoveryRevocation,
} from '../integration/support/commerce-search-discovery-cursor.mts';
import { exercise } from './support/commerce-search-discovery-configuration.spec.mts';
import { detailJourney } from './support/commerce-search-discovery-detail.spec.mts';
import { groupFixture, limitHits } from './support/commerce-search-discovery-groups.spec.mts';

import { exactSku } from './support/commerce-search-discovery-retail.spec.mts';

const englishRevision = randomUUID();
const englishItem = { ...exactSku, name: 'Highland mug - visible' };
const invalid = 'D24 Guest: invalid cursor exchange';
const input = { ...groupFixture, projectionRevision: randomUUID() };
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
  { ...question, cursor: `${cursor.slice(0, -1)}5` },
  { locale: 'cs-CZ', query: 'Horní hrnek' },
  { locale: 'cs-CZ', query: 'NATIVE-MUG-CS-001' },
];
const page = (index: number) => ({
  items: limitHits.products.slice(index === 1 ? 2 : 0, index === 1 ? 4 : 2),
  nextCursor: index === 0 ? cursor : `${cursor.slice(0, -1)}${index}`,
  sort: 'RELEVANCE',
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
  ...requests.slice(6),
];
const localeResponses: readonly (Schema.JsonObject | undefined)[] = [
  { ...page(6), items: page(1).items },
  undefined,
  { items: [], sort: 'RELEVANCE', state: 'results', total: 0 },
  { items: [englishItem], sort: 'RELEVANCE', state: 'results', total: 1 },
];
const journey = (
  change?: (index: number, headers: Headers, body: Readonly<Record<string, Schema.Json>>) => Schema.JsonObject,
  unavailableAt?: number,
  localized = false,
) => {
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
      expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(raw)).toStrictEqual(
        (localized ? localizedRequests : requests)[index],
      );
      const id = randomUUID();
      const refusal = (index >= 2 && index <= 4) || (localized ? index === 7 || index === 10 : index === 6);
      const headers = new Headers({
        'cache-control': 'no-store',
        'content-type': refusal ? 'application/problem+json' : 'application/json',
        'x-correlation-id': id,
      });
      const success =
        (localized ? localeResponses[index - 6] : undefined) ??
        (index > 6 ? { items: [], sort: 'RELEVANCE', state: 'results' } : page(index));
      const body = refusal ? yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, id) : success;
      const status = refusal ? 409 : 200;
      return HttpClientResponse.fromWeb(
        request,
        Response.json(change?.(index, headers, body) ?? body, {
          headers,
          status: index === unavailableAt ? 503 : status,
        }),
      );
    }),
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

describe('Guest discovery cursor', () => {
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
      yield* revoke(yield* detailJourney(input.projectionRevision).run);
      expect(count()).toBe(13);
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
      expect((yield* Effect.flip(locale)).message).toBe(invalid);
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
      expect((yield* Effect.flip(locale)).message).toBe(invalid);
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
        expect((yield* Effect.flip(locale)).message).toBe(invalid);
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
      expect((yield* Effect.flip(locale)).message).toBe(invalid);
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
  it.effect('replays the activated cursor and binds both empty searches to the exact detail journey', () =>
    Effect.gen(function* verify() {
      const { count, proof, revoke } = yield* journey();
      const detail = yield* detailJourney(input.projectionRevision).run;
      const other = yield* detailJourney('other').run;
      yield* Effect.flip(revoke(other));
      yield* Effect.flip(revoke({ ...detail }));
      expect(count()).toBe(6);
      const receipt = yield* revoke(detail);
      expect(count()).toBe(9);
      expect(Reflect.ownKeys(receipt)).toStrictEqual([]);
      expect(isDiscoveryRevocationProof(receipt, proof, detail)).toBe(true);
      expect(isDiscoveryRevocationProof({ ...receipt }, proof, detail)).toBe(false);
      expect(isDiscoveryRevocationProof(receipt, { ...proof }, detail)).toBe(false);
      expect(isDiscoveryRevocationProof(receipt, proof, other)).toBe(false);
    }),
  );
  it.effect.each([6, 7, 8])('rejects 503 even with the expected body at step %i', (step) =>
    Effect.gen(function* verify() {
      const { revoke } = yield* journey(undefined, step);
      const error = yield* Effect.flip(revoke(yield* detailJourney(input.projectionRevision).run));
      expect(error.message).toBe(invalid);
    }),
  );
  it.effect.each([6, 7, 8])('rejects generic conflicts and nonempty response metadata at step %i', (step) =>
    Effect.gen(function* verify() {
      const { revoke } = yield* journey((index, _, body) => {
        if (index !== step) {
          return body;
        }
        if (step === 6) {
          return { ...body, code: 'CONFLICT' };
        }
        return step === 7 ? { ...body, total: 0 } : { ...body, nextCursor: cursor };
      });
      const error = yield* Effect.flip(revoke(yield* detailJourney(input.projectionRevision).run));
      expect(error.message).toBe(invalid);
    }),
  );
  it.effect.each([0, 1, 2, 3, 4, 5])('rejects excess fields without exposing the response at step %i', (step) =>
    Effect.gen(function* verify() {
      const error = yield* Effect.flip(
        journey((index, _, body) => (index === step ? { ...body, leaked: cursor } : body)),
      );
      expect(error.message).toBe(invalid);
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
        expect(error.message).toBe(invalid);
      }),
  );
});
