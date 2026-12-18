import { Clock, Duration, Effect, Option, Schema } from 'effect';

import { StorefrontProductSearchResultsSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchFacets } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { httpStatusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { Outcome, readAnswered } from './outcomes.mts';
import type { AvailabilityTally, GuestOutcome, GuestRead, GuestRoute } from './outcomes.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';

/*
 * How the filter, paging and disclosure checks (#1629, #1683–#1686, #1693) read the storefront after a change: a
 * question is asked until its answer is judged right or the freshness bound passes, one second apart. A lane catching
 * up (no total, unavailable facets) or a declared 503 is waited out by `readAnswered` and tallied, never judged; only a
 * complete HTTP 200 listing can prove which Products a Category holds and how many each facet bucket counts.
 */

const PHASE = 'storefront';
const POLL_INTERVAL = Duration.seconds(1);

export interface Judgement {
  readonly fields: ProofFields;
  readonly verdict: ProofVerdict;
}

export const judged = (verdict: ProofVerdict, fields: ProofFields): Judgement => ({ fields, verdict });
export const passOrFail = (passes: boolean, fields: ProofFields): Judgement => judged(passes ? 'PASS' : 'FAIL', fields);

const strict = { onExcessProperty: 'error' } as const;
const listingPage = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResultsSchema), strict);
export type Listing = typeof StorefrontProductSearchResultsSchema.Type;
type ReadyFacets = Extract<StorefrontSearchFacets, { readonly state: 'ready' }>;

/** The strict listing results of an HTTP 200 answer; none for anything else. */
export const listingOf = (answer: Exchange): Option.Option<Listing> =>
  answer.status === 200 ? listingPage(answer.body) : Option.none();

/** A complete page: no next cursor and a total of exactly its items, so nothing beyond them is counted. */
export const isComplete = (page: Listing) => page.nextCursor === undefined && page.total === page.items.length;

/** The same Product IDs, each once, in any order. */
export const sameMembers = (actual: readonly string[], expected: readonly string[]) => {
  const wanted = new Set(expected);
  return (
    actual.length === wanted.size && new Set(actual).size === actual.length && actual.every((id) => wanted.has(id))
  );
};

/** What one Category's facet bucket counts in a ready answer; a Category without a bucket counts nothing. */
export const categoryCount = (facets: ReadyFacets, id: string) => {
  let total = 0;
  for (const facet of facets.items) {
    if (facet.kind === 'values' && facet.key.kind === 'category') {
      for (const { count, value } of facet.values) {
        total += value.kind === 'category' && value.categoryId === id ? count : 0;
      }
    }
  }
  return total;
};

/**
 * How many facet values count more Products than the answer holds. Counts are prospective: under a Category filter a
 * Category value counts the answer with that Category added (OR within the facet), which may exceed it.
 */
const overCountedValues = (facets: ReadyFacets, items: number, categoryFiltered: boolean) => {
  let over = 0;
  for (const facet of facets.items) {
    if (facet.kind === 'values' && !(categoryFiltered && facet.key.kind === 'category')) {
      over += facet.values.filter(({ count }) => count > items).length;
    }
  }
  return over;
};

/** What a listing must show: exactly these Products and, when named, each Category's bucket count. */
export interface ListingExpectation {
  readonly categoryCounts?: Readonly<Record<string, number>>;
  /** The question filters by Category, so other Category values may count beyond the answer. */
  readonly categoryFiltered?: boolean;
  readonly productIds: readonly string[];
}

/**
 * Exactly the expected Products on one complete HTTP 200 page, and every named Category bucket counting exactly what
 * is expected (zero: no bucket or a zero count). No facet value may count more Products than the answer holds, except
 * another Category's value under a Category filter.
 */
export const judgeListing = (answer: Exchange, expected: ListingExpectation): Judgement =>
  Option.match(listingOf(answer), {
    onNone: () => judged('FAIL', { problem: 'no strict HTTP 200 listing' }),
    onSome: (page) => {
      const members = sameMembers(
        page.items.map(({ productId }) => productId),
        expected.productIds,
      );
      const fields = {
        complete: isComplete(page),
        expectedItems: expected.productIds.length,
        facets: page.facets?.state ?? 'none',
        items: page.items.length,
        members,
        total: page.total ?? null,
      };
      if (expected.categoryCounts === undefined) {
        return passOrFail(fields.complete && members, fields);
      }
      if (page.facets?.state !== 'ready') {
        return judged('FAIL', fields);
      }
      const { facets } = page;
      const wanted = Object.entries(expected.categoryCounts);
      const miscounted = wanted.filter(([id, count]) => categoryCount(facets, id) !== count).length;
      const overCounted = overCountedValues(facets, page.items.length, expected.categoryFiltered === true);
      return passOrFail(fields.complete && members && miscounted === 0 && overCounted === 0, {
        ...fields,
        counts: wanted.map(([id]) => String(categoryCount(facets, id))).join(','),
        miscounted,
        overCounted,
      });
    },
  });

/** A Product listing browsing these Categories (with the run word as its query, when given), facets asked. */
export const browseQuestion = (locale: string, categoryIds: readonly string[], query?: string): JsonBody => {
  const browse = { facets: true, filters: { categoryIds: [...categoryIds] }, limit: 24, locale };
  return query === undefined ? browse : { ...browse, query };
};

/** A Product listing of the run word with its facets. */
export const wordQuestion = (locale: string, query: string): JsonBody => ({ facets: true, limit: 24, locale, query });

/** Outcomes waiting cannot change: the edge refused or broke the question itself. */
const SETTLED: ReadonlySet<GuestOutcome> = new Set([
  Outcome.EmptyQuery,
  Outcome.Invalid,
  Outcome.Malformed,
  Outcome.Refused,
]);

export interface Settled {
  readonly answer: Exchange;
  readonly attempts: number;
  readonly elapsedMs: number;
  readonly judgement: Judgement;
}

/**
 * Asks one question until the judge passes its answer or the bound passes, one second apart; the last answer is then
 * judged as it is. A refused or malformed answer ends the wait at once: waiting cannot repair it.
 */
export const settle = (
  read: GuestRead,
  route: GuestRoute,
  body: JsonBody,
  judge: (answer: Exchange) => Judgement,
  timeout: Duration.Duration,
  tally: AvailabilityTally,
) =>
  Effect.gen(function* settleAnswer() {
    const started = yield* Clock.currentTimeMillis;
    const bound = Duration.toMillis(timeout);
    let attempts = 0;
    for (;;) {
      const waited = (yield* Clock.currentTimeMillis) - started;
      const { answer, classified } = yield* readAnswered(
        read,
        route,
        body,
        Duration.millis(Math.max(bound - waited, 0)),
        tally,
      );
      attempts += 1;
      const judgement = judge(answer);
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (
        judgement.verdict === 'PASS' ||
        SETTLED.has(classified.outcome) ||
        elapsedMs + Duration.toMillis(POLL_INTERVAL) >= bound
      ) {
        return { answer, attempts, elapsedMs, judgement } satisfies Settled;
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

/** One settled question as a check: its verdict, the fields that decided it, attempts and time. */
export const recordSettled = (step: string, expected: string, settled: Settled) =>
  record(
    check(PHASE, step, settled.judgement.verdict, {
      expected,
      fields: { ...settled.judgement.fields, attempts: settled.attempts, elapsedMs: Math.round(settled.elapsedMs) },
      ...httpStatusField(settled.answer.status),
    }),
  );
