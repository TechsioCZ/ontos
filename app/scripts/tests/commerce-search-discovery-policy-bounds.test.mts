import { randomUUID } from 'node:crypto';

import { Effect, Redacted } from 'effect';
import { HttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import {
  observeDiscoveryPolicyBounds,
  policyBoundsExchangeCount,
} from '../integration/support/commerce-search-discovery-policy-bounds.mts';
import { axis, red } from './support/commerce-search-discovery-compatibility.spec.mts';
import { rankingProductIds, groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import {
  boundsReplies,
  maximumProductIds,
  policyBoundsClient,
} from './support/commerce-search-discovery-policy-bounds.spec.mts';

const listingRoute = 'product-searches';
const input = {
  ...groupFixture,
  axis,
  maximumProductIds,
  projectionRevision: `${randomUUID()}:2:4:0`,
  rankingProductIds,
};
const indirect = { matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'PREFIX' }] };
it.effect('rejects missing or overlapping description owners before reading', () =>
  Effect.gen(function* owners() {
    for (const ids of [rankingProductIds.slice(1), [input.limitProductIds[0], ...rankingProductIds.slice(1)]]) {
      const calls: string[] = [];
      yield* observeDiscoveryPolicyBounds({ ...input, rankingProductIds: ids }, 'default').pipe(
        Effect.provideService(HttpClient.HttpClient, policyBoundsClient('default', undefined, calls)),
        Effect.flip,
      );
      expect(calls).toHaveLength(0);
    }
  }),
);
it.effect('restores title priority after equal weights on the same corpus', () =>
  Effect.gen(function* restore() {
    for (const mode of ['default', 'maximum', 'default'] as const) {
      yield* observeDiscoveryPolicyBounds(input, mode).pipe(
        Effect.provideService(HttpClient.HttpClient, policyBoundsClient(mode)),
      );
    }
  }),
);
for (const mode of ['default', 'maximum'] as const) {
  const replies = boundsReplies(mode);
  const { 2: full, 3: suggestions } = replies;
  const observe = (override?: { at: number; body: object }, calls?: string[]) =>
    observeDiscoveryPolicyBounds(input, mode).pipe(
      Effect.provideService(HttpClient.HttpClient, policyBoundsClient(mode, override, calls)),
    );
  describe(`D24 ${mode} policy bounds`, () => {
    it.effect('checks both title directions before Full Search and suggestions', () =>
      Effect.gen(function* sequence() {
        const calls: string[] = [];
        yield* observe(undefined, calls);
        expect(calls).toHaveLength(policyBoundsExchangeCount);
        expect(calls).toStrictEqual([
          listingRoute,
          listingRoute,
          'searches',
          'search-suggestions',
          listingRoute,
          listingRoute,
          'search-suggestions',
          listingRoute,
        ]);
      }),
    );
    it.effect('checks the conflicting SKU policy without preselecting a mismatched Variant', () =>
      Effect.gen(function* conflict() {
        const other = boundsReplies(mode === 'default' ? 'maximum' : 'default');
        yield* Effect.flip(observe({ at: 7, body: other[7] }));
        yield* Effect.flip(observe({ at: 7, body: { ...replies[7], items: [red], total: 1 } }));
      }),
    );
    it.effect('rejects a continuation in Vary on the issuing response before following it', () =>
      Effect.gen(function* leakedCursor() {
        const calls: string[] = [];
        const fresh = boundsReplies(mode);
        const { 4: body } = fresh;
        const override = { at: 4, body, vary: `Accept-Encoding, ${body.nextCursor}` };
        yield* observeDiscoveryPolicyBounds(input, mode).pipe(
          Effect.provideService(HttpClient.HttpClient, policyBoundsClient(mode, override, calls, fresh)),
          Effect.flip,
        );
        expect(calls).toHaveLength(5);
      }),
    );
    it.effect('rejects a cursor reused across phases before sending it again', () =>
      Effect.gen(function* replay() {
        const calls: string[] = [];
        yield* observeDiscoveryPolicyBounds(input, mode).pipe(
          Effect.provideService(HttpClient.HttpClient, policyBoundsClient(mode, undefined, [], replies)),
        );
        yield* Effect.flip(observe({ at: 4, body: replies[4] }, calls));
        expect(calls).toHaveLength(5);
      }),
    );
    it.effect('rejects stale weights, wrong direct fields and swapped equal-title owners', () =>
      Effect.gen(function* weights() {
        const other = boundsReplies(mode === 'default' ? 'maximum' : 'default');
        const { 4: listing, 6: suggestion } = replies;
        const duplicate = mode === 'default' ? 23 : 9;
        const wrongField = mode === 'default' ? 'PRODUCT_DESCRIPTION' : 'PRODUCT_TITLE';
        for (const items of [
          other[4].items,
          listing.items.map((hit, index) =>
            index === 0 ? { ...hit, matches: [{ field: wrongField, kind: 'text', mechanism: 'DIRECT' }] } : hit,
          ),
          listing.items.map((hit, index) => (index === duplicate ? { ...hit, productId: rankingProductIds[1] } : hit)),
        ]) {
          yield* Effect.flip(
            observe({ at: 4, body: { ...listing, items, nextCursor: boundsReplies(mode)[4].nextCursor } }),
          );
        }
        const items = [...other[4].items].slice(0, mode === 'default' ? 5 : 24);
        yield* Effect.flip(
          observe({
            at: 6,
            body: { ...suggestion, groups: [{ group: 'PRODUCTS', items }, ...suggestion.groups.slice(1)] },
          }),
        );
      }),
    );
    it.effect('proves all 25 eligible and admits only the ordered first five or 24 owners', () =>
      Effect.gen(function* boundary() {
        const { 4: listing, 5: last, 6: answer } = replies;
        const all = [...listing.items, ...last.items];
        const count = mode === 'maximum' ? 24 : 5;
        for (const patch of [
          { total: 24 },
          { items: all },
          { items: listing.items.slice(1) },
          { items: listing.items.toReversed() },
          { items: all.slice(1) },
          ...[
            undefined,
            null,
            '',
            'plaintext',
            listing.nextCursor + Redacted.value(input.bearer),
            `v1.test.abcdefghijklmnop.${'x'.repeat(1024)}`,
          ].map((nextCursor) => ({ nextCursor })),
        ]) {
          yield* Effect.flip(observe({ at: 4, body: { ...listing, ...patch } }));
        }
        for (const patch of [
          { items: [] },
          { items: all.slice(-2) },
          { items: all.slice(0, 1) },
          { total: 1 },
          { sort: 'TITLE_ASC' },
          { nextCursor: listing.nextCursor },
        ]) {
          yield* Effect.flip(observe({ at: 5, body: { ...last, ...patch } }));
        }
        for (const items of [
          all.slice(0, count - 1),
          all.slice(0, count + 1),
          [...all.slice(0, count - 1), all[count]],
          all.slice(0, count).toReversed(),
          all
            .slice(0, count)
            .map((hit, index) => (index === count - 1 ? { ...hit, productId: all[count]?.productId } : hit)),
        ]) {
          const groups = [{ group: 'PRODUCTS', items }, ...answer.groups.slice(1)];
          yield* Effect.flip(observe({ at: 6, body: { ...answer, groups } }));
        }
      }),
    );
    it.effect('requires exact sorted owners, direct titles, sort echoes and totals in both directions', () =>
      Effect.gen(function* listings() {
        for (const at of [0, 1] as const) {
          const page = replies[at];
          for (const patch of [
            { sort: 'RELEVANCE' },
            { total: null },
            { total: '6' },
            { total: 7 },
            { items: page.items.slice(1) },
            { items: page.items.toReversed() },
            ...[{ productId: randomUUID() }, { name: 'Kameninová sada' }, indirect].map((change) => ({
              items: page.items.map((hit, index) => (index === 5 ? { ...hit, ...change } : hit)),
            })),
          ]) {
            yield* Effect.flip(observe({ at, body: { ...page, ...patch } }));
          }
        }
      }),
    );
    it.effect('checks the entire Full Search including owners beyond suggestion cutoffs', () =>
      Effect.gen(function* membership() {
        yield* Effect.flip(
          observe({
            at: 2,
            body: { ...full, products: { ...full.products, items: full.products.items.toReversed() } },
          }),
        );
        for (const total of [undefined, '6', 5]) {
          yield* Effect.flip(observe({ at: 2, body: { ...full, products: { ...full.products, total } } }));
        }
        for (const [key, change] of [
          ['products', { productId: randomUUID() }],
          ['products', indirect],
          ['categories', { categoryId: randomUUID() }],
          ['content', { contentId: randomUUID() }],
        ] as const) {
          const group = full[key];
          const leading = group.items.slice(0, -1);
          for (const items of [leading, [...leading, { ...group.items.at(-1), ...change }]]) {
            yield* Effect.flip(observe({ at: 2, body: { ...full, [key]: { ...group, items } } }));
          }
        }
      }),
    );
    it.effect('rejects the other policy, short, overlong, shifted or reversed suggestion prefixes', () =>
      Effect.gen(function* prefixes() {
        const other = boundsReplies(mode === 'default' ? 'maximum' : 'default');
        yield* Effect.flip(observe({ at: 3, body: other[3] }));
        const productLimit = mode === 'default' ? 5 : 6;
        for (const [index, all] of [full.products.items, full.categories.items, full.content.items].entries()) {
          const ownerLimit = mode === 'default' ? 2 : 3;
          const prefix = all.slice(0, index === 0 ? productLimit : ownerLimit);
          for (const items of [
            prefix.slice(0, -1),
            [...prefix.slice(0, -1), prefix[0]],
            [...prefix, all.at(-1)],
            all.slice(1, prefix.length + 1),
            prefix.toReversed(),
          ]) {
            const groups = suggestions.groups.map((group, i) => (i === index ? { ...group, items } : group));
            yield* Effect.flip(observe({ at: 3, body: { ...suggestions, groups } }));
          }
        }
      }),
    );
  });
}
