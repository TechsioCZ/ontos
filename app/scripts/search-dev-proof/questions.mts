import { Effect } from 'effect';
import type { Duration } from 'effect';

import { disclosedField, disclosedMembers } from './disclosure.mts';
import { httpStatusField } from './http.mts';
import type { JsonBody } from './http.mts';
import { GUEST_ROUTES, Outcome, newTally, noResultsWord, readAnswered, recordAvailability } from './outcomes.mts';
import type { GuestOutcome, GuestRead, GuestRoute } from './outcomes.mts';
import { check, record } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';

/*
 * The edges of a Guest question on every route (#1642): text that is only whitespace of any kind asks nothing, text
 * the contract cannot hold (longer than 200 characters, a NUL, an unpaired surrogate) is refused whole and never cut
 * down to something searchable, and the longest question the contract allows that nothing carries is an honest,
 * complete "no results". Each answer must also disclose nothing beyond its status (#1630). The blank, invalid
 * language and plain no-results questions are `outcomes.mts`; these are the bounds around them.
 */

const PHASE = 'storefront';

/** The longest query text the storefront contract accepts (`search.ts`); one more character is refused. */
export const QUERY_MAXIMUM = 200;

/** Whitespace a visitor can type that is no question: tab, line feed, no-break space and ideographic space. */
export const OTHER_WHITESPACE = '\t\n\u00A0\u3000';

/**
 * A question of exactly `length` characters made only of words that start with the run's no-results word, so no
 * fragment of it can match by prefix. The last word takes the remainder; every word stays far below Core's token
 * bound, so the question is searchable rather than refused as unrepresentable.
 */
export const wordsOfLength = (token: string, length: number): string => {
  const word = noResultsWord(token);
  const count = Math.max(1, Math.floor((length + 1) / (word.length + 1)));
  const words = Array.from({ length: count }, () => word);
  const padding = length - (count * (word.length + 1) - 1);
  words[count - 1] = `${word}${'z'.repeat(Math.max(0, padding))}`;
  return words.join(' ').slice(0, length);
};

interface BoundCase {
  readonly expected: GuestOutcome;
  readonly query: string;
  readonly route: GuestRoute;
  readonly step: string;
  readonly want: string;
}

const questionFor = (route: GuestRoute, query: string): JsonBody =>
  route === 'suggestions' ? { locale: STOREFRONT_LOCALE, query } : { limit: 24, locale: STOREFRONT_LOCALE, query };

const REFUSED = 'HTTP 400 problem (REQUEST_INVALID or the codec paths), never a cut question, an empty page or a 503';

/** The whitespace, overlong, NUL, unpaired-surrogate and longest-legal questions of each route. */
export const boundCases = (token: string): readonly BoundCase[] => {
  const word = noResultsWord(token);
  return GUEST_ROUTES.flatMap((route): BoundCase[] => [
    {
      expected: Outcome.EmptyQuery,
      query: OTHER_WHITESPACE,
      route,
      step: `whitespace-only question (tab, newline, no-break, ideographic) on ${route} answers empty_query`,
      want: 'HTTP 200 with state empty_query: no catalog browse, no "nothing found", no refusal',
    },
    {
      expected: Outcome.Invalid,
      query: wordsOfLength(token, QUERY_MAXIMUM + 1),
      route,
      step: `overlong question (${String(QUERY_MAXIMUM + 1)} characters) on ${route} is refused, never cut`,
      want: REFUSED,
    },
    {
      expected: Outcome.Invalid,
      query: `${word}\u0000`,
      route,
      step: `question with a NUL character on ${route} is refused`,
      want: REFUSED,
    },
    {
      expected: Outcome.Invalid,
      query: `${word}\uD800`,
      route,
      step: `question with an unpaired surrogate on ${route} is refused`,
      want: REFUSED,
    },
    {
      expected: Outcome.NoResults,
      query: wordsOfLength(token, QUERY_MAXIMUM),
      route,
      step: `longest legal question (${String(QUERY_MAXIMUM)} characters) nothing carries has no results on ${route}`,
      want: 'HTTP 200, a complete answer with no hit and an explicit zero total; not refused, not unavailable',
    },
  ]);
};

/**
 * Asks every bound question of every route once (a declared 503 is waited out to the bound like the other suites, and
 * counted). A question passes only with its own outcome and an answer that discloses nothing beyond its status.
 */
export const runQuestionBoundChecks = (read: GuestRead, token: string, timeout: Duration.Duration) =>
  Effect.gen(function* questionBounds() {
    const tally = newTally();
    for (const { expected, query, route, step, want } of boundCases(token)) {
      const { answer, classified } = yield* readAnswered(read, route, questionFor(route, query), timeout, tally);
      const disclosed = disclosedMembers(answer);
      yield* record(
        check(PHASE, step, classified.outcome === expected && disclosed.length === 0 ? 'PASS' : 'FAIL', {
          expected: `${want}; no internal metadata, and no result members in a problem`,
          fields: {
            ...classified.fields,
            characters: query.length,
            disclosed: disclosedField(disclosed),
            outcome: classified.outcome,
            route,
          },
          ...httpStatusField(answer.status),
        }),
      );
    }
    yield* recordAvailability('whitespace, overlong, NUL, surrogate and longest questions', tally);
  });
