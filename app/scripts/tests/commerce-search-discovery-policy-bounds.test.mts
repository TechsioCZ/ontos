import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { HttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { observeDiscoveryPolicyBounds } from '../integration/support/commerce-search-discovery-policy-bounds.mts';
import { groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import { boundsReplies, policyBoundsClient } from './support/commerce-search-discovery-policy-bounds.spec.mts';

const input = { ...groupFixture, projectionRevision: `${randomUUID()}:2:4:0` };
const indirect = { matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'PREFIX' }] };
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
        expect(calls).toStrictEqual(['product-searches', 'product-searches', 'searches', 'search-suggestions']);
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
          const prefix = all.slice(0, index === 0 ? productLimit : 2);
          for (const items of [
            prefix.slice(1),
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
