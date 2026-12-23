import type { D24Result } from '@app/storefront-foundation/d24';
import {
  OwnerConfigurationError,
  OwnerResponseMismatchError,
  OwnerUnavailableError,
} from '@app/storefront-foundation/resolution';
import { expect, it } from 'effect-rstest';
import { Option, Redacted } from 'effect';

import { audienceOf } from '../../src/bff/search-audience.ts';
import type { AnsweredSeat, SearchSeat } from '../../src/bff/search-questions.ts';
import { answerOfResult, refusalOfFailure, searchPayloadOf, seatOf } from '../../src/bff/search-questions.ts';
import type { SearchAudience, SearchIdentity, SearchQuestion } from '../../src/search/search-wire.ts';

const session = Option.some(Redacted.make('session-value-1'));
const guestAudience: SearchAudience = {
  company: Option.none<string>(),
  market: Option.none<string>(),
  signedIn: false,
};
const company = '3f7a2e4c-1b2d-4c3e-8a9f-0b1c2d3e4f5a';
const b2bAudience: SearchAudience = { company: Option.some(company), market: Option.some('cs-CZ'), signedIn: true };

const answered = (seat: SearchSeat): AnsweredSeat => {
  if (seat.outcome === 'REFUSED') {
    throw new Error(`the seat is refused: ${seat.reason}`);
  }
  return seat;
};

const suggestions: SearchQuestion = { kind: 'suggestions', language: 'cs-CZ', query: 'klad' };
const full: SearchQuestion = { kind: 'full', language: 'cs-CZ', query: 'kladivo' };
const list: SearchQuestion = {
  cursor: 'cursor-1',
  filters: {},
  kind: 'list',
  language: 'cs-CZ',
  query: 'kladivo',
  sort: 'TITLE_ASC',
};

it('B2C refuses a session without a verified profile', () => {
  expect(seatOf('B2C', b2bAudience, session)).toEqual({ outcome: 'REFUSED', reason: 'ACCESS_DENIED' });
});

it('B2B without a session asks the visitor to sign in', () => {
  expect(seatOf('B2B', b2bAudience, Option.none())).toEqual({
    outcome: 'REFUSED',
    reason: 'SIGN_IN_REQUIRED',
  });
});

it('B2B without a company says the company is required', () => {
  expect(seatOf('B2B', { ...b2bAudience, company: Option.none<string>() }, session)).toEqual({
    outcome: 'REFUSED',
    reason: 'COMPANY_REQUIRED',
  });
});

it('B2B without a Market cookie or a configured Market says the Market is required', () => {
  expect(seatOf('B2B', { ...b2bAudience, market: Option.none<string>() }, session)).toEqual({
    outcome: 'REFUSED',
    reason: 'MARKET_REQUIRED',
  });
});

it('B2B with a session, a company and a Market asks for that company with that Market', () => {
  const seat = seatOf('B2B', b2bAudience, session);
  expect(seat).toEqual({
    b2b: { counterpartyId: company, marketId: 'cs-CZ' },
    outcome: 'COMPANY',
    session: Redacted.make('session-value-1'),
  });
});

it('B2B falls back to the configured Market only when the cookie names none', () => {
  const seat = seatOf('B2B', { ...b2bAudience, market: Option.none<string>() }, session, 'sk-SK');
  expect(answered(seat)).toEqual({
    b2b: { counterpartyId: company, marketId: 'sk-SK' },
    outcome: 'COMPANY',
    session: Redacted.make('session-value-1'),
  });
});

it('the list payload asks for facets, states the sort and cursor, and omits empty filters', () => {
  const payload = searchPayloadOf(list, answered(seatOf('B2C', guestAudience, Option.none())));
  expect(payload).toEqual({
    cursor: 'cursor-1',
    facets: true,
    locale: 'cs-CZ',
    query: 'kladivo',
    sort: 'TITLE_ASC',
  });
  expect('filters' in payload).toBe(false);
});

it('the list payload carries b2b for the signed-in company', () => {
  const payload = searchPayloadOf(list, answered(seatOf('B2B', b2bAudience, session)));
  expect(payload).toEqual({
    b2b: { counterpartyId: company, marketId: 'cs-CZ' },
    cursor: 'cursor-1',
    facets: true,
    locale: 'cs-CZ',
    query: 'kladivo',
    sort: 'TITLE_ASC',
  });
});

