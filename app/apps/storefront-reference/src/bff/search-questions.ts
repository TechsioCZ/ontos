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
import { Option } from 'effect';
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

interface RetailSelection {
  readonly marketId: string;
  readonly retailProfileId: string;
}
export type SearchSeat =
  | { readonly marketId?: string; readonly outcome: 'GUEST' }
  | { readonly outcome: 'RETAIL'; readonly retail: RetailSelection; readonly session: Redacted.Redacted }
  | { readonly b2b: SearchCompany; readonly outcome: 'COMPANY'; readonly session: Redacted.Redacted }
  | { readonly outcome: 'REFUSED'; readonly reason: SearchRefusal };

export type AnsweredSeat = Extract<SearchSeat, { outcome: 'GUEST' | 'COMPANY' | 'RETAIL' }>;

/** Only the current request's me.read may supply a Retail profile. */
export const seatOf = (
  channel: 'B2B' | 'B2C',
  audience: SearchAudience,
  session: Option.Option<Redacted.Redacted>,
  configuredMarketId?: string,
  retailProfileId?: string,
): SearchSeat => {
  const marketId = Option.getOrElse(audience.market, () => configuredMarketId);
  if (channel === 'B2C' && Option.isNone(session)) {
    return marketId === undefined ? { outcome: 'GUEST' } : { marketId, outcome: 'GUEST' };
  }
  if (Option.isNone(session)) {
    return { outcome: 'REFUSED', reason: 'SIGN_IN_REQUIRED' };
  }
  if (channel === 'B2C') {
    if (marketId === undefined) {
      return { outcome: 'REFUSED', reason: 'MARKET_REQUIRED' };
    }
    return retailProfileId === undefined
      ? { outcome: 'REFUSED', reason: 'ACCESS_DENIED' }
      : { outcome: 'RETAIL', retail: { marketId, retailProfileId }, session: session.value };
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
  readonly retail?: RetailSelection;
}

interface StockRequest {
  readonly stock?: { readonly marketId: string };
}
export interface SearchFullPayload {
  readonly b2b?: SearchCompany;
  readonly locale: string;
  readonly query: string;
  readonly retail?: RetailSelection;
}

export interface SearchListPayload extends StockRequest {
  readonly b2b?: SearchCompany;
  readonly cursor?: string;
  readonly facets: true;
  readonly filters?: StorefrontSearchFilters;
  readonly locale: string;
  readonly query?: string;
  readonly retail?: RetailSelection & { readonly pricing?: 'one_unit' };
  readonly sort?: StorefrontSearchSort;
}

export interface SearchPayloads {
  readonly full: SearchFullPayload;
  readonly list: SearchListPayload;
  readonly suggestions: SearchSuggestionsPayload;
}

const selectionOf = (seat: AnsweredSeat, priced = false) => {
  if (seat.outcome === 'COMPANY') {
    return { b2b: seat.b2b };
  }
  if (seat.outcome === 'RETAIL') {
    return { retail: priced ? { ...seat.retail, pricing: 'one_unit' as const } : seat.retail };
  }
  return {};
};

const hasFilterKey = (filters: StorefrontSearchFilters): boolean => Object.keys(filters).length > 0;

/** One payload builder per kind of question, taking exactly that kind's question. */
type PayloadBuilders = {
  readonly [P in SearchQuestion['kind']]: (
    question: Extract<SearchQuestion, { readonly kind: P }>,
    seat: AnsweredSeat,
  ) => SearchPayloads[P];
};

const stockOf = (seat: AnsweredSeat): StockRequest => {
  if (seat.outcome === 'RETAIL') {
    return { stock: { marketId: seat.retail.marketId } };
  }
  return seat.outcome === 'GUEST' && seat.marketId !== undefined ? { stock: { marketId: seat.marketId } } : {};
};

export const forbiddenListQuestion = (
  seat: AnsweredSeat,
  question: Extract<SearchQuestion, { readonly kind: 'list' }>,
): boolean =>
  ((seat.outcome !== 'RETAIL' || question.cursor !== undefined) &&
    (question.filters.price !== undefined || question.sort === 'PRICE_ASC' || question.sort === 'PRICE_DESC')) ||
  (question.filters.stock !== undefined && (question.cursor !== undefined || stockOf(seat).stock === undefined));

const payloadBuilders: PayloadBuilders = {
  full: (question, seat) => ({
    locale: question.language,
    query: question.query,
    ...selectionOf(seat),
  }),
  list: (question, seat) => {
    const browse = {
      ...stockOf(seat),
      facets: true as const,
      locale: question.language,
    };
    const base = question.query === '' ? browse : { ...browse, query: question.query };
    const ordered = question.sort === undefined ? base : { ...base, sort: question.sort };
    const filtered = hasFilterKey(question.filters) ? { ...ordered, filters: question.filters } : ordered;
    return question.cursor === undefined
      ? { ...filtered, ...selectionOf(seat, true) }
      : { ...filtered, ...selectionOf(seat), cursor: question.cursor };
  },
  suggestions: (question, seat) => ({ locale: question.language, query: question.query, ...selectionOf(seat) }),
};

/**
 * The API body of a question. It never sets `limit`, so the API's own limits apply (5, 2 and 2 for suggestions); it adds
 * `b2b` only for the signed-in company.
 */
export const searchPayloadOf = <K extends SearchQuestion['kind']>(
  question: Extract<SearchQuestion, { readonly kind: K }>,
  seat: AnsweredSeat,
): SearchPayloads[K] => payloadBuilders[question.kind](question, seat);

/**
 * What the customer is told for each code the operation declares. A problem of the customer's question has its own
 * text; an outage, a rate limit, a server error and every fault of the shop's own client or configuration is
 * `SEARCH_UNAVAILABLE`, because no other question would be answered either. Product outages keep their results wording.
 */
const reasons: ReadonlyMap<string, SearchRefusal> = new Map([
  ['AUTHORIZATION_UNAVAILABLE', 'SEARCH_UNAVAILABLE'],
  ['CUSTOMER_DATA_UNAVAILABLE', 'SEARCH_UNAVAILABLE'],
  ['INTERNAL_ERROR', 'SEARCH_UNAVAILABLE'],
  ['ORIGIN_NOT_ALLOWED', 'SEARCH_UNAVAILABLE'],
  ['OWNER_SERVICE_TIMEOUT', 'SEARCH_UNAVAILABLE'],
  ['PRODUCT_DATA_UNAVAILABLE', 'PRODUCT_DATA_UNAVAILABLE'],
  ['PROFILE_ACCESS_DENIED', 'ACCESS_DENIED'],
  ['REQUEST_INVALID', 'REQUEST_INVALID'],
  ['REQUEST_LIMIT_EXCEEDED', 'SEARCH_UNAVAILABLE'],
  ['REQUEST_TOO_LARGE', 'REQUEST_TOO_LARGE'],
  ['SEARCH_RESTART_REQUIRED', 'SEARCH_RESTART_REQUIRED'],
  ['SEARCH_UNAVAILABLE', 'SEARCH_UNAVAILABLE'],
  ['STOREFRONT_AUTHENTICATION_FAILED', 'SEARCH_UNAVAILABLE'],
  ['STOREFRONT_CHANNEL_FORBIDDEN', 'SEARCH_UNAVAILABLE'],
  ['STOREFRONT_CONFIGURATION_UNAVAILABLE', 'SEARCH_UNAVAILABLE'],
  ['STOREFRONT_NOT_CURRENT', 'SEARCH_UNAVAILABLE'],
  ['STOREFRONT_NOT_PERMITTED', 'SEARCH_UNAVAILABLE'],
]);

/**
 * Why a failed ask could not be answered. A declared code says it; any other `4xx` is a refusal of this question,
 * never an outage; any other answer, or none at all, is an outage. A failure is never shown as zero hits.
 */
export const refusalOfFailure = (
  operation: `search.${SearchQuestion['kind']}`,
  error: OwnerFactsError,
): SearchRefusal => {
  const { ownerCode, status } = error;
  const stated =
    ownerCode !== undefined && DECLARED_CODES.get(operation)?.has(ownerCode) === true
      ? reasons.get(ownerCode)
      : undefined;
  if (stated !== undefined) {
    return stated;
  }
  return status !== undefined && status >= 400 && status < 500 ? 'SEARCH_REFUSED' : 'SEARCH_UNAVAILABLE';
};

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
