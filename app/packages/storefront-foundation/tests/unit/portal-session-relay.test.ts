import { PortalAuthEndpoint, PortalSessionRelay } from '@app/storefront-foundation/d24';
import type { PortalSignInResult } from '@app/storefront-foundation/d24';
import { redactText } from '@app/storefront-foundation/bff';
import { fakeNetwork, json } from '@app/storefront-foundation/testing';
import { DateTime, Effect, Layer, Option, Redacted } from 'effect';
import { HttpClient, HttpClientError } from 'effect/http';
import { expect, it } from 'effect-rstest';

const BASE = 'https://portal.example.test/commerce-customer-context-api/api/portal-auth';
const ORIGIN = 'https://shop.example.test';
const PASSWORD = 'correct horse battery staple';
const COOKIE = 'commerce-portal.session_token=token-value.signature%2Bpart%3D';
const created = { outcome: 'SESSION_CREATED', session: { expiresAt: '2099-01-01T00:00:00.000Z' } } as const;

const withSession = (status: number, body: Parameters<typeof json>[1]) => {
  const headers = new Headers({ 'content-type': 'application/json' });
  headers.append('set-cookie', `${COOKIE}; Path=/; HttpOnly`);
  headers.append('set-cookie', 'commerce-portal.session_data=data; Path=/; HttpOnly');
  return Response.json(body, { headers, status });
};

const layerOf = (network: ReturnType<typeof fakeNetwork>) =>
  PortalSessionRelay.layer.pipe(
    Layer.provideMerge(Layer.succeed(PortalAuthEndpoint, { baseUrl: Option.some(BASE) })),
    Layer.provideMerge(network.layer),
  );

const signIn = (network: ReturnType<typeof fakeNetwork>) =>
  PortalSessionRelay.pipe(
    Effect.flatMap((relay) =>
      relay.signIn({ email: 'jana@example.test', origin: ORIGIN, password: Redacted.make(PASSWORD) }),
    ),
    Effect.provide(layerOf(network)),
  );

const problem = (status: number, code: string) => json(status, { code, status, title: code });

it.effect('signs in with one request to the portal and keeps the session cookie it answers, decoded and redacted', () =>
  Effect.gen(function* signedIn() {
    const network = fakeNetwork([[() => true, withSession(200, created)]]);
    const result = yield* signIn(network);
    expect(network.seen).toHaveLength(1);
    const [sent] = network.seen;
    expect(sent?.method).toBe('POST');
    expect(sent?.url.toString()).toBe(`${BASE}/sign-in/email`);
    expect(sent?.headers['origin']).toBe(ORIGIN);
    expect(JSON.parse(sent?.body ?? '{}')).toEqual({ email: 'jana@example.test', password: PASSWORD });
    expect(result.outcome).toBe('SIGNED_IN');
    if (result.outcome !== 'SIGNED_IN') {
      return;
    }
    expect(Redacted.value(result.session)).toBe('commerce-portal.session_token=token-value.signature+part=');
    expect(result.expiresAt === undefined ? '' : DateTime.formatIso(result.expiresAt)).toBe('2099-01-01T00:00:00.000Z');
    // Only the session token is kept, never the portal's other cookies.
    expect(JSON.stringify(result)).not.toContain('session_data');
    expect(JSON.stringify(result)).not.toContain('token-value');
  }),
);

it.effect('answers each declared refusal of the portal as its own, and never shows a credential', () =>
  Effect.gen(function* refusals() {
    const cases: readonly (readonly [number, string, PortalSignInResult])[] = [
      [400, 'invalid_request', { outcome: 'REFUSED', reason: 'INVALID' }],
      [401, 'authentication_failed', { outcome: 'REFUSED', reason: 'AUTHENTICATION_FAILED' }],
      [403, 'account_disabled', { outcome: 'REFUSED', reason: 'ACCOUNT_DISABLED' }],
      [403, 'session_limit_reached', { outcome: 'REFUSED', reason: 'SESSION_LIMIT_REACHED' }],
      [403, 'verification_required', { outcome: 'REFUSED', reason: 'VERIFICATION_REQUIRED' }],
      // The portal not trusting this application's origin is the application's own fault, not the customer's.
      [403, 'origin_not_trusted', { outcome: 'UNAVAILABLE' }],
      [503, 'authentication_unavailable', { outcome: 'UNAVAILABLE' }],
    ];
    for (const [status, code, expected] of cases) {
      const result = yield* signIn(fakeNetwork([[() => true, problem(status, code)]]));
      expect(result).toEqual(expected);
    }
  }),
);

