import { Effect, Option, Schema } from 'effect';

import { StorefrontConflictProblemSchema } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  STOREFRONT_SEARCH_PAGE_MAXIMUM,
  StorefrontProductSearchRequestSchema,
  StorefrontProductSearchResponseSchema,
  StorefrontSearchFacetsSchema,
  StorefrontSearchProductSchema,
  StorefrontSearchRequestSchema,
  StorefrontSearchResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchResults } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import type { Exchange, JsonBody } from './http.mts';

export type ListingRead<R = never, E = never> = (
  route: 'full' | 'listing',
  body: JsonBody,
) => Effect.Effect<Pick<Exchange, 'body' | 'status'>, E, R>;

/** Exhaustive owner-observed membership for this query and scope, never taken from Search. */
export interface FilterEvidence {
  readonly id: string;
  readonly kind: 'brand' | 'category';
  readonly productIds: readonly string[];
}

export interface ListingProofInput<R = never, E = never> {
  readonly filter?: FilterEvidence;
  readonly locale?: string;
  readonly pageSize: number;
  readonly query: string;
  readonly read: ListingRead<R, E>;
}

const failed = (expected: string) => stepFailed('storefront', 'paging and facets', expected, 'not confirmed');
const strict = { onExcessProperty: 'error' } as const;
const fullPage = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResponseSchema), strict);
const listingPage = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResponseSchema), strict);
const conflict = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontConflictProblemSchema), strict);
const sameHits = Schema.toEquivalence(Schema.Array(StorefrontSearchProductSchema));
const sameFacets = Schema.toEquivalence(StorefrontSearchFacetsSchema);
const productIds = (page: StorefrontSearchResults['products']) => page.items.map((hit) => hit.productId);

const filterQuestion = Effect.fnUntraced(function* filterQuestion(
  fixture: FilterEvidence | undefined,
  question: JsonBody,
) {
  if (fixture === undefined || fixture.productIds.length === 0) {
    return null;
  }
  const { id, kind, productIds: observed } = fixture;
  const limit = STOREFRONT_SEARCH_PAGE_MAXIMUM;
  const filters: JsonBody = kind === 'category' ? { categoryIds: [id] } : { brandIds: [id] };
  const body = { ...question, filters, limit };
  if (
    (kind !== 'category' && kind !== 'brand') ||
    observed.length > limit ||
    !Schema.is(StorefrontProductSearchRequestSchema)(body) ||
    !observed.every(Schema.is(StorefrontSearchProductSchema.fields.productId))
  ) {
    return yield* failed('one valid filter with independent Product ids fitting one page');
  }
  const expected = new Set(observed);
  if (expected.size !== observed.length) {
    return yield* failed('distinct independent Product ids');
  }
  return { body, expected, id, kind };
});

const exactMembership = (page: StorefrontSearchResults['products'], expected: ReadonlySet<string>) => {
  const actual = productIds(page);
  return (
    page.nextCursor === undefined &&
    page.total === expected.size &&
    actual.length === expected.size &&
    new Set(actual).size === expected.size &&
    actual.every((id) => expected.has(id))
  );
};

