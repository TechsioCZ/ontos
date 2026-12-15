import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  isDiscoveryCursorProof,
  startDiscoveryCursor,
} from '../integration/support/commerce-search-discovery-cursor.mts';
import { exercise } from './support/commerce-search-discovery-configuration.spec.mts';
import { groupFixture, limitHits } from './support/commerce-search-discovery-groups.spec.mts';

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
];
const page = (index: number) => ({
  items: limitHits.products.slice(index === 1 ? 2 : 0, index === 1 ? 4 : 2),
  nextCursor: index === 0 ? cursor : `${cursor.slice(0, -1)}${index}`,
  sort: 'RELEVANCE',
  state: 'results',
  total: 6,
});
const journey = (
  change?: (index: number, headers: Headers, body: Readonly<Record<string, Schema.Json>>) => Schema.JsonObject,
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
      expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(raw)).toStrictEqual(requests[index]);
      const id = randomUUID();
      const refusal = index >= 2 && index <= 4;
      const headers = new Headers({
        'cache-control': 'no-store',
        'content-type': refusal ? 'application/problem+json' : 'application/json',
        'x-correlation-id': id,
      });
      const body = refusal ? yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, id) : page(index);
      return HttpClientResponse.fromWeb(
        request,
        Response.json(change?.(index, headers, body) ?? body, { headers, status: refusal ? 409 : 200 }),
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
    return { configurationProof, proof };
  });
};

describe('Guest discovery cursor', () => {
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
  it.effect.each([0, 1, 2, 3, 4, 5])('rejects excess fields without exposing the response at step %i', (step) =>
    Effect.gen(function* verify() {
      const error = yield* Effect.flip(
        journey((index, _, body) => (index === step ? { ...body, leaked: cursor } : body)),
      );
      expect(error.message).toBe('D24 Guest: invalid cursor exchange');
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
        expect(error.message).toBe('D24 Guest: invalid cursor exchange');
      }),
  );
});
