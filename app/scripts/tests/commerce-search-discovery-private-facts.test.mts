import { randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import {
  isDiscoveryPrivateFactsProof,
  runDiscoveryPrivateFacts,
} from '../integration/support/commerce-search-discovery-private-facts.mts';
import { catalog, title } from './support/commerce-search-discovery-retail.spec.mts';

const input = {
  bearer: Redacted.make('offline-private-token'),
  catalog,
  d24BaseUrl: 'https://edge.invalid',
  draftRevisionId: randomUUID(),
  projectionRevision: randomUUID(),
};
const ready = { items: [], state: 'ready' };
const results = {
  categories: ready,
  content: ready,
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: { items: [], total: 0 },
  state: 'results',
};
const groups = ['PRODUCTS', 'CATEGORIES', 'CONTENT'].map((group) => ({ group, items: [] }));
const suggestions = { groups, state: 'suggestions' };
const journey = (change?: (headers: Headers, correlation: string, index: number) => Response | null) => {
  const correlations = new Set<string>();
  const client = HttpClient.make((request, url) => {
    const index = correlations.size;
    const correlation = request.headers['x-correlation-id'] ?? '';
    expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(correlation)).toBe(true);
    expect(correlations.has(correlation)).toBe(false);
    correlations.add(correlation);
    expect(request.method).toBe('POST');
    expect(url.href).toBe(`${input.d24BaseUrl}/storefront/v1/${index % 2 === 0 ? 'searches' : 'search-suggestions'}`);
    expect(request.headers['authorization']).toBe('Bearer offline-private-token');
    expect(request.headers['ontos-channel']).toBe('B2C');
    expect(request.headers['cookie']).toBeUndefined();
    expect(request.headers['ontos-customer-session']).toBeUndefined();
    const text = Match.value(request.body).pipe(
      Match.tag('Uint8Array', (encoded) => new TextDecoder().decode(encoded.body)),
      Match.orElse(() => ''),
    );
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(text)).toStrictEqual({
      locale: 'cs-CZ',
      query: ['Redakčníkartotéka', 'ARCHIVEX92741', 'zirkonelka'][Math.floor(index / 2)],
    });
    const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() });
    const reply =
      change?.(headers, correlation, index) ?? Response.json(index % 2 === 0 ? results : suggestions, { headers });
    return Effect.succeed(HttpClientResponse.fromWeb(request, reply));
  });
  return {
    correlations,
    run: runDiscoveryPrivateFacts(input).pipe(Effect.provideService(HttpClient.HttpClient, client)),
  };
};

describe('D24 Guest private facts', () => {
  it.effect('binds six healthy empty answers to this publication only', () =>
    Effect.gen(function* proofCheck() {
      const { correlations, run } = journey();
      const proof = yield* run;
      expect(correlations.size).toBe(6);
      expect(isDiscoveryPrivateFactsProof(proof, catalog, input.projectionRevision)).toBe(true);
      expect(isDiscoveryPrivateFactsProof({ ...proof }, catalog, input.projectionRevision)).toBe(false);
      expect(isDiscoveryPrivateFactsProof(proof, { ...catalog }, input.projectionRevision)).toBe(false);
      expect(isDiscoveryPrivateFactsProof(proof, catalog, randomUUID())).toBe(false);
    }),
  );
  it.effect('rejects refusals, hidden hits, metadata and incomplete or reordered groups', () =>
    Effect.gen(function* rejected() {
      for (const [at, body, status] of [
        [0, results, 403],
        [0, { state: 'disabled' }, 200],
        [0, { ...results, content: { state: 'unavailable' } }, 200],
        [0, { ...results, products: { items: [title] } }, 200],
        [0, { ...results, products: { items: [], total: 1 } }, 200],
        [0, { ...results, content: { ...ready, revisionId: input.draftRevisionId } }, 200],
        [1, { ...suggestions, groups: groups.slice(1) }, 200],
        [1, { ...suggestions, groups: groups.toReversed() }, 200],
        [
          5,
          {
            ...suggestions,
            groups: [...groups.slice(0, 2), { group: 'CONTENT', items: [{ name: 'Rozpracovaná zirkonelka' }] }],
          },
          200,
        ],
      ] as const) {
        const { run } = journey((headers, _correlation, index) =>
          index === at ? Response.json(body, { headers, status }) : null,
        );
        expect((yield* Effect.flip(run)).message).toBe('D24 Guest: private fact isolation not verified');
      }
    }),
  );
  it.effect('refuses echoed or reused correlation, cookies, caching and private headers without reporting values', () =>
    Effect.gen(function* leaks() {
      const repeated = randomUUID();
      for (const [key, value] of [
        ['x-correlation-id', repeated],
        ['x-correlation-id', 'echo'],
        ['cache-control', 'public'],
        ['set-cookie', 'session=private'],
        ['archivex92741', '1'],
        ['x-debug', catalog.hidden],
        ['x-debug', input.draftRevisionId],
        ['x-debug', 'ZIRKONELKA'],
        ['x-debug', 'offline-private-token'],
      ] as const) {
        const { run } = journey((headers, correlation) => {
          headers.set(key, value === 'echo' ? correlation : value);
          return null;
        });
        expect((yield* Effect.flip(run)).message).toBe('D24 Guest: private fact isolation not verified');
      }
    }),
  );
});
