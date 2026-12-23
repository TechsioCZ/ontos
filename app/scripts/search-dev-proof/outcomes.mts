import { Clock, Duration, Effect, Option, Schema } from 'effect';
import type { HttpClient } from 'effect/http';

import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { httpStatusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { check, record } from './report.mts';
import type { ProofFields } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';

/*
 * What a Guest search answer means (#1625): results, a valid question with no results, a blank question, a refused
 * (invalid) question, or Search unavailable. Each is told apart by its HTTP status and its strict shape, never by an
 * empty list: an empty page proves "no results" only when it is a complete HTTP 200 answer, and unavailability is a
 * declared 503/504 problem, never an empty page.
 */

const PHASE = 'storefront';
const POLL_INTERVAL = Duration.seconds(1);

/** The three public Search routes of the Storefront API edge. */
export const GuestRouteSchema = Schema.Literals(['listing', 'full', 'suggestions']);
export type GuestRoute = typeof GuestRouteSchema.Type;
export const GUEST_ROUTES = GuestRouteSchema.literals;

/** One Guest question to the storefront edge with the Storefront Client's token; the reader renews the token. */
export type GuestRead = (route: GuestRoute, body: JsonBody) => Effect.Effect<Exchange, never, HttpClient.HttpClient>;

/** What a Guest answer means. Only `results` and `no-results` answer a searchable question. */
export const Outcome = {
  Disabled: 'disabled',
  EmptyQuery: 'empty-query',
  Invalid: 'invalid',
  Malformed: 'malformed',
  NoAnswer: 'no-answer',
  NoResults: 'no-results',
  Refused: 'refused',
  Results: 'results',
  Unavailable: 'unavailable',
  Undeclared: 'undeclared-failure',
} as const;
export const GuestOutcomeSchema = Schema.Literals([
  Outcome.Disabled,
  Outcome.EmptyQuery,
  Outcome.Invalid,
  Outcome.Malformed,
  Outcome.NoAnswer,
  Outcome.NoResults,
  Outcome.Refused,
  Outcome.Results,
  Outcome.Unavailable,
  Outcome.Undeclared,
]);
export type GuestOutcome = typeof GuestOutcomeSchema.Type;

const strict = { onExcessProperty: 'error' } as const;
const listingAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResponseSchema), strict);
const fullAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResponseSchema), strict);
const suggestionsAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(StorefrontSearchSuggestionsResponseSchema),
  strict,
);

/** A refused question: a 400 problem (the edge's own code, or the codec's failing paths). */
const invalidProblem = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.optionalKey(Schema.Literals(['ACTION_INVALID_INPUT', 'REQUEST_INVALID'])),
      status: Schema.Literal(400),
      title: Schema.String,
      type: Schema.String,
    }),
  ),
);

/** Search, its owners or the edge's configuration cannot answer now: a retryable, declared 503 or 504 problem. */
const unavailableProblem = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literals([
        'ASSORTMENT_VERIFICATION_UNAVAILABLE',
        'AUTHORIZATION_UNAVAILABLE',
        'CONTENT_UNAVAILABLE',
        'OWNER_SERVICE_TIMEOUT',
        'PRODUCT_DATA_UNAVAILABLE',
        'SEARCH_UNAVAILABLE',
        'STOREFRONT_CONFIGURATION_UNAVAILABLE',
      ]),
      retryable: Schema.Literal(true),
      status: Schema.Literals([503, 504]),
    }),
  ),
);

const problemCode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.optionalKey(Schema.String) })),
);
const codeOf = (body: string, fallback: string) =>
  Option.match(problemCode(body), { onNone: () => fallback, onSome: ({ code }) => code ?? fallback });

export interface Classified {
  readonly fields: ProofFields;
  readonly outcome: GuestOutcome;
}

const ofOutcome = (outcome: GuestOutcome, fields: ProofFields = {}): Classified => ({ fields, outcome });

const classifyListing = (body: string): Classified =>
  Option.match(listingAnswer(body), {
    onNone: () => ofOutcome(Outcome.Malformed),
    onSome: (page) => {
      if (page.state === 'empty_query') {
        return ofOutcome(Outcome.EmptyQuery);
      }
      const fields = { items: page.items.length, total: page.total ?? null };
      if (page.items.length > 0) {
        return ofOutcome(Outcome.Results, fields);
      }
      // Only a complete page proves there is nothing: no next cursor and an explicit total of zero.
      return ofOutcome(
        page.nextCursor === undefined && page.total === 0 ? Outcome.NoResults : Outcome.Malformed,
        fields,
      );
    },
  });

