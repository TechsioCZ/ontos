import { Effect, Option, Schema } from 'effect';
import type { Duration } from 'effect';

import { StorefrontConflictProblemSchema } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  StorefrontSearchFacetsSchema,
  StorefrontSearchResultsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchFacets } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { httpStatusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { readAnswered } from './outcomes.mts';
import type { AvailabilityTally, GuestRead } from './outcomes.mts';
import { check, record } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { browseQuestion, judgeListing, judged, listingOf, passOrFail, sameMembers } from './settle.mts';
import type { Judgement, Listing } from './settle.mts';

/*
 * Paging over the run's own Products (#1685, #1629): the run word finds exactly the run's visible Products, asked one
 * page short of all of them on both Product routes. A lane catching up (no total, unavailable facets) is waited out
 * before any page is judged; two routes that disagree on the total are asked again once, because a lane may move
 * between the two questions. Then the second page must complete the set with the same total, sort and facets, a
 * Full Search cursor on the listing must answer 409 SEARCH_RESTART_REQUIRED, and the run Category filter must count
 * and list exactly the same Products.
 */

const PHASE = 'storefront';
const RESTART = 'SEARCH_RESTART_REQUIRED';
const strict = { onExcessProperty: 'error' } as const;
const fullPage = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);
const conflict = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontConflictProblemSchema), strict);
const sameFacets = Schema.toEquivalence(StorefrontSearchFacetsSchema);

type ReadyFacets = Extract<StorefrontSearchFacets, { readonly state: 'ready' }>;

/** Both routes' answer to one page, read together. */
export interface PagePair {
  readonly full: Exchange;
  readonly listing: Exchange;
}

type PairFields = Judgement['fields'];

/** What one page pair showed: refused outright, two routes that disagree, or one consistent page. */
export type PairReading =
  | { readonly fields: PairFields; readonly kind: 'fail' }
  | { readonly fields: PairFields; readonly kind: 'differ' }
  | {
      readonly facets: ReadyFacets;
      readonly fields: PairFields;
      readonly fullCursor: string | undefined;
      readonly ids: readonly string[];
      readonly kind: 'page';
      readonly listingCursor: string | undefined;
      readonly sort: string;
      readonly total: number;
    };

type FullProducts = Extract<typeof StorefrontSearchResultsSchema.Type, { readonly state: 'results' }>['products'];

/** The page size, continuations and facets one listing page must have at `offset` of its total. */
const consistentPage = (page: Listing, products: FullProducts, limit: number, offset: number, total: number) => {
  const more = total > offset + limit;
  return (
    page.items.length === Math.min(limit, total - offset) &&
    more === (page.nextCursor !== undefined) &&
    more === (products.nextCursor !== undefined) &&
    page.facets?.state === 'ready'
  );
};

/**
 * One page of both routes at `offset`: strict HTTP 200 results with the same explicit total and the same ordered
 * Product IDs, the page size and continuations the total implies, and ready listing facets.
 */
export const readPair = ({ full, listing }: PagePair, limit: number, offset: number): PairReading => {
  const fullResults = Option.getOrUndefined(full.status === 200 ? fullPage(full.body) : Option.none());
  const page = Option.getOrUndefined(listingOf(listing));
  if (fullResults?.state !== 'results' || page === undefined) {
    return { fields: { fullStatus: full.status ?? 'none', listingStatus: listing.status ?? 'none' }, kind: 'fail' };
  }
  const { products } = fullResults;
  const ids = page.items.map(({ productId }) => productId);
  const fields = { fullTotal: products.total ?? null, items: ids.length, listingTotal: page.total ?? null, offset };
  const fullIds = products.items.map(({ productId }) => productId);
  if (page.total === undefined || page.total !== products.total || ids.join(',') !== fullIds.join(',')) {
    return { fields, kind: 'differ' };
  }
  if (!consistentPage(page, products, limit, offset, page.total) || page.facets?.state !== 'ready') {
    return { fields: { ...fields, facets: page.facets?.state ?? 'none' }, kind: 'fail' };
  }
  return {
    facets: page.facets,
    fields,
    fullCursor: products.nextCursor,
    ids,
    kind: 'page',
    listingCursor: page.nextCursor,
    sort: page.sort,
    total: page.total,
  };
};

/** The first pages of both routes: continuable on each route with its own cursor, over exactly the run's Products. */
export const judgeFirstPages = (first: PairReading, againAsked: boolean, expected: readonly string[]): Judgement => {
  if (first.kind !== 'page') {
    return judged('FAIL', { ...first.fields, againAsked, reading: first.kind });
  }
  return passOrFail(
    first.total === expected.length &&
      first.fullCursor !== undefined &&
      first.listingCursor !== undefined &&
      first.fullCursor !== first.listingCursor,
    { ...first.fields, againAsked, expectedTotal: expected.length },
  );
};

