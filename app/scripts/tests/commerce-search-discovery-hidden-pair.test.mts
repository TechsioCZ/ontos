import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import { HttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';
import { verifyDiscoveryHiddenPair } from '../integration/support/commerce-search-discovery-hidden-pair.mts';
import { groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import { hiddenPairClient, hiddenPairToken } from './support/commerce-search-discovery-hidden-wire.spec.mts';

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
const journey = (fault = '') => {
  let changed = false;
  const requests: unknown[] = [];
  const calls: string[] = [];
  const hidden = {
    productId: randomUUID(),
    title: 'Kameninová sada skrytá',
    variantId: randomUUID(),
  };
  const client = hiddenPairClient(axis, groupFixture, {
    calls,
    changed: () => changed,
    fault,
    hidden,
    requests,
  });
  const mutateHidden = Effect.sync(() => {
    expect(calls).toHaveLength(10);
    changed = true;
    return hidden;
  });
  return {
    calls,
    requests,
    run: verifyDiscoveryHiddenPair({
      ...groupFixture,
      axis,
      mutateHidden,
      projectionRevision: randomUUID(),
    }).pipe(Effect.provideService(HttpClient.HttpClient, client)),
  };
};
describe('D24 hidden change pair', () => {
  it.effect('resumes the original cursor after mutation despite fresh tokens', () =>
    Effect.gen(function* verify() {
      const { calls, requests, run } = journey();
      yield* run;
      expect(calls).toHaveLength(23);
      expect(requests).toHaveLength(11);
      expect(requests[6]).toStrictEqual({
        cursor: hiddenPairToken(1),
        facets: true,
        limit: 2,
        locale: 'cs-CZ',
        query: 'Kameninová sada',
        sort: 'TITLE_ASC',
      });
      for (const [index, token] of [
        [2, 1],
        [3, 3],
        [7, 7],
        [8, 5],
        [9, 9],
        [10, 3],
      ] as const) {
        expect(requests[index]).toStrictEqual({
          cursor: hiddenPairToken(token),
          facets: true,
          limit: 2,
          locale: 'cs-CZ',
          query: 'Kameninová sada',
          sort: 'TITLE_ASC',
        });
      }
    }),
  );
  it.effect.each([
    'rank',
    'limit-total',
    'top-five',
    'optional',
    'title-total',
    'category-total',
    'fresh-end',
    'old-end',
    'reused',
    'uppercase',
    'facet-order',
    'productId',
    'variantId',
    'title',
    'both-empty',
    'empty',
    'order',
    'total',
    'facets',
    'extra',
    'header',
    'refusal',
    'searches',
    'search-suggestions',
  ])('rejects %s without exposing wire values', (fault) =>
    Effect.gen(function* reject() {
      expect((yield* Effect.flip(journey(fault).run)).message).toBe('D24 hidden pair: invalid exchange');
    }),
  );
});