const classifyFull = (body: string): Classified =>
  Option.match(fullAnswer(body), {
    onNone: () => ofOutcome(Outcome.Malformed),
    onSome: (page) => {
      if (page.state === 'empty_query') {
        return ofOutcome(Outcome.EmptyQuery);
      }
      const { categories, content, products } = page;
      const fields = {
        categories: categories.state === 'ready' ? categories.items.length : categories.state,
        content: content.state === 'ready' ? content.items.length : content.state,
        items: products.items.length,
        total: products.total ?? null,
      };
      const groupHits =
        (categories.state === 'ready' ? categories.items.length : 0) +
        (content.state === 'ready' ? content.items.length : 0);
      if (products.items.length + groupHits > 0) {
        return ofOutcome(Outcome.Results, fields);
      }
      const complete = products.nextCursor === undefined && (products.total ?? 0) === 0;
      return ofOutcome(complete ? Outcome.NoResults : Outcome.Malformed, fields);
    },
  });

const classifySuggestions = (body: string): Classified =>
  Option.match(suggestionsAnswer(body), {
    onNone: () => ofOutcome(Outcome.Malformed),
    onSome: (answer) => {
      if (answer.state === 'empty_query') {
        return ofOutcome(Outcome.EmptyQuery);
      }
      if (answer.state === Outcome.Disabled) {
        return ofOutcome(Outcome.Disabled);
      }
      const items = answer.groups.reduce((sum, group) => sum + group.items.length, 0);
      return ofOutcome(items > 0 ? Outcome.Results : Outcome.NoResults, {
        groups: answer.groups.map(({ group }) => group).join(',') || 'none',
        items,
      });
    },
  });

const answeredBy = {
  full: classifyFull,
  listing: classifyListing,
  suggestions: classifySuggestions,
} satisfies Readonly<Record<GuestRoute, (body: string) => Classified>>;

/** What one answer of a route means; never decided by an empty list alone. */
export const classifyAnswer = (route: GuestRoute, answer: Exchange): Classified => {
  if (answer.status === null) {
    return ofOutcome(Outcome.NoAnswer);
  }
  if (answer.status === 200) {
    return answeredBy[route](answer.body);
  }
  if (answer.status === 400 && Option.isSome(invalidProblem(answer.body))) {
    return ofOutcome(Outcome.Invalid, { code: codeOf(answer.body, 'schema') });
  }
  if (answer.status >= 500) {
    return Option.match(unavailableProblem(answer.body), {
      onNone: () => ofOutcome(Outcome.Undeclared),
      onSome: ({ code }) => ofOutcome(Outcome.Unavailable, { code }),
    });
  }
  return ofOutcome(Outcome.Refused, { code: codeOf(answer.body, 'none') });
};

/** Counts of the answers a suite saw while it waited out unavailability; each kind is evidence of its own. */
export interface AvailabilityTally {
  catchingUp: number;
  lost: number;
  unavailable: number;
  undeclared: number;
}

export const newTally = (): AvailabilityTally => ({ catchingUp: 0, lost: 0, unavailable: 0, undeclared: 0 });

/**
 * A Product answer of a lane catching up on a change: Search serves its last generation without the changed Products,
 * states no total and cannot count facets. It says so on both Product routes alike; it is no final answer to judge.
 */
export const isCatchingUp = (route: GuestRoute, answer: Exchange): boolean => {
  if (answer.status !== 200 || route === 'suggestions') {
    return false;
  }
  if (route === 'full') {
    return Option.exists(
      fullAnswer(answer.body),
      (page) => page.state === 'results' && page.products.total === undefined,
    );
  }
  return Option.exists(
    listingAnswer(answer.body),
    (page) => page.state === 'results' && (page.total === undefined || page.facets?.state === 'unavailable'),
  );
};

/**
 * Asks one question until it gets an answer that is not a declared unavailability, a lane catching up or a lost
 * answer, one second apart, up to the bound; the last answer is then judged as it is. Every unavailable, catching-up,
 * undeclared or lost answer meanwhile is tallied, never hidden.
 */
