/**
 * The API question a browser question becomes, and the refusal a failure or an API refusal becomes (#1647 #1646). Only
 * the B2B channel sends a session; this application holds no Retail profile choice, so retail pricing is never asked and
 * no price is ever answered.
 */
import { DECLARED_CODES } from '@app/storefront-foundation/d24';
import type { D24Result } from '@app/storefront-foundation/d24';
import type { OwnerFactsError } from '@app/storefront-foundation/resolution';
import type {
  StorefrontProductSearchResponse,
  StorefrontSearchFilters,
  StorefrontSearchResponse,
  StorefrontSearchSort,
  StorefrontSearchSuggestionsResponse,
} from '@app/storefront-foundation/render/view';
import { Option, Schema } from 'effect';
import type { Redacted } from 'effect';

import type {
  SearchAnswer,
  SearchAudience,
  SearchIdentity,
  SearchQuestion,
  SearchRefusal,
} from '../search/search-wire.ts';

/** The company and Market a B2B ask proves on every request. */
export interface SearchCompany {
  readonly counterpartyId: string;
  readonly marketId: string;
}

/** Who the channel lets ask: a Guest, the signed-in company, or a refusal before the API is asked at all. */
export type SearchSeat =
  | { readonly marketId?: string; readonly outcome: 'GUEST' }
  | { readonly b2b: SearchCompany; readonly outcome: 'COMPANY'; readonly session: Redacted.Redacted }
  | { readonly outcome: 'REFUSED'; readonly reason: SearchRefusal };

export type AnsweredSeat = Extract<SearchSeat, { outcome: 'GUEST' | 'COMPANY' }>;

/**
 * The seat of a request. B2C is always a Guest: no session is sent and no retail field is asked, because the application
 * holds no Retail profile choice. B2B needs a session, the company it acts for and a Market, and says which is missing.
 */
export const seatOf = (
  channel: 'B2B' | 'B2C',
  audience: SearchAudience,
  session: Option.Option<Redacted.Redacted>,
  configuredMarketId?: string,
): SearchSeat => {
  const marketId = Option.getOrElse(audience.market, () => configuredMarketId);
  if (channel === 'B2C') {
    return marketId === undefined ? { outcome: 'GUEST' } : { marketId, outcome: 'GUEST' };
  }
  if (Option.isNone(session)) {
    return { outcome: 'REFUSED', reason: 'SIGN_IN_REQUIRED' };
  }
  if (Option.isNone(audience.company)) {
    return { outcome: 'REFUSED', reason: 'COMPANY_REQUIRED' };
  }
  if (marketId === undefined) {
    return { outcome: 'REFUSED', reason: 'MARKET_REQUIRED' };
  }
  return { b2b: { counterpartyId: audience.company.value, marketId }, outcome: 'COMPANY', session: session.value };
};

export interface SearchSuggestionsPayload {
  readonly b2b?: SearchCompany;
  readonly locale: string;
  readonly query: string;
}

interface StockRequest {
  readonly stock?: { readonly marketId: string };
}
export interface SearchFullPayload {
  readonly b2b?: SearchCompany;
  readonly locale: string;
  readonly query: string;
}

export interface SearchListPayload extends StockRequest {
  readonly b2b?: SearchCompany;
  readonly cursor?: string;
  readonly facets: true;
  readonly filters?: StorefrontSearchFilters;
  readonly locale: string;
  readonly query: string;
  readonly sort: StorefrontSearchSort;
}

export interface SearchPayloads {
  readonly full: SearchFullPayload;
  readonly list: SearchListPayload;
  readonly suggestions: SearchSuggestionsPayload;
}

const companyOf = (seat: AnsweredSeat): { readonly b2b?: SearchCompany } =>
  seat.outcome === 'COMPANY' ? { b2b: seat.b2b } : {};

const hasFilterKey = (filters: StorefrontSearchFilters): boolean => Object.keys(filters).length > 0;

/** One payload builder per kind of question, taking exactly that kind's question. */
type PayloadBuilders = {
  readonly [P in SearchQuestion['kind']]: (
    question: Extract<SearchQuestion, { readonly kind: P }>,
    seat: AnsweredSeat,
  ) => SearchPayloads[P];
};

const stockOf = (seat: AnsweredSeat): StockRequest =>
  seat.outcome === 'GUEST' && seat.marketId !== undefined ? { stock: { marketId: seat.marketId } } : {};

export const forbiddenListQuestion = (
  seat: AnsweredSeat,
  question: Extract<SearchQuestion, { readonly kind: 'list' }>,
): boolean =>
  question.filters.price !== undefined ||
  question.sort === 'PRICE_ASC' ||
  question.sort === 'PRICE_DESC' ||
  (question.filters.stock !== undefined && (question.cursor !== undefined || stockOf(seat).stock === undefined));