it('a suggestions payload sets no limit and no b2b for a Guest', () => {
  const payload = searchPayloadOf(suggestions, answered(seatOf('B2C', guestAudience, Option.none())));
  expect(payload).toEqual({ locale: 'cs-CZ', query: 'klad' });
  expect('limit' in payload).toBe(false);
  expect('b2b' in payload).toBe(false);
});

it('the full payload asks the query in its language only', () => {
  expect(searchPayloadOf(full, answered(seatOf('B2C', guestAudience, Option.none())))).toEqual({
    locale: 'cs-CZ',
    query: 'kladivo',
  });
});

it('a request the owner calls invalid is REQUEST_INVALID', () => {
  expect(
    refusalOfFailure('search.list', new OwnerConfigurationError({ ownerCode: 'REQUEST_INVALID', reason: 'x' })),
  ).toBe('REQUEST_INVALID');
  expect(
    refusalOfFailure('search.list', new OwnerConfigurationError({ ownerCode: 'REQUEST_TOO_LARGE', reason: 'x' })),
  ).toBe('REQUEST_TOO_LARGE');
});

it('only reports failures declared by the operation', () => {
  const restart = new OwnerResponseMismatchError({ ownerCode: 'SEARCH_RESTART_REQUIRED', reason: 'x', status: 409 });
  expect(refusalOfFailure('search.list', restart)).toBe('SEARCH_RESTART_REQUIRED');
  expect(refusalOfFailure('search.suggestions', restart)).toBe('SEARCH_REFUSED');
  expect(
    refusalOfFailure(
      'search.suggestions',
      new OwnerResponseMismatchError({ ownerCode: 'PRODUCT_DATA_UNAVAILABLE', reason: 'x', status: 503 }),
    ),
  ).toBe('SEARCH_UNAVAILABLE');
  expect(
    refusalOfFailure('search.list', new OwnerUnavailableError({ ownerCode: 'PRODUCT_DATA_UNAVAILABLE', reason: 'x' })),
  ).toBe('PRODUCT_DATA_UNAVAILABLE');
});

it('a denied profile is ACCESS_DENIED', () => {
  expect(
    refusalOfFailure('search.list', new OwnerConfigurationError({ ownerCode: 'PROFILE_ACCESS_DENIED', reason: 'x' })),
  ).toBe('ACCESS_DENIED');
});

// #1647: whether trying again can help, and whether it is the question, the session or the shop.
for (const [ownerCode, status, reason] of [
  ['AUTHORIZATION_UNAVAILABLE', 503, 'SEARCH_UNAVAILABLE'],
  ['CUSTOMER_DATA_UNAVAILABLE', 503, 'SEARCH_UNAVAILABLE'],
  ['OWNER_SERVICE_TIMEOUT', 504, 'SEARCH_UNAVAILABLE'],
  ['STOREFRONT_CONFIGURATION_UNAVAILABLE', 503, 'SEARCH_UNAVAILABLE'],
  ['REQUEST_LIMIT_EXCEEDED', 429, 'SEARCH_UNAVAILABLE'],
  ['INTERNAL_ERROR', 500, 'SEARCH_UNAVAILABLE'],
  ['ORIGIN_NOT_ALLOWED', 403, 'SEARCH_UNAVAILABLE'],
  ['STOREFRONT_AUTHENTICATION_FAILED', 401, 'SEARCH_UNAVAILABLE'],
  ['STOREFRONT_CHANNEL_FORBIDDEN', 403, 'SEARCH_UNAVAILABLE'],
  ['STOREFRONT_NOT_CURRENT', 403, 'SEARCH_UNAVAILABLE'],
  ['STOREFRONT_NOT_PERMITTED', 403, 'SEARCH_UNAVAILABLE'],
  ['PROFILE_RECONCILIATION_REQUIRED', 409, 'SEARCH_REFUSED'],
  ['CUSTOMER_SESSION_REQUIRED', 401, 'SEARCH_REFUSED'],
] as const) {
  it(`a declared ${ownerCode} answers ${reason} on every surface`, () => {
    for (const operation of ['search.full', 'search.list', 'search.suggestions'] as const) {
      expect(refusalOfFailure(operation, new OwnerUnavailableError({ ownerCode, reason: 'x', status }))).toBe(reason);
    }
  });
}

const failed = (fields: { readonly ownerCode?: string; readonly status?: number }) =>
  refusalOfFailure('search.list', new OwnerResponseMismatchError({ ...fields, reason: 'x' }));