export const readAnswered = (
  read: GuestRead,
  route: GuestRoute,
  body: JsonBody,
  timeout: Duration.Duration,
  tally: AvailabilityTally,
) =>
  Effect.gen(function* readUntilAnswered() {
    const started = yield* Clock.currentTimeMillis;
    for (;;) {
      const answer = yield* read(route, body);
      const classified = classifyAnswer(route, answer);
      if (classified.outcome === Outcome.Undeclared) {
        tally.undeclared += 1;
      }
      const catchingUp = isCatchingUp(route, answer);
      if (classified.outcome !== Outcome.Unavailable && classified.outcome !== Outcome.NoAnswer && !catchingUp) {
        return { answer, classified };
      }
      if (catchingUp) {
        tally.catchingUp += 1;
      } else if (classified.outcome === Outcome.Unavailable) {
        tally.unavailable += 1;
      } else {
        tally.lost += 1;
      }
      const waited = (yield* Clock.currentTimeMillis) - started;
      if (waited + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(timeout)) {
        return { answer, classified };
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

/** A word no record of this run or the Demo carries: `nula` never starts a run marker (`alfa`, `omega`). */
export const noResultsWord = (token: string) => `nula${token}`;

const BLANK = '   ';
const questionFor = (route: GuestRoute, query: string, locale: string = STOREFRONT_LOCALE): JsonBody =>
  route === 'suggestions' ? { locale, query } : { limit: 24, locale, query };

interface OutcomeCase {
  readonly body: JsonBody;
  readonly expected: GuestOutcome;
  readonly route: GuestRoute;
  readonly step: string;
  readonly want: string;
}

/** The blank, invalid and no-results questions of each route, with the one outcome each must have. */
export const outcomeCases = (token: string): readonly OutcomeCase[] =>
  GUEST_ROUTES.flatMap((route): OutcomeCase[] => [
    {
      body: questionFor(route, BLANK),
      expected: Outcome.EmptyQuery,
      route,
      step: `blank question on ${route} answers empty_query`,
      want: 'HTTP 200 with state empty_query, not results, an empty page or a refusal',
    },
    {
      // `cs_CZ` is no BCP 47 language tag: the contract refuses it.
      body: questionFor(route, noResultsWord(token), 'cs_CZ'),
      expected: Outcome.Invalid,
      route,
      step: `invalid language tag on ${route} is refused as invalid input`,
      want: 'HTTP 400 problem (REQUEST_INVALID or the codec paths), never an empty page or unavailability',
    },
    {
      body: questionFor(route, noResultsWord(token)),
      expected: Outcome.NoResults,
      route,
      step: `a word nothing carries has no results on ${route}`,
      want: 'HTTP 200, a complete answer with no hit and an explicit zero total, not unavailable',
    },
  ]);

/** Every 5xx a suite saw must be a declared unavailability; a lost answer is a fault of its own. */
export const recordAvailability = (suite: string, tally: AvailabilityTally) => {
  const step = `${suite}: Search unavailable answers are declared`;
  const fields = {
    catchingUp: tally.catchingUp,
    lost: tally.lost,
    unavailable: tally.unavailable,
    undeclared: tally.undeclared,
  };
  if (tally.undeclared > 0 || tally.lost > 0) {
    return record(
      check(PHASE, step, 'FAIL', {
        expected: 'every 5xx a declared retryable 503/504 problem and every question answered',
        fields,
      }),
    );
  }
  return record(
    check(PHASE, step, tally.unavailable > 0 ? 'PASS' : 'BLOCKED', {
      expected: 'a declared 503 during the run; DEV stayed available, so only the no-results side was observed',
      fields,
    }),
  );
};

/**
 * Blank query, invalid input and a real "no results", each told apart from Search unavailable (#1625). Then whether
 * every unavailable answer seen meanwhile was a declared, retryable problem rather than an empty page.
 */
export const runOutcomeChecks = (read: GuestRead, token: string, timeout: Duration.Duration) =>
  Effect.gen(function* outcomes() {
    const tally = newTally();
    for (const { body, expected, route, step, want } of outcomeCases(token)) {
      const { answer, classified } = yield* readAnswered(read, route, body, timeout, tally);
      yield* record(
        check(PHASE, step, classified.outcome === expected ? 'PASS' : 'FAIL', {
          expected: want,
          fields: { ...classified.fields, outcome: classified.outcome, route },
          ...httpStatusField(answer.status),
        }),
      );
    }
    yield* recordAvailability('blank, invalid and no-results questions', tally);
  });
