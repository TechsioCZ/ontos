/**
 * Pure mappings from Commerce Search's answers to public codes. A refused read states its status and problem type only,
 * never a reason, so the edge decides by status; the one refusal Search types is Customer Context's denial of the
 * selected Retail profile. A result Search did not answer or could not verify is discarded whole by Search, so nothing
 * it did not answer is ever an empty result.
 */
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontFullSearchResponse } from '@app/commerce-search-contracts/domain/storefront-search';
import { StorefrontProductSearchDomainPolicyProblemSchema } from '@app/commerce-search-contracts/storefront-product-search';
import { StorefrontSearchDomainPolicyProblemSchema } from '@app/commerce-search-contracts/storefront-search';
import { StorefrontSearchSuggestionsDomainPolicyProblemSchema } from '@app/commerce-search-contracts/storefront-search-suggestions';
import { DateTime, Option, Schema } from 'effect';
import { HttpClientError } from 'effect/http';

import type { OwnerCause } from './owner-outcome-mapping.ts';

const isStatusProblem = Schema.is(Schema.Struct({ status: Schema.Number }));

/** Search did not answer, or answered what this edge cannot state: retryable, never an empty result. */
export const searchUnavailable: StorefrontProblemCause = { code: 'SEARCH_UNAVAILABLE' };
const throttled: StorefrontProblemCause = { code: 'REQUEST_LIMIT_EXCEEDED' };

/** 400 refuses the question itself and 403 means the storefront may not search: the declared problems of Search. */
const declaredCauses = new Map<number, StorefrontProblemCause>([
  [400, { code: 'REQUEST_INVALID' }],
  [403, { code: 'STOREFRONT_NOT_PERMITTED' }],
]);

const profileAccessDenied: StorefrontProblemCause = { code: 'PROFILE_ACCESS_DENIED' };

/**
 * For a business buyer, Search re-admits the company selection through Customer Context on every request: its 403 is
 * that selection refused or revoked since the proof was issued, never a storefront that may not search.
 */
const buyerCauses = new Map<number, StorefrontProblemCause>([...declaredCauses, [403, profileAccessDenied]]);

/**
 * Search re-admits a Retail shopper's profile through Customer Context on every request and types that denial: the
 * profile revoked since the proof was issued, never granted or of another tenant, alike. Only it is the shopper's; a
 * 403 on a Retail question stays the storefront's, which may not search.
 */
const isSelectionDenied = Schema.is(
  Schema.Union([
    StorefrontProductSearchDomainPolicyProblemSchema,
    StorefrontSearchDomainPolicyProblemSchema,
    StorefrontSearchSuggestionsDomainPolicyProblemSchema,
  ]),
);

/** The declared outage of Search: the one refusal whose stated delay a storefront waits. */
const DECLARED_OUTAGE_STATUS = 503;

/** What Search's HTTP answer stated beyond its body, which the published clients do not keep, and when it arrived. */
export interface SearchAnswerHeaders {
  readonly nowMillis: number;
  /** The `Retry-After` of the answer, as sent. */
  readonly retryAfter: string | null;
}

