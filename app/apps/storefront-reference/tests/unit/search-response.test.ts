import { withNewD24Page } from '@app/storefront-foundation/d24';
import { json, referenceApiRules } from '@app/storefront-foundation/testing';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { answerSearch, asksForSearch } from '../../src/bff/search-response.ts';
import { exemptionOf } from '../../src/bff/storefront-guard.ts';
import { SEARCH_MEDIA_TYPE } from '../../src/search/search-wire.ts';
import { storefrontWorld } from '../support/world.ts';

const company = '3f7a2e4c-1b2d-4c3e-8a9f-0b1c2d3e4f5a';
const session = '__Host-ontos-session=abcdefgh';
const question = { kind: 'suggestions', language: 'cs-CZ', query: 'klad' };
const groups = [
  { group: 'CONTENT', items: [] },
  { group: 'PRODUCTS', items: [] },
];
const url = 'https://shop.example.test/search';
const request = (cookie = '', body = JSON.stringify(question)) =>
  new Request(url, {
    body,
    headers: { accept: SEARCH_MEDIA_TYPE, 'content-type': 'application/json', cookie },
    method: 'POST',
  });
const run = Effect.fn('test.search')(function* run(
  req: Request,
  channel: 'B2B' | 'B2C' = 'B2C',
  reply = json(200, { groups, state: 'suggestions' }),
) {
  const world = storefrontWorld({ channel }, [
    [(s) => s.url.pathname.endsWith('/storefront/v1/search-suggestions'), reply],
    [(s) => s.url.pathname.endsWith('/storefront/v1/searches'), reply],
    [(s) => s.url.pathname.endsWith('/storefront/v1/product-searches'), reply],
    ...referenceApiRules,
  ]);
  const response = yield* answerSearch(req).pipe(withNewD24Page(3), Effect.provide(world.layer));
  const body: unknown = yield* Effect.promise(() => response.json());
  return { body, calls: world.network.seen.filter((s) => s.url.pathname.includes('search')), response };
});
it.effect('echoes the signed-in identity but asks as Guest on B2C', () =>
  Effect.gen(function* check() {
    const { body, calls, response } = yield* run(request(session));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain(SEARCH_MEDIA_TYPE);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body).toEqual({
      answer: { groups, state: 'suggestions' },
      identity: { audience: { company: null, market: null, signedIn: true }, question },
      kind: 'suggestions',
      outcome: 'ANSWER',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ locale: 'cs-CZ', query: 'klad' });
    expect(calls[0]?.headers['ontos-customer-session']).toBeUndefined();
  }),
);
it.effect('sends company and session on B2B', () =>
  Effect.gen(function* check() {
    const { calls } = yield* run(request(`${session}; ontos-company=${company}; ontos-market=cs-CZ:${company}`), 'B2B');
    expect(calls[0]?.headers['ontos-customer-session']).toBe('abcdefgh');
    expect(JSON.parse(calls[0]?.body ?? '')).toMatchObject({ b2b: { counterpartyId: company } });
  }),
);
it.effect('refuses unsupported languages and missing sessions before reading', () =>
  Effect.gen(function* check() {
    const invalid = yield* run(request('', JSON.stringify({ ...question, language: 'de-DE' })));
    const anonymous = yield* run(request(), 'B2B');
    expect(invalid.body).toMatchObject({ outcome: 'REFUSED', reason: 'REQUEST_INVALID' });
    expect(anonymous.body).toMatchObject({ outcome: 'REFUSED', reason: 'SIGN_IN_REQUIRED' });
    expect([...invalid.calls, ...anonymous.calls]).toEqual([]);
  }),
);
for (const [status, code, tag] of [
  [400, 'REQUEST_INVALID', 'StorefrontInvalidRequestProblem'],
  [413, 'REQUEST_TOO_LARGE', 'StorefrontRequestTooLargeProblem'],
  [503, 'SEARCH_UNAVAILABLE', 'StorefrontUnavailableProblem'],
] as const) {
  it.effect(`reports ${code}`, () =>
    Effect.gen(function* check() {
      const { body } = yield* run(
        request(),
        'B2C',
        json(status, {
          _tag: tag,
          code,
          correlationId: 'edge-correlation',
          detail: 'search',
          messageKey: 'storefront.search',
          severity: 'error',
          status,
          title: 'search',
          type: 'https://ontos.dev/problems/search',
          ...(status === 503 ? { retryable: true } : undefined),
        }),
      );
      expect(body).toMatchObject({ outcome: 'REFUSED', reason: code });
    }),
  );
}
it('recognizes only the search POST and reserves the path segment', () => {
  expect(asksForSearch(request())).toBe(true);
  expect(asksForSearch(new Request(url))).toBe(false);
  expect(
    asksForSearch(
      new Request(url, { headers: { accept: SEARCH_MEDIA_TYPE, 'content-type': 'text/plain' }, method: 'POST' }),
    ),
  ).toBe(false);
  expect(asksForSearch(new Request(`${url}ing`, { headers: request().headers, method: 'POST' }))).toBe(false);
  expect(exemptionOf({ reservedPaths: [] }, '/search')).toBe('RESERVED');
  expect(exemptionOf({ reservedPaths: [] }, '/searching')).toBe('NONE');
});
