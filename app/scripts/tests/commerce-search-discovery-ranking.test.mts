import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  discoveryRankingRevision,
  discoveryRankingRestoredConfiguration,
  isDiscoveryRankingProof,
} from '../integration/support/commerce-search-discovery-ranking.mts';
import { exerciseRefusal } from './support/commerce-search-discovery-configuration.spec.mts';
import { rankingProductIds, groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import { relevance, runRanking } from './support/commerce-search-discovery-ranking.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';

import { runTenants, secondRelevance, tenants } from './support/commerce-search-discovery-tenants.spec.mts';

const token = 'offline-category-bearer';
const { catalog, limitProductIds } = groupFixture;
const projectionRevision = `${randomUUID()}:2:4:0`;
const fixture = Effect.gen(function* fixture() {
  const { configurationProof, groupsProof, productsOnlyProof, rankingConfiguration, refusedPolicyProof } =
    yield* exerciseRefusal(undefined, projectionRevision).run;
  const input = {
    catalog,
    configurationProof,
    englishProjectionRevision: `${randomUUID()}:2:4:0`,
    groupsProof,
    limitProductIds,
    productsOnlyProof,
    projectionRevision,
    rankingConfiguration,
    rankingProductIds,
    refusedPolicyProof,
    tenants: { ...tenants, first: { ...tenants.first, tenantId: rankingConfiguration.tenantId } },
  };
  return { ...input, tenantsProof: yield* runTenants(input) };
});
const reject = (input: Parameters<typeof runRanking>[0], at: number, change: (reply: Reply) => Reply) =>
  Effect.gen(function* refusal() {
    const calls: number[] = [];
    const failure = yield* Effect.flip(
      runRanking(input, (index, reply) => {
        calls.push(index);
        return index === at ? change(reply) : reply;
      }),
    );
    expect(calls).toHaveLength(at + 1);
    return failure;
  });

describe('D24 ranking discovery across storefront routes', () => {
  it.effect('binds evidence to the publication, product identities and the original receipts', () =>
    Effect.gen(function* binding() {
      const input = yield* fixture;
      const other = yield* fixture;
      const proof = yield* runRanking(input);
      expect(Reflect.ownKeys(proof)).toStrictEqual([]);
      expect(isDiscoveryRankingProof(proof, input)).toBe(true);
      expect(discoveryRankingRestoredConfiguration(proof, input)).not.toBeNull();
      expect(discoveryRankingRestoredConfiguration(proof, input)).not.toBe(input.configurationProof);
      expect(discoveryRankingRevision(proof, input)).toMatch(/^[a-f0-9]{64}$/u);
      expect(discoveryRankingRevision({ ...proof }, input)).toBeNull();
      expect(isDiscoveryRankingProof({ ...proof }, input)).toBe(false);
      for (const patch of [
        { catalog: { ...catalog } },
        { tenantsProof: other.tenantsProof },
        {
          tenants: {
            ...input.tenants,
            second: { ...tenants.second, productIds: tenants.second.productIds.toReversed() },
          },
        },
        { projectionRevision: `${randomUUID()}:2:4:0` },
        { rankingProductIds: rankingProductIds.toReversed() },
        { limitProductIds: limitProductIds.toReversed() },
        { groupsProof: other.groupsProof },
        { configurationProof: other.configurationProof },
        { productsOnlyProof: other.productsOnlyProof },
      ]) {
        expect(isDiscoveryRankingProof(proof, { ...input, ...patch })).toBe(false);
        expect(discoveryRankingRevision(proof, { ...input, ...patch })).toBeNull();
        expect(discoveryRankingRestoredConfiguration(proof, { ...input, ...patch })).toBeNull();
      }
      for (const patch of [
        { tenantsProof: other.tenantsProof },
        { groupsProof: { ...input.groupsProof } },
        { rankingConfiguration: other.rankingConfiguration },
        { rankingConfiguration: { ...input.rankingConfiguration, tenantId: randomUUID() } },
        { refusedPolicyProof: other.refusedPolicyProof },
        { refusedPolicyProof: { ...input.refusedPolicyProof } },
        { rankingProductIds: rankingProductIds.slice(1) },
        { rankingProductIds: [rankingProductIds[1], ...rankingProductIds.slice(1)] },
        { rankingProductIds: [limitProductIds[0], ...rankingProductIds.slice(1)] },
        { configurationProof: other.configurationProof },
        { productsOnlyProof: { ...input.productsOnlyProof } },
      ]) {
        expect(yield* Effect.isFailure(runRanking({ ...input, ...patch }))).toBe(true);
      }
    }),
  );
  it.effect('rejects unstable ties, changed identities, wrong reasons and section drift', () =>
    Effect.gen(function* orders() {
      const input = yield* fixture;
      const [exact, first, second, morphology, synonym, typo] = relevance;
      const swapped = [exact, second, first, morphology, synonym, typo];
      for (const [at, items] of [
        [0, swapped],
        [3, [...relevance]],
        [4, [second, first, exact, typo, morphology, synonym]],
        [5, swapped],
        [6, [...relevance]],
        [6, [synonym, morphology, typo, exact, second, first]],
        [7, [synonym, morphology, typo, exact, first, second]],
        [8, [second, first, exact, typo, morphology, synonym]],
        [9, [...relevance]],
        [10, secondRelevance.body.items.toReversed()],
        [11, [synonym, morphology, typo, exact, first, second]],
        [0, [exact, first, first, morphology, synonym, typo]],
        [5, [exact, first, { ...second, productId: randomUUID() }, morphology, synonym, typo]],
        [0, [{ ...exact, matches: first.matches }, first, second, morphology, synonym, typo]],
        [0, [exact, first, second, { ...morphology, matches: morphology.matches.toReversed() }, synonym, typo]],
        [0, [exact, first, second, morphology, { ...synonym, matches: typo.matches }, typo]],
        [
          0,
          [
            { ...exact, exactTarget: { kind: 'variant', variantId: randomUUID() } },
            first,
            second,
            morphology,
            synonym,
            typo,
          ],
        ],
      ] as const) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, items: [...items] } }));
      }
      for (const [at, sort] of [
        [6, 'RELEVANCE'],
        [7, 'TITLE_ASC'],
        [8, 'TITLE_ASC'],
        [9, 'TITLE_DESC'],
        [10, 'TITLE_ASC'],
        [11, 'TITLE_ASC'],
      ] as const) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, sort } }));
      }
      for (const sorts of [
        ['TITLE_ASC', 'RELEVANCE', 'TITLE_DESC'],
        ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC', 'PRICE_ASC'],
      ]) {
        yield* reject(input, 0, (reply) => ({ ...reply, body: { ...reply.body, sorts } }));
      }
      yield* reject(input, 0, (reply) => ({ ...reply, body: { ...reply.body, total: 5 } }));
      yield* reject(input, 1, (reply) => ({
        ...reply,
        body: { ...reply.body, products: { items: swapped, total: 6 } },
      }));
      yield* reject(input, 1, (reply) => ({
        ...reply,
        body: { ...reply.body, content: { items: [], state: 'ready' } },
      }));
      for (const items of [[first], [exact, first]]) {
        yield* reject(input, 2, (reply) => ({
          ...reply,
          body: { ...reply.body, groups: [{ group: 'PRODUCTS', items }] },
        }));
      }
    }),
  );
  it.effect('stops at unsafe responses and keeps private data out of errors', () =>
    Effect.gen(function* privacy() {
      const input = yield* fixture;
      for (const [name, value] of [
        ['cache-control', 'public'],
        ['set-cookie', 'session=unexpected'],
        ['x-debug', catalog.hiddenVariant],
        ['x-debug', token],
      ] as const) {
        yield* reject(input, 3, (reply) => {
          reply.headers.set(name, value);
          return reply;
        });
      }
      for (const at of [1, 5]) {
        yield* reject(input, at, (reply) => ({
          ...reply,
          body: { detail: catalog.hidden, token },
          status: 503,
        }));
      }
    }),
  );
});
