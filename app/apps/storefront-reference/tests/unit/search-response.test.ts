import { withNewD24Page } from '@app/storefront-foundation/d24';
import { json, referenceApiRules } from '@app/storefront-foundation/testing';
import { Layer, Effect, Logger } from 'effect';
import { expect, it } from 'effect-rstest';
import { answerSearch, asksForSearch } from '../../src/bff/search-response.ts';
import { exemptionOf } from '../../src/bff/storefront-guard.ts';
import { SEARCH_MEDIA_TYPE } from '../../src/search/search-wire.ts';
import { storefrontWorld } from '../support/world.ts';

const company = '3f7a2e4c-1b2d-4c3e-8a9f-0b1c2d3e4f5a';
const session = '__Host-ontos-session=abcdefgh';
const retailCookie = `${session}; ontos-market=cs-CZ:${company}`;
const profileId = '93ae00b4-9c89-4453-a3aa-9b48ca21c023';
const active = { profileId, state: 'ACTIVE' };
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
  me = json(
    200,
    channel === 'B2B'
      ? { counterparties: [{ counterpartyId: company, permissions: [], profileId }] }
      : { retailProfiles: [active] },
  ),
) {
  const world = storefrontWorld({ channel }, [
    [(s) => s.url.pathname.endsWith('/storefront/v1/search-suggestions'), reply],
    [(s) => s.url.pathname.endsWith('/storefront/v1/searches'), reply],
    [(s) => s.url.pathname.endsWith('/storefront/v1/product-searches'), reply],
    [(s) => s.url.pathname.endsWith('/storefront/v1/me'), me],
    ...referenceApiRules,
  ]);
  const response = yield* answerSearch(req).pipe(
    withNewD24Page(3),
    Effect.provideContext(yield* Layer.build(world.layer)),
  );
  const body: unknown = yield* Effect.promise(() =>
    response.headers.get('content-type')?.includes(SEARCH_MEDIA_TYPE) === true ? response.json() : response.text(),
  );
  return {
    body,
    calls: world.network.seen.filter((s) => s.url.pathname.includes('search')),
    response,
    subjects: world.network.seen.filter((s) => s.url.pathname.endsWith('/me')),
  };
});
it.effect('after logout a Guest sends neither session nor profile', () =>
  Effect.gen(function* check() {
    const { body, calls, response } = yield* run(request());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain(SEARCH_MEDIA_TYPE);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body).toEqual({
      answer: { groups, state: 'suggestions' },
      identity: { audience: { company: null, market: null, signedIn: false }, question },
      kind: 'suggestions',
      outcome: 'ANSWER',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ locale: 'cs-CZ', query: 'klad' });
    expect(calls[0]?.headers['ontos-customer-session']).toBeUndefined();
  }),
);
it.effect('ignores an untrimmed Market cookie for a guest listing', () =>
  Effect.gen(function* check() {
    const asked = { ...question, filters: {}, kind: 'list', sort: 'RELEVANCE' };
    const { body, calls } = yield* run(
      request(`ontos-market=%20m1:${company}`, JSON.stringify(asked)),
      'B2C',
      json(200, { items: [], sort: 'RELEVANCE', state: 'results' }),
    );
    expect(body).toMatchObject({ identity: { audience: { market: null } }, outcome: 'ANSWER' });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]?.body ?? '')).not.toHaveProperty('stock');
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
    const noMarket = yield* run(
      request(
        '',
        JSON.stringify({ ...question, filters: { stock: { inStock: true } }, kind: 'list', sort: 'RELEVANCE' }),
      ),
    );
    expect(noMarket.body).toMatchObject({ outcome: 'REFUSED', reason: 'REQUEST_INVALID' });
    expect(noMarket.calls).toEqual([]);
    expect(invalid.body).toMatchObject({ outcome: 'REFUSED', reason: 'REQUEST_INVALID' });
    expect(anonymous.body).toMatchObject({ outcome: 'REFUSED', reason: 'SIGN_IN_REQUIRED' });
    expect([...invalid.calls, ...anonymous.calls]).toEqual([]);
  }),
);
// #1647: a refusal of the question keeps its text; an outage, a rate limit, a server or shop fault is unavailable.
for (const [status, code, tag, reason] of [
  [400, 'REQUEST_INVALID', 'StorefrontInvalidRequestProblem', 'REQUEST_INVALID'],
  [413, 'REQUEST_TOO_LARGE', 'StorefrontRequestTooLargeProblem', 'REQUEST_TOO_LARGE'],
  [409, 'PROFILE_RECONCILIATION_REQUIRED', 'StorefrontConflictProblem', 'SEARCH_REFUSED'],
  [503, 'SEARCH_UNAVAILABLE', 'StorefrontUnavailableProblem', 'SEARCH_UNAVAILABLE'],
  [429, 'REQUEST_LIMIT_EXCEEDED', 'StorefrontRetryableRateLimitedProblem', 'SEARCH_UNAVAILABLE'],
  [500, 'INTERNAL_ERROR', 'StorefrontInternalProblem', 'SEARCH_UNAVAILABLE'],
  [403, 'STOREFRONT_NOT_CURRENT', 'StorefrontForbiddenProblem', 'SEARCH_UNAVAILABLE'],
] as const) {
  it.effect(`reports ${code} as ${reason}`, () =>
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
          ...(status === 503 || status === 429 ? { retryable: true } : undefined),
        }),
      );
      expect(body).toMatchObject({ outcome: 'REFUSED', reason });
    }),
  );
}
for (const [asked, reason] of [
  [{ ...question, cursor: 'abc', filters: {}, kind: 'list', sort: 'RELEVANCE' }, 'SEARCH_RESTART_REQUIRED'],
  [question, 'SEARCH_REFUSED'],
] as const) {
  it.effect(`reports ${reason} for a restart conflict on ${asked.kind}`, () =>
    Effect.gen(function* check() {
      const { body } = yield* run(
        request('', JSON.stringify(asked)),
        'B2C',
        json(409, {
          _tag: 'StorefrontConflictProblem',
          code: 'SEARCH_RESTART_REQUIRED',
          correlationId: 'edge-correlation',
          detail: 'search',
          messageKey: 'storefront.search',
          severity: 'error',
          status: 409,
          title: 'search',
          type: 'https://ontos.dev/problems/search',
        }),
      );
      expect(body).toMatchObject({ outcome: 'REFUSED', reason });
    }),
  );
}
for (const asked of [
  question,
  { ...question, kind: 'full' },
  { ...question, filters: {}, kind: 'list', sort: 'RELEVANCE' },
]) {
  for (const [status, problem, reason] of [
    [400, { code: 'PRIVATE_CODE' }, 'SEARCH_REFUSED'],
    [422, {}, 'SEARCH_REFUSED'],
    [502, { code: 'PRIVATE_CODE' }, 'SEARCH_UNAVAILABLE'],
    [200, { code: 'PRIVATE_CODE' }, 'SEARCH_UNAVAILABLE'],
  ] as const) {
    it.effect(`${asked.kind} exposes only the reason for an unexpected ${status} answer`, () =>
      Effect.gen(function* check() {
        const { body, calls } = yield* run(
          request('', JSON.stringify(asked)),
          'B2C',
          json(status, { ...problem, correlationId: 'private trace', detail: 'private detail' }),
        );
        expect(calls).toHaveLength(1);
        expect(body).toEqual({
          identity: { audience: { company: null, market: null, signedIn: false }, question: asked },
          outcome: 'REFUSED',
          reason,
        });
      }),
    );
  }
}
it.effect('tells the operator why a search was refused, and the browser only the reason', () =>
  Effect.gen(function* check() {
    const records: unknown[] = [];
    const { body } = yield* run(
      request(),
      'B2C',
      json(403, {
        _tag: 'StorefrontForbiddenProblem',
        code: 'STOREFRONT_NOT_CURRENT',
        correlationId: 'edge-correlation',
        detail: 'private detail',
        messageKey: 'storefront.search',
        severity: 'error',
        status: 403,
        title: 'search',
        type: 'https://ontos.dev/problems/search',
      }),
    ).pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make(({ message }) => records.push(message))])),
    );
    expect(body).toEqual({
      identity: { audience: { company: null, market: null, signedIn: false }, question },
      outcome: 'REFUSED',
      reason: 'SEARCH_UNAVAILABLE',
    });
    expect(records).toContainEqual([
      'A search was not answered',
      {
        correlationId: 'edge-correlation',
        failure: 'OwnerConfigurationError',
        ownerCode: 'STOREFRONT_NOT_CURRENT',
        reason: 'SEARCH_UNAVAILABLE',
        status: 403,
      },
    ]);
  }),
);
it.effect('a network failure leaves search unavailable', () =>
  Effect.gen(function* check() {
    const { body, calls } = yield* run(request(), 'B2C', Response.error());
    expect(calls).toHaveLength(1);
    expect(body).toMatchObject({ outcome: 'REFUSED', reason: 'SEARCH_UNAVAILABLE' });
  }),
);
it('recognizes only the search POST and reserves the path segment', () => {
  expect(asksForSearch(request())).toBe(true);
  expect(asksForSearch(new Request(url))).toBe(false);
  expect(
    asksForSearch(
      new Request(url, { headers: { accept: SEARCH_MEDIA_TYPE, 'content-type': 'text/plain' }, method: 'POST' }),
    ),
  ).toBe(false);
  expect(asksForSearch(new Request(`${url}ing`, { headers: request().headers, method: 'POST' }))).toBe(false);
  expect(exemptionOf({ d24: { channel: 'B2C' }, reservedPaths: [] }, '/search')).toBe('RESERVED');
  expect(exemptionOf({ d24: { channel: 'B2C' }, reservedPaths: [] }, '/searching')).toBe('NONE');
});
it.effect('blocks cross-site search before calling the API', () =>
  Effect.gen(function* check() {
    const req = request();
    req.headers.set('sec-fetch-site', 'cross-site');
    const { calls, response } = yield* run(req);
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  }),
);
it.effect('rejects oversized declared and actual bodies before searching', () =>
  Effect.gen(function* check() {
    const declared = request();
    declared.headers.set('content-length', '70000');
    const actual = request('', 'x'.repeat(70_000));
    expect(actual.headers.has('content-length')).toBe(false);
    for (const req of [declared, actual]) {
      const { calls, response } = yield* run(req);
      expect(response.status).toBe(413);
      expect(calls).toEqual([]);
    }
  }),
);
it.effect('rejects malformed JSON without reflecting it', () =>
  Effect.gen(function* check() {
    const { body, calls, response } = yield* run(request('', 'not json'));
    expect(response.status).toBe(400);
    expect(JSON.stringify(body)).not.toContain('not json');
    expect(calls).toEqual([]);
  }),
);
it.effect('ignores a forged audience on a guest B2C request', () =>
  Effect.gen(function* check() {
    const { body, response } = yield* run(
      request('', JSON.stringify({ ...question, audience: { company, signedIn: true } })),
    );
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ identity: { audience: { company: null, market: null, signedIn: false } } });
  }),
);
for (const invalid of [
  { ...question, query: 'x'.repeat(201) },
  { ...question, kind: 'other' },
]) {
  it.effect(`rejects invalid ${invalid.kind} input before searching`, () =>
    Effect.gen(function* check() {
      const { calls, response } = yield* run(request('', JSON.stringify(invalid)));
      expect(response.status).toBe(400);
      expect(calls).toEqual([]);
    }),
  );
}

