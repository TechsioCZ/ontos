import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  discoveryQuestionCounts,
  isDiscoveryDualMatchProof,
  isDiscoveryQuestionsProof,
  isDiscoveryRelevanceProof,
  isDiscoverySubtreeProof,
} from '../integration/support/commerce-search-discovery-questions.mts';
import { axis } from './support/commerce-search-discovery-compatibility.spec.mts';
import { groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import {
  browseCategory,
  browseChild,
  browseFacets,
  competitor,
  dualHit,
  dualText,
  dualVariantId,
  formerSku,
  gtin,
  gtinVariantId,
  invalid,
  observeQuestions,
  productReply,
  questionObservations,
  rankings,
  routes,
  sku,
  syntheticQuery,
} from './support/commerce-search-discovery-questions.spec.mts';
import { catalog, exactSku, title } from './support/commerce-search-discovery-retail.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';
import { discoveryOfferedSorts } from '../integration/support/commerce-search-discovery-expected.mts';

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
        dualMatch: 6,
        empty: 3,
        historicalSku: 3,
        invalid: 3,
        normalizedSku: 12,
        relevance: 6,
        subtree: 3,
      });
      expect(isDiscoveryQuestionsProof(proof, catalog, revision)).toBe(true);
      expect(isDiscoveryQuestionsProof({ ...proof }, catalog, revision)).toBe(false);
      expect(isDiscoveryQuestionsProof(proof, { ...catalog }, revision)).toBe(false);
      expect(isDiscoveryQuestionsProof(proof, catalog, `${revision}:1`)).toBe(false);
    }),
  );
  it.effect('binds both exact variants and all three ranked products to this receipt', () =>
    Effect.gen(function* relevanceBinding() {
      const proof = yield* questionObservations(revision);
      const { limitProductIds } = groupFixture;
      const { redVariantId } = axis;
      const ids = [limitProductIds, redVariantId, gtinVariantId] as const;
      expect(isDiscoveryRelevanceProof(proof, catalog, revision, ...ids)).toBe(true);
      expect(isDiscoveryRelevanceProof({ ...proof }, catalog, revision, ...ids)).toBe(false);
      expect(isDiscoveryRelevanceProof(proof, { ...catalog }, revision, ...ids)).toBe(false);
      expect(isDiscoveryRelevanceProof(proof, catalog, `${revision}:1`, ...ids)).toBe(false);
      for (const index of [3, 4, 5]) {
        expect(
          isDiscoveryRelevanceProof(
            proof,
            catalog,
            revision,
            limitProductIds.with(index, randomUUID()),
            redVariantId,
            gtinVariantId,
          ),
        ).toBe(false);
      }
      expect(isDiscoveryRelevanceProof(proof, catalog, revision, limitProductIds, randomUUID(), gtinVariantId)).toBe(
        false,
      );
      expect(isDiscoveryRelevanceProof(proof, catalog, revision, limitProductIds, redVariantId, randomUUID())).toBe(
        false,
      );
    }),
  );
  it.effect('requires a current exact variant ahead of a description-only competitor on every route', () =>
    Effect.gen(function* relevance() {
      for (const { query, winner } of rankings) {
        for (const route of routes) {
          for (const items of [
            [competitor, winner],
            [winner],
            [winner, { ...competitor, exactTarget: winner.exactTarget }],
            [winner, { ...competitor, matches: title.matches }],
            [{ ...winner, matches: competitor.matches }, competitor],
            [{ ...winner, exactTarget: exactSku.exactTarget }, competitor],
          ]) {
            yield* reject(route, query, (reply) => ({ ...reply, body: productReply(route, items, 2) }));
          }
          if (route !== routes[2]) {
            for (const total of [undefined, 1]) {
              yield* reject(route, query, (reply) => ({
                ...reply,
                body: productReply(route, [winner, competitor], total),
              }));
            }
          }
        }
      }
    }),
  );
  it.effect('binds dual evidence to the observed product and variant in this catalog revision', () =>
    Effect.gen(function* dualBinding() {
      const proof = yield* questionObservations(revision);
      const { productId } = dualText;
      expect(isDiscoveryDualMatchProof(proof, catalog, revision, productId, dualVariantId)).toBe(true);
      expect(isDiscoveryDualMatchProof({ ...proof }, catalog, revision, productId, dualVariantId)).toBe(false);
      expect(isDiscoveryDualMatchProof(proof, { ...catalog }, revision, productId, dualVariantId)).toBe(false);
      expect(isDiscoveryDualMatchProof(proof, catalog, `${revision}:1`, productId, dualVariantId)).toBe(false);
      expect(isDiscoveryDualMatchProof(proof, catalog, revision, catalog.permitted, dualVariantId)).toBe(false);
      expect(isDiscoveryDualMatchProof(proof, catalog, revision, productId, catalog.permittedVariant)).toBe(false);
    }),
  );
  it.effect('requires one ordered title and current SKU hit but only title evidence without the accent', () =>
    Effect.gen(function* dualEvidence() {
      for (const item of [
        dualText,
        { ...dualHit, matches: exactSku.matches },
        { ...dualHit, matches: [...exactSku.matches, ...title.matches] },
        { ...dualHit, matches: [...title.matches, { code: 'SKU', historical: true, kind: 'code' }] },
        { ...dualText, matches: dualHit.matches },
        { ...dualHit, exactTarget: exactSku.exactTarget },
        { ...dualHit, productId: catalog.permitted },
      ]) {
        yield* reject(routes[0], 'MODRÁ', (reply) => ({ ...reply, body: { ...reply.body, items: [item] } }));
      }
      for (const [query, hit] of [
        ['MODRÁ', dualHit],
        ['MODRA', dualText],
      ] as const) {
        yield* reject(routes[0], query, (reply) => ({ ...reply, body: { ...reply.body, total: 2 } }));
        yield* reject('searches', query, (reply) => ({
          ...reply,
          body: { ...reply.body, products: { items: [hit] } },
        }));
        yield* reject(routes[2], query, (reply) => ({
          ...reply,
          body: {
            ...reply.body,
            groups: [
              { group: 'PRODUCTS', items: [hit, hit] },
              { group: 'CATEGORIES', items: [] },
              { group: 'CONTENT', items: [] },
            ],
          },
        }));
      }
      for (const item of [
        dualHit,
        { ...dualText, exactTarget: dualHit.exactTarget },
        { ...dualText, matches: dualHit.matches },
      ]) {
        yield* reject(routes[0], 'MODRA', (reply) => ({ ...reply, body: { ...reply.body, items: [item] } }));
      }
    }),
  );
  it.effect('binds distinct parent and child controls to the original receipt, catalog and revision', () =>
    Effect.gen(function* binding() {
      const proof = yield* questionObservations(revision);
      const { limitProductIds } = groupFixture;
      expect(isDiscoverySubtreeProof(proof, catalog, revision, browseCategory, browseChild, limitProductIds)).toBe(
        true,
      );
      expect(
        isDiscoverySubtreeProof({ ...proof }, catalog, revision, browseCategory, browseChild, limitProductIds),
      ).toBe(false);
      expect(
        isDiscoverySubtreeProof(proof, { ...catalog }, revision, browseCategory, browseChild, limitProductIds),
      ).toBe(false);
      expect(
        isDiscoverySubtreeProof(proof, catalog, `${revision}:1`, browseCategory, browseChild, limitProductIds),
      ).toBe(false);
      expect(isDiscoverySubtreeProof(proof, catalog, revision, browseChild, browseCategory, limitProductIds)).toBe(
        false,
      );
      expect(isDiscoverySubtreeProof(proof, catalog, revision, browseCategory, randomUUID(), limitProductIds)).toBe(
        false,
      );
      expect(isDiscoverySubtreeProof(proof, catalog, revision, randomUUID(), browseChild, limitProductIds)).toBe(false);
      expect(
        isDiscoverySubtreeProof(proof, catalog, revision, browseCategory, browseChild, limitProductIds.toReversed()),
      ).toBe(false);
      yield* Effect.flip(observeQuestions(revision, (_route, _query, reply) => reply, browseCategory));
    }),
  );
  it.effect('rejects counting the hidden Product in either selected or prospective category', () =>
    Effect.gen(function* categoryCounts() {
      for (const selected of [browseCategory, browseChild]) {
        for (const facets of [browseFacets(browseChild, 2), browseFacets(browseChild, 1, 2)]) {
          const error = yield* Effect.flip(
            observeQuestions(revision, (_route, query, reply, _correlation, category) =>
              category === selected && query === undefined ? { ...reply, body: { ...reply.body, facets } } : reply,
            ),
          );
          expect(error.message).toContain('product-searches: body mismatch');
        }
      }
    }),
  );
  it.effect('requires the child hit and an exactly empty filtered synthetic search', () =>
    Effect.gen(function* subtree() {
      const hit = { ...title, matches: [] };
      const results = { sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' };
      for (const body of [
        { ...results, items: [hit] },
        { ...results, items: [], total: 0 },
        { ...results, items: [title], total: 1 },
      ]) {
        yield* Effect.flip(
          observeQuestions(revision, (_route, _query, reply, _correlation, category) =>
            category === browseChild ? { ...reply, body: { ...body, facets: browseFacets(browseChild) } } : reply,
          ),
        );
      }
      for (const body of [
        { ...results, items: [] },
        { ...results, items: [title], total: 1 },
        { ...results, items: [], total: 1 },
        { ...results, items: [], sort: 'PRICE_ASC', total: 0 },
      ]) {
        yield* reject(routes[0], syntheticQuery, (reply) => ({ ...reply, body }));
      }
    }),
  );
  it.effect('requires the original historical owner around every read and forbids successor hints', () =>
    Effect.gen(function* history() {
      for (const stage of ['before', 'after'] as const) {
        yield* Effect.flip(observeQuestions(revision, (_route, _query, reply) => reply, browseChild, stage));
      }
      for (const item of [
        exactSku,
        { ...exactSku, matches: [{ code: 'SKU', historical: true, kind: 'code' }] },
        { ...title, matches: [{ code: 'SKU', historical: true, kind: 'code', originalTarget: exactSku.exactTarget }] },
        { ...title, matches: [{ code: 'SKU', historical: true, kind: 'code' }], productId: catalog.hidden },
      ]) {
        yield* reject(routes[0], formerSku, (reply) => ({ ...reply, body: { ...reply.body, items: [item] } }));
      }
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
  it.effect('requires exactly one browse hit with its total and no invented evidence or target', () =>
    Effect.gen(function* browse() {
      const hit = { ...title, matches: [] };
      for (const items of [
        [],
        [title],
        [{ ...hit, matches: [{ filter: 'BRAND', kind: 'filter' }] }],
        [{ ...hit, matches: [{ filter: 'CATEGORY', kind: 'filter' }] }],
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
        body: {
          facets: browseFacets(browseChild),
          items: [hit],
          sort: 'RELEVANCE',
          sorts: discoveryOfferedSorts,
          state: 'results',
        },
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
      yield* reject(routes[2], 'zzqvnotfound', (reply) => ({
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
  it.effect('identifies the failing request and stage without disclosing raw values', () =>
    Effect.gen(function* diagnostics() {
      const issue = yield* reject(routes[0], sku, (reply) => ({
        ...reply,
        body: { code: catalog.hidden },
        status: 503,
      }));
      expect(issue.message).toBe('D24 Guest normalizedSku #1 product-searches: expected HTTP 200, received HTTP 503');
      const mismatch = yield* reject(routes[0], syntheticQuery, (reply) => ({
        ...reply,
        body: { detail: catalog.hidden },
      }));
      expect(mismatch.message).toBe('D24 Guest subtree #36 product-searches: body mismatch');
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
      yield* reject(routes[2], gtin, (reply) => ({
        ...reply,
        body: { ...reply.body, debug: catalog.hidden },
      }));
    }),
  );
});
