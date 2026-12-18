import { isDeepStrictEqual } from 'node:util';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import type { JsonBody } from './http.mts';
import { runListingProof } from './listing.mts';
import type { FilterEvidence, ListingRead } from './listing.mts';

const query = '  private-question  ';
const input = { pageSize: 2, query };
const fullCursor = 'opaque-full';
const listingCursor = 'opaque-listing';
const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const categoryId = uuid(10);
const brandId = uuid(11);
const category: FilterEvidence = { id: categoryId, kind: 'category', productIds: [uuid(3), uuid(1)] };
const brand: FilterEvidence = { id: brandId, kind: 'brand', productIds: [uuid(5)] };
// Every hit carries the address its storefront confirmed; none is confirmed here.
const link = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const products = (numbers: readonly number[], total: number, nextCursor?: string) => {
  const items = numbers.map((n) => ({ link, matches: [], name: 'private-title', productId: uuid(n) }));
  return nextCursor === undefined ? { items, total } : { items, nextCursor, total };
};
const full = (page: ReturnType<typeof products>) => ({
  categories: { state: 'disabled' },
  content: { state: 'disabled' },
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: page,
  state: 'results',
});
const facets = (count = 2) => ({
  items: [
    { key: { kind: 'category' }, kind: 'values', values: [{ count, value: { categoryId, kind: 'category' } }] },
    { key: { kind: 'brand' }, kind: 'values', values: [{ count: 1, value: { brandId, kind: 'brand' } }] },
  ],
  state: 'ready',
});
const listing = (page: ReturnType<typeof products>) => ({ ...page, sort: 'RELEVANCE', state: 'results' });
const first = { ...listing(products([1, 2], 3, listingCursor)), facets: facets() };
const last = { ...listing(products([3], 3)), facets: facets() };
const answer = (body: JsonBody, status = 200) => ({ body: JSON.stringify(body), status });
const restart = 'SEARCH_RESTART_REQUIRED';
type Replies = Partial<
  Record<'full1' | 'full2' | 'list1' | 'list2' | 'refusal' | 'filtered', ReturnType<typeof answer>>
>;

const offline = Effect.fnUntraced(function* offline(changes: Replies = {}) {
  const problem = yield* makeStorefrontProblem({ code: restart }, 'offline');
  const replies = [
    changes.full1 ?? answer(full(products([1, 2], 3, fullCursor))),
    changes.list1 ?? answer(first),
    changes.full2 ?? answer(full(products([3], 3))),
    changes.list2 ?? answer(last),
    changes.refusal ?? answer(problem, 409),
    changes.filtered ?? answer(listing(products([1, 3], 2))),
  ];
  const calls: Parameters<ListingRead>[] = [];
  const read: ListingRead = (...args) =>
    Effect.sync(() => {
      calls.push(args);
      return replies[calls.length - 1] ?? answer({}, 500);
    });
  return { calls, read };
});

it.effect('reuses each actual cursor, probes the wrong operation and checks independent category membership', () =>
  Effect.gen(function* verifyCategory() {
    const { calls, read } = yield* offline();
    const result = yield* runListingProof({ ...input, filter: category, read });
    const base = { limit: 2, locale: 'cs', query };
    const askFacets = { ...base, facets: true };
    expect(
      isDeepStrictEqual(calls, [
        ['full', base],
        ['listing', askFacets],
        ['full', { ...base, cursor: fullCursor }],
        ['listing', { ...askFacets, cursor: listingCursor }],
        ['listing', { ...askFacets, cursor: fullCursor }],
        ['listing', { ...base, filters: { categoryIds: [categoryId] }, limit: 24 }],
      ]),
    ).toBe(true);
    expect(result).toEqual({
      facetBuckets: 2,
      facets: 'ready',
      filter: 'category',
      filteredProducts: 2,
      mismatchedContinuation: restart,
      orderedHits: 3,
      pageSize: 2,
      pagesPerRoute: 2,
      total: 3,
    });
  }),
);

it.effect('uses the brand selector and stops after two pages even when more exist', () =>
  Effect.gen(function* verifyBrand() {
    const { calls, read } = yield* offline({
      filtered: answer(listing(products([5], 1))),
      full1: answer(full(products([1, 2], 5, fullCursor))),
      full2: answer(full(products([3, 4], 5, 'more-full'))),
      list1: answer({ ...first, total: 5 }),
      list2: answer({ ...last, ...products([3, 4], 5, 'more-listing') }),
    });
    const result = yield* runListingProof({ ...input, filter: brand, locale: 'cs-CZ', read });
    expect(result.filter).toBe('brand');
    expect(result.orderedHits).toBe(4);
    expect(calls).toHaveLength(6);
    expect(calls.at(-1)?.[1]['filters']).toEqual({ brandIds: [brandId] });
    expect(calls.every(([, body]) => body['locale'] === 'cs-CZ')).toBe(true);
  }),
);