it('an undeclared answer is refused only when its status is a 4xx', () => {
  expect(failed({ ownerCode: 'SOMETHING_ELSE', status: 400 })).toBe('SEARCH_REFUSED');
  expect(failed({ status: 422 })).toBe('SEARCH_REFUSED');
  expect(failed({ ownerCode: 'SOMETHING_ELSE', status: 502 })).toBe('SEARCH_UNAVAILABLE');
  expect(failed({ status: 500 })).toBe('SEARCH_UNAVAILABLE');
  expect(failed({ status: 200 })).toBe('SEARCH_UNAVAILABLE');
  expect(refusalOfFailure('search.list', new OwnerUnavailableError({ reason: 'x' }))).toBe('SEARCH_UNAVAILABLE');
});

const listIdentity: SearchIdentity = {
  audience: guestAudience,
  question: { filters: {}, kind: 'list', language: 'cs-CZ', query: 'kladivo', sort: 'RELEVANCE' },
};

it('an answered list result is passed on untouched under the identity asked', () => {
  const result: D24Result<{ readonly state: 'empty_query' }> = {
    outcome: 'ANSWER',
    value: { state: 'empty_query' },
  };
  expect(answerOfResult(listIdentity, result)).toEqual({
    answer: { state: 'empty_query' },
    identity: listIdentity,
    kind: 'list',
    outcome: 'ANSWER',
  });
});

it('a refused session is SIGN_IN_REQUIRED and an owner refusal is ACCESS_DENIED', () => {
  const sessionRefused: D24Result<{ readonly state: 'empty_query' }> = {
    code: 'CUSTOMER_SESSION_REQUIRED',
    outcome: 'SESSION_REFUSED',
  };
  expect(answerOfResult(listIdentity, sessionRefused)).toEqual({
    identity: listIdentity,
    outcome: 'REFUSED',
    reason: 'SIGN_IN_REQUIRED',
  });
  const ownerRefused: D24Result<{ readonly state: 'empty_query' }> = {
    outcome: 'REFUSED',
    refusal: { outcome: 'FORBIDDEN' },
  };
  expect(answerOfResult(listIdentity, ownerRefused)).toEqual({
    identity: listIdentity,
    outcome: 'REFUSED',
    reason: 'ACCESS_DENIED',
  });
});

it('the audience reads the same cookies the guard does', () => {
  const audience = audienceOf(
    new Headers({
      cookie: `ontos-company=${company}; ontos-market=cs-CZ:5c8e1d2f-3a4b-4c5d-9e6f-1a2b3c4d5e6f`,
    }),
  );
  expect(answered(seatOf('B2B', audience, session))).toEqual({
    b2b: { counterpartyId: company, marketId: 'cs-CZ' },
    outcome: 'COMPANY',
    session: Redacted.make('session-value-1'),
  });
});
it('asks stock only for guest listings with a market and preserves the cursor', () => {
  const guest = answered(seatOf('B2C', guestAudience, Option.none(), 'sk-SK'));
  const business = answered(seatOf('B2B', b2bAudience, session));
  expect(searchPayloadOf(list, guest)).toMatchObject({ stock: { marketId: 'sk-SK' } });
  expect(searchPayloadOf(full, guest)).not.toHaveProperty('stock');
  for (const question of [list, full]) {
    expect(searchPayloadOf(question, business)).not.toHaveProperty('stock');
  }
  expect(searchPayloadOf(suggestions, guest)).not.toHaveProperty('stock');
  expect(searchPayloadOf({ ...list, filters: { stock: { inStock: true } } }, guest)).toHaveProperty(
    'cursor',
    list.cursor,
  );
});
it('omits sort from the API payload for the storefront default', () => {
  expect(
    searchPayloadOf(
      { filters: {}, kind: 'list', language: 'cs', query: 'a' },
      answered(seatOf('B2C', guestAudience, Option.none())),
    ),
  ).not.toHaveProperty('sort');
});

it('sends category browse to Listing without an empty text query', () => {
  const filters = { categoryIds: ['3f7a2e4c-1b2d-4c3e-8a9f-0b1c2d3e4f5a'] };
  expect(
    searchPayloadOf<'list'>({ filters, kind: 'list', language: 'cs-CZ', query: '' }, { outcome: 'GUEST' }),
  ).toEqual({ facets: true, filters, locale: 'cs-CZ' });
});
