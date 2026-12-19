import { Clock, Duration, Effect, Option, Schema } from 'effect';
import type { HttpClient } from 'effect/http';

import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { HarnessStepError } from '../search-local/outcomes.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import { disclosedField, disclosedMembers } from './disclosure.mts';
import type { Exchange, JsonBody } from './http.mts';
import { GUEST_ROUTES, Outcome, classifyAnswer, isCatchingUp } from './outcomes.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';
import { STOREFRONT_LOCALE, ownerStep } from './seed.mts';
import { typedPrefix } from './staff.mts';

/*
 * Search unavailable is never an empty answer (#1625, #1630). A shared Catalog change, a rename of the run Category
 * the published run Product hangs under, makes Search rebuild the lane that serves it: the one moment a run can bring
 * about from outside in which Search may not be able to answer. Through that rebuild the three Guest routes are asked
 * for the run Product every second. An answer may be the Product, a lane catching up (no total) or a declared,
 * retryable 503/504 problem. It may never be a complete answer (no next page, an explicit total) without the Product,
 * which stays published throughout: that is unavailability or a lost Product shown as "no results". Any other 5xx,
 * a lost answer, a malformed answer or a refusal FAILs; any internal metadata, or results inside a problem, FAILs.
 * A rebuild that never answered 503 leaves the unavailable side BLOCKED: DEV stayed available.
 */

const PHASE = 'storefront';
const POLL_INTERVAL = Duration.seconds(1);
/** The Category's word of this rename: its own ordinal, far from the run's records (0–3) and the first rename (12). */
export const OUTAGE_RENAME_ORDINAL = 30;

/** The published run Product the routes are asked for: its ID and its current storefront word. */
export interface ServedProduct {
  readonly productId: string;
  readonly query: string;
}

const CATCHING_UP = 'catching-up';
const DECLARED_UNAVAILABLE = 'declared-unavailable';

/** What one answer during the rebuild means. */
export const RebuildReadingSchema = Schema.Literals([
  'answered',
  CATCHING_UP,
  DECLARED_UNAVAILABLE,
  'disclosed',
  'dropped',
  'lost',
  'malformed',
  'refused',
  'served',
  'undeclared',
]);
export type RebuildReading = typeof RebuildReadingSchema.Type;

const strict = { onExcessProperty: 'error' } as const;
const listingAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResponseSchema), strict);
const fullAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResponseSchema), strict);
const suggestionsAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(StorefrontSearchSuggestionsResponseSchema),
  strict,
);

interface Found {
  /** No next page and an explicit total: the answer claims to hold every result. */
  readonly complete: boolean;
  readonly named: boolean;
}

/** Whether a strict 200 answer of a Product route names the Product, and whether it claims to be complete. */
const foundIn = (route: GuestRoute, body: string, productId: string): Option.Option<Found> => {
  const names = (items: readonly { readonly productId: string }[]) =>
    items.some((item) => item.productId === productId);
  if (route === 'listing') {
    return listingAnswer(body).pipe(
      Option.flatMap((page) =>
        page.state === 'results'
          ? Option.some({
              complete: page.nextCursor === undefined && page.total !== undefined,
              named: names(page.items),
            })
          : Option.none(),
      ),
    );
  }
  if (route === 'full') {
    return fullAnswer(body).pipe(
      Option.flatMap((page) =>
        page.state === 'results'
          ? Option.some({
              complete: page.products.nextCursor === undefined && page.products.total !== undefined,
              named: names(page.products.items),
            })
          : Option.none(),
      ),
    );
  }
  // Suggestions claim no completeness: any strict answer is an answer.
  return suggestionsAnswer(body).pipe(
    Option.flatMap((answer) =>
      answer.state === 'empty_query' ? Option.none() : Option.some({ complete: false, named: true }),
    ),
  );
};

/** What one answer of a route during the rebuild means for the published Product. */
export const judgeRebuildAnswer = (route: GuestRoute, answer: Exchange, productId: string): RebuildReading => {
  if (disclosedMembers(answer).length > 0) {
    return 'disclosed';
  }
  const { outcome } = classifyAnswer(route, answer);
  if (outcome === Outcome.NoAnswer) {
    return 'lost';
  }
  if (outcome === Outcome.Unavailable) {
    return DECLARED_UNAVAILABLE;
  }
  if (outcome === Outcome.Undeclared) {
    return 'undeclared';
  }
  if (answer.status !== 200) {
    return 'refused';
  }
  if (isCatchingUp(route, answer)) {
    return CATCHING_UP;
  }
  return Option.match(foundIn(route, answer.body, productId), {
    onNone: () => 'malformed',
    onSome: ({ complete, named }): RebuildReading => {
      if (route === 'suggestions') {
        return 'answered';
      }
      if (named) {
        return 'served';
      }
      return complete ? 'dropped' : CATCHING_UP;
    },
  });
};

/** How often each reading was seen, the rounds asked and the statuses answered. */
export interface RebuildTally {
  readonly counts: Record<RebuildReading, number>;
  disclosed: string[];
  elapsedMs: number;
  rounds: number;
  readonly statuses: Set<string>;
}

export const newRebuildTally = (): RebuildTally => ({
  counts: {
    answered: 0,
    [CATCHING_UP]: 0,
    [DECLARED_UNAVAILABLE]: 0,
    disclosed: 0,
    dropped: 0,
    lost: 0,
    malformed: 0,
    refused: 0,
    served: 0,
    undeclared: 0,
  },
  disclosed: [],
  elapsedMs: 0,
  rounds: 0,
  statuses: new Set(),
});