it.effect('never derives independent evidence from the returned buckets or hits', () =>
  Effect.gen(function* unmeasured() {
    for (const options of [{}, { filter: { ...category, productIds: [] } }]) {
      const { calls, read } = yield* offline();
      const result = yield* runListingProof({ ...input, ...options, read });
      expect(result.filter).toBe('unmeasured');
      expect(result.filteredProducts).toBeNull();
      expect(calls).toHaveLength(5);
    }
  }),
);

it.effect('rejects impossible counts even without independent filter evidence', () =>
  Effect.gen(function* impossibleCount() {
    for (const count of [0, 4]) {
      const { read } = yield* offline({
        list1: answer({ ...first, facets: facets(count) }),
        list2: answer({ ...last, facets: facets(count) }),
      });
      yield* Effect.flip(runListingProof({ ...input, read }));
    }
  }),
);

const invalid = {
  'bare conflict code': { refusal: answer({ code: restart }, 409) },
  'changing facet count': { list2: answer({ ...last, facets: facets(1) }) },
  'duplicate filtered product': { filtered: answer(listing(products([1, 1], 2))) },
  'incomplete filtered page': { filtered: answer(listing(products([1, 3], 2, 'extra'))) },
  'missing continuation': { list1: answer({ ...listing(products([1, 2], 3)), facets: facets() }) },
  'missing exact total': { list2: answer({ facets: facets(), items: last.items, sort: last.sort, state: last.state }) },
  'repeated product on both routes': {
    full2: answer(full(products([1], 3))),
    list2: answer({ ...last, ...products([1], 3) }),
  },
  'same-size substituted membership': { filtered: answer(listing(products([1, 2], 2))) },
  'same hits in different order': { list1: answer({ ...first, items: first.items.toReversed() }) },
  'shared continuation': { list1: answer({ ...first, nextCursor: fullCursor }) },
  'stable but incorrect count': {
    list1: answer({ ...first, facets: facets(1) }),
    list2: answer({ ...last, facets: facets(1) }),
  },
  'successful mismatch': { refusal: answer(last) },
  'total drift on both routes': {
    full2: answer(full(products([3, 4], 4))),
    list2: answer({ ...last, ...products([3, 4], 4) }),
  },
  'unavailable facets': { list2: answer({ ...last, facets: { state: 'unavailable' } }) },
} satisfies Record<string, Replies>;
for (const [reason, changes] of Object.entries(invalid)) {
  it.effect(`rejects ${reason}`, () =>
    Effect.gen(function* rejectBadReply() {
      const { read } = yield* offline(changes);
      yield* Effect.flip(runListingProof({ ...input, filter: category, read }));
    }),
  );
}

it.effect('requires the search restart problem and HTTP status together', () =>
  Effect.gen(function* wrongRefusal() {
    const wrongCode = yield* makeStorefrontProblem({ code: 'CONTENT_CHANGES_RESTART_REQUIRED' }, 'offline');
    const correctCode = yield* makeStorefrontProblem({ code: restart }, 'offline');
    for (const refusal of [answer(wrongCode, 409), answer(correctCode, 400)]) {
      const { read } = yield* offline({ refusal });
      yield* Effect.flip(runListingProof({ ...input, read }));
    }
  }),
);

it.effect('refuses invalid input before reading and strips transport diagnostics', () =>
  Effect.gen(function* failClosed() {
    const { calls, read } = yield* offline();
    for (const options of [
      { pageSize: 25 },
      { query: ' ' },
      { filter: { ...category, id: 'invalid' } },
      { filter: { ...category, productIds: [uuid(1), uuid(1)] } },
      { filter: { ...category, productIds: Array.from({ length: 25 }, (_, n) => uuid(n)) } },
    ]) {
      yield* Effect.flip(runListingProof({ ...input, ...options, read }));
    }
    expect(calls).toHaveLength(0);
    const failure = yield* Effect.flip(runListingProof({ ...input, read: () => Effect.fail(query + fullCursor) }));
    expect(JSON.stringify(failure).includes(query)).toBe(false);
    expect(JSON.stringify(failure).includes(fullCursor)).toBe(false);
  }),
);