/** Four positive pages, one cross-operation cursor refusal and at most one complete filtered page. */
export const runListingProof = Effect.fn('ListingProof.run')(function* runListingProof<R, E>({
  filter,
  locale = 'cs',
  pageSize: limit,
  query,
  read,
}: ListingProofInput<R, E>) {
  const question = { limit, locale, query };
  if (!Schema.is(StorefrontSearchRequestSchema)(question) || query.trim().length === 0) {
    return yield* failed('a valid nonempty storefront question');
  }
  const filtered = yield* filterQuestion(filter, question);
  const withFacets = { ...question, facets: true };

  const ask = (route: 'full' | 'listing', body: JsonBody) =>
    read(route, body).pipe(
      Effect.timeout('10 seconds'),
      Effect.mapError(() => failed(`a bounded ${route} read`)),
    );
  const listing = Effect.fnUntraced(function* listing(body: JsonBody) {
    const answer = yield* ask('listing', body);
    const page = Option.getOrUndefined(listingPage(answer.body));
    if (answer.status !== 200 || page?.state !== 'results') {
      return yield* failed('HTTP 200 listing results');
    }
    return page;
  });
  const pair = Effect.fnUntraced(function* pair(after?: { readonly full: string; readonly listing: string }) {
    const answer = yield* ask('full', after === undefined ? question : { ...question, cursor: after.full });
    const full = Option.getOrUndefined(fullPage(answer.body));
    if (answer.status !== 200 || full?.state !== 'results') {
      return yield* failed('HTTP 200 full search results');
    }
    const page = yield* listing(after === undefined ? withFacets : { ...withFacets, cursor: after.listing });
    const { facets, items, nextCursor, sort, total } = page;
    if (total === undefined || total !== full.products.total || !sameHits(items, full.products.items)) {
      return yield* failed('the same exact total and ordered Product hits on both routes');
    }
    const offset = after === undefined ? 0 : limit;
    const more = total > offset + limit;
    if (
      items.length !== Math.min(limit, total - offset) ||
      more !== (nextCursor !== undefined) ||
      more !== (full.products.nextCursor !== undefined)
    ) {
      return yield* failed('page size and continuations consistent with the total');
    }
    if (facets?.state !== 'ready') {
      return yield* failed('ready listing facets');
    }
    return { facets, full: full.products.nextCursor, ids: productIds(page), listing: nextCursor, sort, total };
  });

  const first = yield* pair();
  if (first.full === undefined || first.listing === undefined || first.full === first.listing) {
    return yield* failed('two independently continuable first pages');
  }
  const second = yield* pair({ full: first.full, listing: first.listing });
  const ids = [...first.ids, ...second.ids];
  if (
    first.total !== second.total ||
    first.sort !== second.sort ||
    first.full === second.full ||
    first.listing === second.listing ||
    new Set(ids).size !== ids.length
  ) {
    return yield* failed('stable total and sort, advancing cursors and distinct Products');
  }
  const buckets = first.facets.items.flatMap((group) => (group.kind === 'values' ? group.values : []));
  if (!sameFacets(first.facets, second.facets) || buckets.some(({ count }) => count < 1 || count > first.total)) {
    return yield* failed('stable positive facet counts within the exact total');
  }

  // Change only the operation binding: this exact cursor just worked on Full Search.
  const refused = yield* ask('listing', { ...withFacets, cursor: first.full });
  const restart = 'SEARCH_RESTART_REQUIRED';
  if (refused.status !== 409 || !Option.exists(conflict(refused.body), (problem) => problem.code === restart)) {
    return yield* failed('HTTP 409 SEARCH_RESTART_REQUIRED for the wrong continuation');
  }

  const verifyFilter = Effect.fnUntraced(function* verifyFilter() {
    if (filtered === null) {
      return { filter: 'unmeasured', filteredProducts: null } as const;
    }
    const { expected, id, kind } = filtered;
    const matches = first.facets.items.flatMap((group) =>
      group.kind === 'values' && group.key.kind === kind
        ? group.values.filter(
            ({ value }) => value.kind === kind && (value.kind === 'brand' ? value.brandId : value.categoryId) === id,
          )
        : [],
    );
    if (matches.length !== 1 || matches[0]?.count !== expected.size) {
      return yield* failed('one facet bucket matching the independent Product count');
    }
    if (!exactMembership(yield* listing(filtered.body), expected)) {
      return yield* failed('exact filtered Product membership without further pages');
    }
    return { filter: kind, filteredProducts: expected.size } as const;
  });
  return {
    ...(yield* verifyFilter()),
    facetBuckets: buckets.length,
    facets: first.facets.state,
    mismatchedContinuation: restart,
    orderedHits: ids.length,
    pageSize: limit,
    pagesPerRoute: 2,
    total: first.total,
  } as const;
});
