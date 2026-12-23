import { Effect, Option, Schema } from 'effect';
import type { Duration } from 'effect';

import { StorefrontConflictProblemSchema } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  StorefrontSearchFacetsSchema,
  StorefrontSearchResultsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchFacets } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { leakedIn } from './disclosure.mts';
import { httpStatusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { readAnswered } from './outcomes.mts';
import type { AvailabilityTally, GuestRead } from './outcomes.mts';
import { check, record } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import {
  browseQuestion,
  judgeListing,
  judged,
  listingOf,
  passOrFail,
  recordSettled,
  sameMembers,
  settle,
} from './settle.mts';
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

type PageReading = Extract<PairReading, { readonly kind: 'page' }>;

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
export const judgeSecondPage = (first: PageReading, second: PairReading, expected: readonly string[]): Judgement => {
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

const changedFilter = 'changed Category filter restarts';
const changedLanguage = 'changed language restarts';
const blockChanges = Effect.forEach(
  [changedFilter, changedLanguage],
  (step) => recordPaging(step, 'the unchanged listing cursor serving the second page again', judged('BLOCKED', {})),
  { discard: true },
);
const listedIds = (answer: Exchange) =>
  Option.map(listingOf(answer), (page) => page.items.map(({ productId }) => productId));

/**
 * The first listing cursor, which already served the second page, replayed under another filter and another language.
 * Only a cursor that still serves that page unchanged makes their refusal mean anything: a cursor good once would
 * refuse every replay. Without it both are BLOCKED.
 */
const replayChanges = (input: PagingInput, question: JsonBody, first: PageReading, control: Judgement) =>
  Effect.gen(function* changes() {
    const cursor = first.listingCursor;
    const base = { ...question, facets: true };
    // Each replay waits out a declared 503 or a lane catching up, as every other question does.
    const ask = (body: JsonBody) =>
      readAnswered(input.read, 'listing', body, input.timeout, input.tally).pipe(Effect.map(({ answer }) => answer));
    const seen = new Set(first.ids);
    const rest = input.productIds.filter((id) => !seen.has(id));
    const unchanged = control.verdict === 'PASS' && cursor !== undefined ? yield* ask({ ...base, cursor }) : undefined;
    if (
      cursor === undefined ||
      unchanged === undefined ||
      !Option.exists(listedIds(unchanged), (ids) => sameMembers(ids, rest))
    ) {
      yield* blockChanges;
      return;
    }
    const filtered = yield* ask({ ...base, cursor, filters: { categoryIds: [input.categoryId] } });
    yield* recordPaging(changedFilter, RESTART, judgeRestart(filtered), filtered.status);
    const english = { ...base, locale: 'en' };
    const fresh = yield* ask(english);
    if (Option.isNone(listingOf(fresh))) {
      yield* recordPaging(
        changedLanguage,
        'en not served: need a valid English listing',
        judged(fresh.status === 400 || fresh.status === 404 ? 'BLOCKED' : 'FAIL', {}),
        fresh.status,
      );
      return;
    }
    const replay = yield* ask({ ...english, cursor });
    yield* recordPaging(changedLanguage, RESTART, judgeRestart(replay), replay.status);
  });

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
      yield* blockChanges;
      return;
    }
    const second = yield* askPair(limit, { full: first.fullCursor, listing: first.listingCursor });
    const control = judgeSecondPage(first, second, productIds);
    yield* recordPaging(
      'second pages complete the run Products',
      'the same total, sort and facets; distinct Products completing the set; no further page',
      control,
    );
    // Only the operation binding changes: this exact cursor continues Full Search.
    const refused = yield* read('listing', { ...question, cursor: first.fullCursor, facets: true });
    yield* recordPaging(
      'a Full Search cursor on the listing restarts',
      `HTTP 409 ${RESTART}`,
      judgeRestart(refused),
      refused.status,
    );
    yield* replayChanges(input, question, first, control);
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

interface InvalidationInput<R> extends Omit<PagingInput, 'categoryId'> {
  readonly hide: (id: string) => Effect.Effect<boolean, never, R>;
}
const invalidation = 'withdrawn Product cannot continue on the old cursor';
const safeReplay = (answer: Exchange, hidden: string) => {
  const clean = leakedIn(answer, [hidden]).length === 0;
  const restarted = judgeRestart(answer).verdict === 'PASS';
  const exhausted = Option.exists(
    listingOf(answer),
    (page) => page.items.length === 0 && page.nextCursor === undefined && page.total === 1 && page.facets === undefined,
  );
  return passOrFail(clean && (restarted || exhausted), { clean, exhausted, restarted });
};
/**
 * A Product withdrawn between pages (#1629, #1685): a limit-one listing of the two visible run Products must serve the
 * second on its cursor, twice; then Assortment denies that Product and a new listing must count only the first. The
 * old cursor must then restart, or end on an empty page whose total is that one Product, so the pages still add up
 * to exactly what the Guest may see; it never names the denied Product.
 */
export const runInvalidation = <R,>(input: InvalidationInput<R>) =>
  Effect.gen(function* invalidate() {
    const { productIds, query, read, tally, timeout } = input;
    const question = { limit: 1, locale: STOREFRONT_LOCALE, query };
    const initial = yield* readAnswered(read, 'listing', question, timeout, tally);
    const page = Option.getOrUndefined(listingOf(initial.answer));
    const shown = page?.items[0]?.productId;
    const hidden = productIds.find((id) => id !== shown);
    if (
      shown === undefined ||
      hidden === undefined ||
      !productIds.includes(shown) ||
      page?.items.length !== 1 ||
      page.total !== 2 ||
      page.nextCursor === undefined
    ) {
      yield* recordPaging(
        invalidation,
        'a limit-one page of two run Products with a cursor',
        judged('BLOCKED', {}),
        initial.answer.status,
      );
      return;
    }
    const continuation = { ...question, cursor: page.nextCursor };
    const ask = (body: JsonBody) =>
      readAnswered(read, 'listing', body, timeout, tally).pipe(Effect.map(({ answer }) => answer));
    const servesHidden = (answer: Exchange) =>
      Option.exists(
        listingOf(answer),
        (next) =>
          next.items.length === 1 &&
          next.items[0]?.productId === hidden &&
          next.total === 2 &&
          next.nextCursor === undefined,
      );
    // Asked twice: a cursor good only once would refuse the replay after the DENY whatever the DENY did.
    const control = yield* ask(continuation);
    const again = servesHidden(control) ? yield* ask(continuation) : control;
    if (!servesHidden(control) || !servesHidden(again)) {
      yield* recordPaging(
        invalidation,
        'the cursor serves the Product about to be hidden, twice',
        judged('BLOCKED', {}),
        again.status,
      );
      return;
    }
    if (!(yield* input.hide(hidden))) {
      yield* recordPaging(invalidation, 'Assortment commits the run DENY', judged('BLOCKED', {}));
      return;
    }
    const fresh = yield* settle(
      read,
      'listing',
      question,
      (answer) => judgeListing(answer, { productIds: [shown] }),
      timeout,
      tally,
    );
    yield* recordSettled('paging: DENY leaves only the first Product', 'one visible Product counted once', fresh);
    if (fresh.judgement.verdict !== 'PASS') {
      yield* recordPaging(invalidation, 'DENY visible on a new listing', judged('BLOCKED', {}));
      return;
    }
    const replay = yield* ask(continuation);
    yield* recordPaging(
      invalidation,
      'restart or exhausted page with current total',
      safeReplay(replay, hidden),
      replay.status,
    );
  });