const shortWeekDays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const longWeekDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The three HTTP-date formats a recipient accepts (RFC 9110, 5.6.7): IMF-fixdate, RFC 850 and asctime. */
const httpDateFormats = [
  {
    pattern:
      /^(?<weekDay>[A-Z][a-z]{2}), (?<day>\d{2}) (?<month>[A-Z][a-z]{2}) (?<year>\d{4}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/u,
    weekDays: shortWeekDays,
  },
  {
    pattern:
      /^(?<weekDay>[A-Z][a-z]{5,8}), (?<day>\d{2})-(?<month>[A-Z][a-z]{2})-(?<year>\d{2}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/u,
    weekDays: longWeekDays,
  },
  {
    pattern:
      /^(?<weekDay>[A-Z][a-z]{2}) (?<month>[A-Z][a-z]{2}) {1,2}(?<day>\d{1,2}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) (?<year>\d{4})$/u,
    weekDays: shortWeekDays,
  },
] as const;

const decodeDateParts = Schema.decodeUnknownOption(
  Schema.Struct({
    day: Schema.String,
    hour: Schema.String,
    minute: Schema.String,
    month: Schema.String,
    second: Schema.String,
    weekDay: Schema.String,
    year: Schema.String,
  }),
);

/** A two-digit RFC 850 year more than 50 years ahead is the latest past year with those digits (RFC 9110, 5.6.7). */
const fullYear = (year: string, nowYear: number) => {
  if (year.length !== 2) {
    return Number(year);
  }
  const candidate = nowYear - (nowYear % 100) + Number(year);
  return candidate > nowYear + 50 ? candidate - 100 : candidate;
};

/** The instant of an HTTP date whose every part, weekday included, names one actual UTC second. */
const httpDateMillis = (stated: string, now: DateTime.Utc): Option.Option<number> =>
  Option.firstSomeOf(
    httpDateFormats.map(({ pattern, weekDays }) =>
      decodeDateParts(pattern.exec(stated)?.groups).pipe(
        Option.flatMap((parts) => {
          const named = {
            day: Number(parts.day),
            hour: Number(parts.hour),
            millisecond: 0,
            minute: Number(parts.minute),
            month: months.indexOf(parts.month) + 1,
            second: Number(parts.second),
            year: fullYear(parts.year, DateTime.getPartUtc(now, 'year')),
          };
          const weekDay = weekDays.indexOf(parts.weekDay);
          return DateTime.make(named).pipe(
            Option.filter((instant) => {
              const actual = DateTime.toPartsUtc(instant);
              return (
                actual.day === named.day &&
                actual.hour === named.hour &&
                actual.minute === named.minute &&
                actual.month === named.month &&
                actual.second === named.second &&
                actual.weekDay === weekDay &&
                actual.year === named.year
              );
            }),
            Option.map(DateTime.toEpochMillis),
          );
        }),
      ),
    ),
  );

const delaySeconds = /^\d+$/u;

/**
 * The delay a valid `Retry-After` states, in whole seconds of at least one, the delay this edge answers: delay seconds,
 * leading zeros included, or an HTTP date counted from when the answer arrived. Any other text states no delay, and
 * none is invented for it.
 */
export const statedDelaySeconds = (stated: string | null | undefined, nowMillis: number): number | undefined => {
  if (stated === null || stated === undefined) {
    return undefined;
  }
  if (delaySeconds.test(stated)) {
    const seconds = Number(stated);
    return Number.isSafeInteger(seconds) ? Math.max(1, seconds) : undefined;
  }
  return httpDateMillis(stated, DateTime.makeUnsafe(nowMillis)).pipe(
    Option.map((dateMillis) => Math.max(1, Math.ceil((dateMillis - nowMillis) / 1000))),
    Option.getOrUndefined,
  );
};

/** `cause`, with the delay the answer stated when it states a valid one. */
const withStatedDelay = (cause: StorefrontProblemCause, stated: string | null | undefined, nowMillis: number) => {
  const delay = statedDelaySeconds(stated, nowMillis);
  return delay === undefined ? cause : { ...cause, retryAfterSeconds: delay };
};

/**
 * A Search read that did not answer. A declared refusal keeps its meaning, an actual HTTP limit and Search's declared
 * outage keep the delay Search stated for them. Anything else, a transport failure and an answer this build cannot
 * decode included, is the retryable unavailability of Search, with no delay.
 *
 * An HTTP 429 of Search's endpoint or its ingress is declared by no published client, so it arrives as the client's
 * response error with the status of the actual response. A network failure has no response and an undecodable answer
 * another status, so neither is a limit.
 */
export const mapSearchReadFailure = <Failure>(
  failure: Failure,
  answered: SearchAnswerHeaders,
  audience: 'storefront' | 'buyer' = 'storefront',
): OwnerCause => {
  if (HttpClientError.isHttpClientError(failure) && failure.response?.status === 429) {
    return withStatedDelay(throttled, failure.response.headers['retry-after'], answered.nowMillis);
  }
  if (isSelectionDenied(failure)) {
    return profileAccessDenied;
  }
  if (!isStatusProblem(failure)) {
    return searchUnavailable;
  }
  if (failure.status === DECLARED_OUTAGE_STATUS) {
    return withStatedDelay(searchUnavailable, answered.retryAfter, answered.nowMillis);
  }
  return (audience === 'buyer' ? buyerCauses : declaredCauses).get(failure.status) ?? searchUnavailable;
};

/** A Product search and a Full Search answer the same states. */
type RefusedSearchState = Exclude<StorefrontFullSearchResponse['state'], 'empty_query' | 'results'>;

/**
 * The answer states of Search that answer no result and are not a 200 of this edge: a continuation that no longer
 * belongs to the serving result is the declared refusal, and the storefront starts again from the first page.
 */
export const searchStateRefusals = {
  restart_required: { code: 'SEARCH_RESTART_REQUIRED' },
} as const satisfies Record<RefusedSearchState, StorefrontProblemCause>;