const questionFor = (route: GuestRoute, query: string): JsonBody =>
  route === 'suggestions'
    ? { locale: STOREFRONT_LOCALE, query: typedPrefix(query) }
    : { limit: 24, locale: STOREFRONT_LOCALE, query };

/**
 * Asks the three routes for the Product once a second, from the shared change on, until the listing has moved
 * (caught up or unavailable) and serves the Product again, or the bound passes. Every answer is tallied.
 */
export const observeRebuild = (read: GuestRead, product: ServedProduct, timeout: Duration.Duration) =>
  Effect.gen(function* observe() {
    const tally = newRebuildTally();
    const started = yield* Clock.currentTimeMillis;
    let moved = false;
    for (;;) {
      tally.rounds += 1;
      let settled = false;
      for (const route of GUEST_ROUTES) {
        const answer = yield* read(route, questionFor(route, product.query));
        const reading = judgeRebuildAnswer(route, answer, product.productId);
        tally.counts[reading] += 1;
        tally.statuses.add(answer.status === null ? 'none' : String(answer.status));
        if (reading === 'disclosed') {
          tally.disclosed = [...new Set([...tally.disclosed, ...disclosedMembers(answer)])].toSorted();
        }
        if (route === 'listing') {
          moved ||= reading === CATCHING_UP || reading === DECLARED_UNAVAILABLE;
          settled = moved && reading === 'served';
        }
      }
      tally.elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (settled || tally.elapsedMs + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(timeout)) {
        return tally;
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

/** FAIL on any fault; otherwise PASS once the evidence was seen, and BLOCKED when it never was. */
const verdictOf = (faults: number, observed: boolean): ProofVerdict => {
  if (faults > 0) {
    return 'FAIL';
  }
  return observed ? 'PASS' : 'BLOCKED';
};

const fieldsOf = (tally: RebuildTally): ProofFields => ({
  answered: tally.counts.answered,
  catchingUp: tally.counts[CATCHING_UP],
  declaredUnavailable: tally.counts[DECLARED_UNAVAILABLE],
  disclosed: disclosedField(tally.disclosed),
  dropped: tally.counts.dropped,
  elapsedMs: Math.round(tally.elapsedMs),
  lost: tally.counts.lost,
  malformed: tally.counts.malformed,
  refused: tally.counts.refused,
  rounds: tally.rounds,
  served: tally.counts.served,
  statuses: [...tally.statuses].toSorted().join(','),
  undeclared: tally.counts.undeclared,
});

/** The three verdicts of one observed rebuild: availability, honest absence and disclosure. */
export const recordRebuild = (tally: RebuildTally) =>
  Effect.gen(function* rebuildChecks() {
    const fields = fieldsOf(tally);
    const { counts } = tally;
    const faulty = counts.undeclared + counts.lost;
    yield* record(
      check(
        PHASE,
        'rebuild: Search unavailable is a declared 503/504 problem, never an empty 200',
        verdictOf(faulty, counts[DECLARED_UNAVAILABLE] > 0),
        {
          expected:
            faulty > 0
              ? 'every 5xx a declared retryable 503/504 problem and every question answered'
              : 'a declared 503 while Search rebuilt; DEV stayed available, so the unavailable side was not observed',
          fields,
        },
      ),
    );
    const wrong = counts.dropped + counts.malformed + counts.refused;
    const judgedAny = counts.served + counts.dropped > 0;
    yield* record(
      check(PHASE, 'rebuild: no complete answer drops the published Product', verdictOf(wrong, judgedAny), {
        expected:
          wrong > 0
            ? 'the Product, a lane catching up (no total) or a declared 503; never a complete answer without it'
            : 'a complete listing or full search answer during the window',
        fields,
      }),
    );
    yield* record(
      check(
        PHASE,
        'rebuild: no answer carries internal metadata, no problem carries results',
        counts.disclosed > 0 ? 'FAIL' : 'PASS',
        {
          expected: 'no partial, omitted, hidden, degraded or index count; a problem body without items or totals',
          fields,
        },
      ),
    );
  });

export interface OutageProofInput {
  readonly product: Option.Option<ServedProduct>;
  readonly read: Option.Option<GuestRead>;
  /** Renames the run Category the Product is assigned to: a shared Catalog change that rebuilds its lane. */
  readonly renameCategory: Option.Option<
    (marker: string) => Effect.Effect<unknown, HarnessStepError, HttpClient.HttpClient>
  >;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

/** Brings about a rebuild of the lane serving the run Product and judges every Guest answer meanwhile. */
export const runOutageProof = (input: OutageProofInput) =>
  Effect.gen(function* outageProof() {
    if (Option.isNone(input.read) || Option.isNone(input.product) || Option.isNone(input.renameCategory)) {
      yield* record(
        check(PHASE, 'rebuild: Search unavailable is never an empty answer', 'BLOCKED', {
          expected: 'a Guest reader, the served run Product and its assigned run Category to change',
        }),
      );
      return;
    }
    const marker = recordMarker(input.token, OUTAGE_RENAME_ORDINAL, true);
    const changed = yield* ownerStep(
      PHASE,
      `catalog renames the run category again (shared change, lane rebuild) → "${marker}"`,
      input.renameCategory.value(marker),
      () => ({ shared: true }),
    );
    if (Option.isNone(changed)) {
      return;
    }
    yield* recordRebuild(yield* observeRebuild(input.read.value, input.product.value, input.timeout));
  });