const stock = { inStock: true };
for (const [name, changes, channel] of [
  ['stock on B2B', { filters: { stock } }, 'B2B'],
  ['price filter', { filters: { price: { min: '1' } } }, 'B2C'],
  ['ascending price order', { sort: 'PRICE_ASC' }, 'B2C'],
  ['descending price order', { sort: 'PRICE_DESC' }, 'B2C'],
  ['stock with a cursor', { cursor: 'abc', filters: { stock } }, 'B2C'],
] as const) {
  it.effect(`refuses ${name} before reading`, () =>
    Effect.gen(function* check() {
      const cookie =
        channel === 'B2C'
          ? `ontos-market=cs-CZ:${company}`
          : `${session}; ontos-company=${company}; ontos-market=cs-CZ:${company}`;
      const list = { ...question, filters: {}, kind: 'list', sort: 'RELEVANCE', ...changes };
      const { body, calls } = yield* run(request(cookie, JSON.stringify(list)), channel);
      expect(body).toMatchObject({ outcome: 'REFUSED', reason: 'REQUEST_INVALID' });
      expect(calls).toEqual([]);
    }),
  );
}
const streamed = (body: ReadableStream<Uint8Array>) => {
  const init = { body, duplex: 'half', headers: request().headers, method: 'POST' };
  return new Request(url, init);
};
it.effect('cancels an oversized stream on the first excess chunk', () =>
  Effect.gen(function* check() {
    let pulls = 0;
    let cancelled = false;
    const req = streamed(
      new ReadableStream<Uint8Array>(
        {
          cancel() {
            cancelled = true;
          },
          pull(controller) {
            pulls += 1;
            controller.enqueue(new Uint8Array(16_384));
            if (pulls === 100) {
              controller.close();
            }
          },
        },
        { highWaterMark: 0 },
      ),
    );
    expect(req.headers.has('content-length')).toBe(false);
    const { calls, response } = yield* run(req);
    expect(response.status).toBe(413);
    expect(pulls).toBe(5);
    expect(cancelled).toBe(true);
    expect(calls).toEqual([]);
  }),
);
it.effect('rejects invalid UTF-8 inside a query before searching', () =>
  Effect.gen(function* check() {
    const bytes = new TextEncoder().encode(JSON.stringify(question));
    bytes[bytes.length - 3] = 0xff;
    const { calls, response } = yield* run(streamed(new Blob([bytes]).stream()));
    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
  }),
);
it.effect('accepts streamed JSON without a declared length', () =>
  Effect.gen(function* check() {
    const req = streamed(new Blob([JSON.stringify(question)]).stream());
    expect(req.headers.has('content-length')).toBe(false);
    const { calls, response } = yield* run(req);
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
  }),
);
it.effect('rejects unrepresentable text and cursors before searching', () =>
  Effect.gen(function* check() {
    for (const value of ['\u0000', '\uD800', '\uDC00']) {
      for (const invalid of [
        { ...question, query: value },
        { ...question, cursor: value, filters: {}, kind: 'list', sort: 'RELEVANCE' },
      ]) {
        const { calls, response } = yield* run(request('', JSON.stringify(invalid)));
        expect(response.status).toBe(400);
        expect(calls).toEqual([]);
      }
    }
  }),
);
for (const asked of [
  question,
  { ...question, kind: 'full' },
  { ...question, filters: {}, kind: 'list', sort: 'PRICE_ASC' },
  { ...question, cursor: 'abc', filters: {}, kind: 'list', sort: 'RELEVANCE' },
]) {
  it.effect(
    `verifies the customer and selects Retail for ${asked.kind} ${'cursor' in asked ? 'cursor' : 'first page'}`,
    () =>
      Effect.gen(function* check() {
        const { body, calls, subjects } = yield* run(
          request(retailCookie, JSON.stringify({ ...asked, retail: { retailProfileId: company } })),
          'B2C',
          asked.kind === 'list' ? json(200, { items: [], sort: 'RELEVANCE', state: 'results' }) : undefined,
        );
        expect(subjects).toHaveLength(1);
        expect(subjects[0]?.headers['ontos-customer-session']).toBe('abcdefgh');
        expect(calls).toHaveLength(1);
        expect(calls[0]?.headers['ontos-customer-session']).toBe('abcdefgh');
        const retail = { marketId: 'cs-CZ', retailProfileId: profileId };
        expect(JSON.parse(calls[0]?.body ?? '').retail).toEqual(
          asked.kind === 'list' && !('cursor' in asked) ? { ...retail, pricing: 'one_unit' } : retail,
        );
        expect(body).toMatchObject({ identity: { audience: { company: null, market: 'cs-CZ', signedIn: true } } });
        expect(JSON.stringify(body)).not.toContain(profileId);
        expect(JSON.stringify(body)).not.toContain('abcdefgh');
      }),
  );
}
for (const profiles of [[], [{ ...active, state: 'SUSPENDED' }], [active, { ...active, profileId: company }]]) {
  it.effect(`refuses ${profiles.length} unusable or ambiguous profiles`, () =>
    Effect.gen(function* check() {
      const { body, calls } = yield* run(
        request(retailCookie),
        'B2C',
        undefined,
        json(200, { retailProfiles: profiles }),
      );
      expect(body).toMatchObject({ outcome: 'REFUSED', reason: 'ACCESS_DENIED' });
      expect(calls).toEqual([]);
    }),
  );
}
it.effect('never retries expired sessions as Guest', () =>
  Effect.gen(function* check() {
    const { body, calls } = yield* run(
      request(retailCookie),
      'B2C',
      undefined,
      json(401, {
        _tag: 'StorefrontAuthenticationProblem',
        code: 'CUSTOMER_SESSION_EXPIRED',
        correlationId: 'edge-correlation',
        detail: 'expired',
        messageKey: 'storefront.search',
        severity: 'error',
        status: 401,
        title: 'expired',
        type: 'https://ontos.dev/problems/search',
      }),
    );
    expect(body).toMatchObject({ outcome: 'REFUSED', reason: 'SIGN_IN_REQUIRED' });
    expect(calls).toEqual([]);
  }),
);

it.effect('a forged, suspended or ambiguously granted company never reaches Search', () =>
  Effect.gen(function* check() {
    const row = { counterpartyId: company, permissions: [], profileId };
    for (const counterparties of [
      [],
      [row, row],
      [{ ...row, state: 'SUSPENDED' }],
      [{ ...row, counterpartyId: profileId }],
    ]) {
      const { body, calls } = yield* run(
        request(`${retailCookie}; ontos-company=${company}`),
        'B2B',
        undefined,
        json(200, { counterparties }),
      );
      expect(body).toMatchObject({ outcome: 'REFUSED', reason: 'ACCESS_DENIED' });
      expect(calls).toEqual([]);
    }
  }),
);
