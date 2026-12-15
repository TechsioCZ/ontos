import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  discoveryQuestionCounts,
  isDiscoveryQuestionsProof,
} from '../integration/support/commerce-search-discovery-questions.mts';
import {
  gtin,
  invalid,
  observeQuestions,
  questionObservations,
  routes,
  sku,
} from './support/commerce-search-discovery-questions.spec.mts';
import { catalog, exactSku, title } from './support/commerce-search-discovery-retail.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';

const correlationHeader = 'x-correlation-id';
const revision = `${randomUUID()}:2:4:0`;
const reject = (route: string, query: string | undefined, change: (reply: Reply, correlation: string) => Reply) =>
  Effect.flip(
    observeQuestions(revision, (path, text, reply, correlation) =>
      path === route && text === query ? change(reply, correlation) : reply,
    ),
  );

describe('D24 Guest discovery questions', () => {
  it.effect('observes each literal on every route and binds the receipt to this catalog and revision', () =>
    Effect.gen(function* receipt() {
      const proof = yield* questionObservations(revision);
      expect(discoveryQuestionCounts).toStrictEqual({
        attributedGtin: 9,
        blank: 4,
        empty: 3,
        invalid: 3,
        normalizedSku: 12,
      });
      expect(isDiscoveryQuestionsProof(proof, catalog, revision)).toBe(true);
      expect(isDiscoveryQuestionsProof({ ...proof }, catalog, revision)).toBe(false);
      expect(isDiscoveryQuestionsProof(proof, { ...catalog }, revision)).toBe(false);
      expect(isDiscoveryQuestionsProof(proof, catalog, `${revision}:1`)).toBe(false);
    }),
  );
  it.effect('requires a current SKU target and never invents one for package GTIN', () =>
    Effect.gen(function* targets() {
      for (const item of [
        { ...title, matches: exactSku.matches },
        { ...exactSku, productId: catalog.hidden },
        { ...exactSku, exactTarget: { kind: 'variant', variantId: catalog.hiddenVariant } },
        { ...exactSku, matches: [{ code: 'SKU', historical: true, kind: 'code' }] },
      ]) {
        yield* reject(routes[0], sku, (reply) => ({ ...reply, body: { ...reply.body, items: [item] } }));
      }
      const fabricated = { ...exactSku, matches: [{ code: 'GTIN', historical: false, kind: 'code' }] };
      yield* reject('searches', gtin, (reply) => ({
        ...reply,
        body: { ...reply.body, products: { items: [fabricated], total: 1 } },
      }));
    }),
  );
  it.effect('requires exactly one category-attributed browse hit without a target and with its total', () =>
    Effect.gen(function* browse() {
      const hit = { ...title, matches: [{ filter: 'CATEGORY', kind: 'filter' }] };
      for (const items of [
        [],
        [title],
        [{ ...hit, matches: [{ filter: 'BRAND', kind: 'filter' }] }],
        [{ ...hit, matches: [...hit.matches, ...title.matches] }],
        [{ ...hit, exactTarget: exactSku.exactTarget }],
        [{ ...hit, productId: catalog.hidden }],
        [hit, hit],
      ]) {
        yield* reject(routes[0], undefined, (reply) => ({
          ...reply,
          body: { ...reply.body, items, total: items.length },
        }));
      }
      yield* reject(routes[0], undefined, (reply) => ({
        ...reply,
        body: { items: [hit], sort: 'RELEVANCE', state: 'results' },
      }));
    }),
  );
  it.effect('rejects false matches, wrong totals, missing groups and blank or disabled substitutes', () =>
    Effect.gen(function* malformed() {
      for (const query of [
        'NATIVEMUGCS001',
        'NATIVE-MUG-CS-1',
        'NATIVF-MUG-CS-001',
        '4006381333948',
        '4006381333932',
      ]) {
        yield* reject(routes[0], query, (reply) => ({
          ...reply,
          body: { ...reply.body, items: [exactSku], total: 1 },
        }));
      }
      yield* reject(routes[0], undefined, (reply) => ({ ...reply, body: { state: 'empty_query' } }));
      yield* reject(routes[0], 'zzqvnotfound', (reply) => ({ ...reply, body: { ...reply.body, total: 1 } }));
      yield* reject('searches', 'zzqvnotfound', (reply) => ({
        ...reply,
        body: { ...reply.body, categories: { state: 'disabled' } },
      }));
      yield* reject('search-suggestions', 'zzqvnotfound', (reply) => ({
        ...reply,
        body: { ...reply.body, groups: [] },
      }));
      for (const route of routes) {
        yield* reject(route, '   ', (reply) => ({ ...reply, body: { state: 'disabled' } }));
        yield* reject(route, invalid, (reply) => ({ ...reply, status: 200 }));
        yield* reject(route, invalid, (reply) => ({ ...reply, body: { ...reply.body, correlationId: randomUUID() } }));
        yield* reject(route, invalid, (reply) => ({ ...reply, body: { ...reply.body, detail: catalog.hidden } }));
      }
    }),
  );
  it.effect('requires fresh edge IDs, no-store and no hidden echoes', () =>
    Effect.gen(function* boundaries() {
      for (const [name, value] of [
        ['cache-control', 'public'],
        ['set-cookie', 'session=unexpected'],
        [correlationHeader, 'not-a-uuid'],
        ['x-debug', catalog.hidden],
        ['x-debug', catalog.hiddenVariant],
        ['x-debug', 'offline-category-bearer'],
      ] as const) {
        yield* reject(routes[0], sku, (reply) => {
          reply.headers.set(name, value);
          return reply;
        });
      }
      yield* reject(routes[0], sku, (reply, correlation) => {
        reply.headers.set(correlationHeader, correlation);
        return reply;
      });
      const repeated = randomUUID();
      yield* Effect.flip(
        observeQuestions(revision, (_route, _query, reply) => {
          reply.headers.set(correlationHeader, repeated);
          return reply;
        }),
      );
      yield* reject('search-suggestions', gtin, (reply) => ({
        ...reply,
        body: { ...reply.body, debug: catalog.hidden },
      }));
    }),
  );
});