it.effect('passes on how long a throttled customer waits', () =>
  Effect.gen(function* throttled() {
    const result = yield* signIn(
      fakeNetwork([[() => true, json(429, { code: 'rate_limited', retryAfterSeconds: 42, status: 429, title: 'x' })]]),
    );
    expect(result).toEqual({ outcome: 'REFUSED', reason: 'RATE_LIMITED', retryAfterSeconds: 42 });
  }),
);

it.effect('does not sign in a customer who must give a second factor, and keeps no session of it', () =>
  Effect.gen(function* mfa() {
    const result = yield* signIn(
      fakeNetwork([[() => true, withSession(200, { methods: ['totp'], outcome: 'MFA_REQUIRED' })]]),
    );
    expect(result).toEqual({ outcome: 'REFUSED', reason: 'MFA_NOT_SUPPORTED' });
  }),
);

it.effect('treats a success without a usable session token, a lost answer and an unknown answer as unavailable', () =>
  Effect.gen(function* unavailable() {
    const noCookie = json(200, created);
    const wrongBody = withSession(200, { outcome: 'SOMETHING_ELSE' });
    const lost = HttpClient.make((request) =>
      Effect.fail(new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) })),
    );
    for (const answer of [noCookie, wrongBody, json(500, { surprise: true })]) {
      expect(yield* signIn(fakeNetwork([[() => true, answer]]))).toEqual({ outcome: 'UNAVAILABLE' });
    }
    const result = yield* PortalSessionRelay.pipe(
      Effect.flatMap((relay) =>
        relay.signIn({ email: 'jana@example.test', origin: ORIGIN, password: Redacted.make(PASSWORD) }),
      ),
      Effect.provide(
        PortalSessionRelay.layer.pipe(
          Layer.provideMerge(Layer.succeed(PortalAuthEndpoint, { baseUrl: Option.some(BASE) })),
          Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, lost)),
        ),
      ),
    );
    expect(result).toEqual({ outcome: 'UNAVAILABLE' });
  }),
);

it.effect('signs out with one request that carries the session as a cookie and the origin', () =>
  Effect.gen(function* signedOut() {
    const network = fakeNetwork([[() => true, json(200, { outcome: 'SESSION_REVOKED' })]]);
    const result = yield* PortalSessionRelay.pipe(
      Effect.flatMap((relay) =>
        relay.signOut({ origin: ORIGIN, session: Redacted.make('commerce-portal.session_token=token-value.sig+x=') }),
      ),
      Effect.provide(layerOf(network)),
    );
    expect(result).toEqual({ outcome: 'SIGNED_OUT' });
    const [sent, ...more] = network.seen;
    expect(more).toHaveLength(0);
    expect(sent?.url.toString()).toBe(`${BASE}/sign-out`);
    expect(sent?.method).toBe('POST');
    expect(sent?.headers['cookie']).toBe('commerce-portal.session_token=token-value.sig%2Bx%3D');
    expect(sent?.headers['origin']).toBe(ORIGIN);
  }),
);

it.effect('says when the portal did not confirm the revocation', () =>
  Effect.gen(function* unconfirmed() {
    const result = yield* PortalSessionRelay.pipe(
      Effect.flatMap((relay) =>
        relay.signOut({ origin: ORIGIN, session: Redacted.make('commerce-portal.session_token=token-value.sig') }),
      ),
      Effect.provide(layerOf(fakeNetwork([[() => true, problem(503, 'authentication_unavailable')]]))),
    );
    expect(result).toEqual({ outcome: 'NOT_CONFIRMED' });
  }),
);

it('withholds a password and a session cookie from text a log line may hold', () => {
  const line = `sign-in failed {"email":"jana@example.test","password":"${PASSWORD}"} cookie: ${COOKIE}`;
  const shown = redactText(line, []);
  expect(shown).not.toContain(PASSWORD);
  expect(shown).not.toContain('token-value');
});