const payloadBuilders: PayloadBuilders = {
  full: (question, seat) => ({
    locale: question.language,
    query: question.query,
    ...companyOf(seat),
  }),
  list: (question, seat) => {
    const base = {
      ...stockOf(seat),
      facets: true as const,
      locale: question.language,
      query: question.query,
      sort: question.sort,
    };
    const filtered = hasFilterKey(question.filters) ? { ...base, filters: question.filters } : base;
    return question.cursor === undefined
      ? { ...filtered, ...companyOf(seat) }
      : { ...filtered, ...companyOf(seat), cursor: question.cursor };
  },
  suggestions: (question, seat) => ({ locale: question.language, query: question.query, ...companyOf(seat) }),
};

/**
 * The API body of a question. It never sets `limit`, so the API's own limits apply (5, 2 and 2 for suggestions); it adds
 * `b2b` only for the signed-in company.
 */
export const searchPayloadOf = <K extends SearchQuestion['kind']>(
  question: Extract<SearchQuestion, { readonly kind: K }>,
  seat: AnsweredSeat,
): SearchPayloads[K] => payloadBuilders[question.kind](question, seat);

const REFUSAL_CODES = Schema.Literals([
  'PRODUCT_DATA_UNAVAILABLE',
  'PROFILE_ACCESS_DENIED',
  'REQUEST_INVALID',
  'REQUEST_TOO_LARGE',
  'SEARCH_RESTART_REQUIRED',
]);
const decodeRefusalCode = Schema.decodeUnknownOption(REFUSAL_CODES);

/** The refusal each known owner code becomes. */
const REFUSAL_OF_CODE = {
  PRODUCT_DATA_UNAVAILABLE: 'PRODUCT_DATA_UNAVAILABLE',
  PROFILE_ACCESS_DENIED: 'ACCESS_DENIED',
  REQUEST_INVALID: 'REQUEST_INVALID',
  REQUEST_TOO_LARGE: 'REQUEST_TOO_LARGE',
  SEARCH_RESTART_REQUIRED: 'SEARCH_RESTART_REQUIRED',
} as const satisfies Record<typeof REFUSAL_CODES.Type, SearchRefusal>;

/** The refusal an owner code names, or `SEARCH_UNAVAILABLE` when the code is not one this application knows. */
const refusalOfCode = (code: string): SearchRefusal => {
  const known = decodeRefusalCode(code);
  return Option.isNone(known) ? 'SEARCH_UNAVAILABLE' : REFUSAL_OF_CODE[known.value];
};

/** Why a failed ask could not be answered. A failure is never shown as zero hits. */
export const refusalOfFailure = (
  operation: `search.${SearchQuestion['kind']}`,
  error: OwnerFactsError,
): SearchRefusal =>
  error.ownerCode === undefined || DECLARED_CODES.get(operation)?.has(error.ownerCode) !== true
    ? 'SEARCH_UNAVAILABLE'
    : refusalOfCode(error.ownerCode);

interface AnswerBody {
  readonly full: StorefrontSearchResponse;
  readonly list: StorefrontProductSearchResponse;
  readonly suggestions: StorefrontSearchSuggestionsResponse;
}

/** One builder per kind of question, answering exactly that kind's identity. */
type AnswerBuilders = {
  readonly [P in SearchQuestion['kind']]: (
    answer: AnswerBody[P],
    identity: SearchIdentity,
  ) => Extract<SearchAnswer, { readonly kind: P }>;
};

const answerBuilders: AnswerBuilders = {
  full: (answer, identity) => ({ answer, identity, kind: 'full', outcome: 'ANSWER' }),
  list: (answer, identity) => ({ answer, identity, kind: 'list', outcome: 'ANSWER' }),
  suggestions: (answer, identity) => ({ answer, identity, kind: 'suggestions', outcome: 'ANSWER' }),
};

/**
 * The wire answer of a D24 result: an answer is passed on untouched under the identity asked, an owner refusal is
 * `ACCESS_DENIED` and a refused session is `SIGN_IN_REQUIRED`.
 */
export const answerOfResult = <K extends SearchQuestion['kind']>(
  identity: SearchIdentity & { readonly question: Extract<SearchQuestion, { readonly kind: K }> },
  result: D24Result<AnswerBody[K]>,
): SearchAnswer =>
  result.outcome === 'ANSWER'
    ? answerBuilders[identity.question.kind](result.value, identity)
    : {
        identity,
        outcome: 'REFUSED',
        reason: result.outcome === 'SESSION_REFUSED' ? 'SIGN_IN_REQUIRED' : 'ACCESS_DENIED',
      };