/** The second page completes the set: same total, sort and facets, distinct Products, no further page. */
export const judgeSecondPage = (
  first: Extract<PairReading, { readonly kind: 'page' }>,
  second: PairReading,
  expected: readonly string[],
): Judgement => {
  if (second.kind !== 'page') {
    return judged('FAIL', { ...second.fields, reading: second.kind });
  }
  const ids = [...first.ids, ...second.ids];
  const buckets = first.facets.items.flatMap((facet) => (facet.kind === 'values' ? facet.values : []));
  const stableFacets = sameFacets(first.facets, second.facets);
  return passOrFail(
    second.total === first.total &&
      second.sort === first.sort &&
      second.fullCursor === undefined &&
      second.listingCursor === undefined &&
      sameMembers(ids, expected) &&
      stableFacets &&
      buckets.every(({ count }) => count >= 1 && count <= first.total),
    { ...second.fields, members: sameMembers(ids, expected), stableFacets },
  );
};

/** A cursor of the other operation is refused with the declared conflict, never answered or emptied. */
export const judgeRestart = (answer: Exchange): Judgement =>
  passOrFail(answer.status === 409 && Option.exists(conflict(answer.body), ({ code }) => code === RESTART), {
    code: Option.match(conflict(answer.body), { onNone: () => 'none', onSome: ({ code }) => code }),
  });

export interface PagingInput {
  /** The run Category every expected Product is classified under. */
  readonly categoryId: string;
  /** Exactly the visible run Products the run word finds (at least two). */
  readonly productIds: readonly string[];
  readonly query: string;
  readonly read: GuestRead;
  readonly tally: AvailabilityTally;
  readonly timeout: Duration.Duration;
}

const recordPaging = (step: string, expected: string, judgement: Judgement, status: number | null = null) =>
  record(
    check(PHASE, `paging: ${step}`, judgement.verdict, {
      expected,
      fields: judgement.fields,
      ...httpStatusField(status),
    }),
  );

export const runPagingChecks = (input: PagingInput) =>
  Effect.gen(function* paging() {
    const { productIds, query, read, tally, timeout } = input;
    const limit = Math.ceil(productIds.length / 2);
    const question: JsonBody = { limit, locale: STOREFRONT_LOCALE, query };
    const ask = (route: 'full' | 'listing', body: JsonBody) =>
      readAnswered(read, route, body, timeout, tally).pipe(Effect.map(({ answer }) => answer));
    const askPair = (offset: number, cursors?: { readonly full: string; readonly listing: string }) =>
      Effect.gen(function* pair() {
        const full = yield* ask('full', cursors === undefined ? question : { ...question, cursor: cursors.full });
        const listing = yield* ask(
          'listing',
          cursors === undefined
            ? { ...question, facets: true }
            : { ...question, cursor: cursors.listing, facets: true },
        );
        return readPair({ full, listing }, limit, offset);
      });

    let first = yield* askPair(0);
    const againAsked = first.kind === 'differ';
    if (againAsked) {
      first = yield* askPair(0);
    }
    yield* recordPaging(
      'first pages agree on both routes',
      `the same explicit total ${String(productIds.length)} and ordered hits on both routes, each continuable`,
      judgeFirstPages(first, againAsked, productIds),
    );
    if (first.kind !== 'page' || first.fullCursor === undefined || first.listingCursor === undefined) {
      yield* recordPaging('second pages', 'a consistent first page to continue', judged('BLOCKED', {}));
      return;
    }
    const second = yield* askPair(limit, { full: first.fullCursor, listing: first.listingCursor });
    yield* recordPaging(
      'second pages complete the run Products',
      'the same total, sort and facets; distinct Products completing the set; no further page',
      judgeSecondPage(first, second, productIds),
    );
    // Only the operation binding changes: this exact cursor continues Full Search.
    const refused = yield* read('listing', { ...question, cursor: first.fullCursor, facets: true });
    yield* recordPaging(
      'a Full Search cursor on the listing restarts',
      `HTTP 409 ${RESTART}`,
      judgeRestart(refused),
      refused.status,
    );
    const filtered = yield* ask('listing', browseQuestion(STOREFRONT_LOCALE, [input.categoryId], query));
    yield* recordPaging(
      'the run Category filter counts and lists the same Products',
      'one complete page of exactly the run Products, the selected Category counting them',
      judgeListing(filtered, {
        categoryCounts: { [input.categoryId]: productIds.length },
        categoryFiltered: true,
        productIds,
      }),
      filtered.status,
    );
  });
