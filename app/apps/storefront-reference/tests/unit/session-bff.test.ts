import { CsrfTokens, marketChoiceToken } from '@app/storefront-foundation/bff';
import { PortalAuthEndpoint, PortalSessionRelay } from '@app/storefront-foundation/d24';
import { StorefrontConnection, StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { fakeNetwork, json, referenceDeployment } from '@app/storefront-foundation/testing';
import { Effect, Layer, Logger, Option, Redacted } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { answerSessionBff } from '../../src/bff/session-bff.ts';
import { StorefrontSecurity } from '../../src/bff/storefront-security.ts';
import { textOf } from '../support/cart-answers.ts';

const ORIGIN = 'https://shop.example.test';
const PORTAL = 'https://portal.example.test/commerce-customer-context-api/api/portal-auth';
const PASSWORD = 'correct horse battery staple';
const PORTAL_COOKIE = 'commerce-portal.session_token=token-value.signature';
const SESSION_COOKIE = '__Host-ontos-session';
const GUEST_COOKIE = '__Host-ontos-guest';
const CSRF_COOKIE = '__Host-ontos-csrf';
const SESSION_PATH = '/_bff/session';
const GUEST = 'ccc:guest-session:0198c000-0000-7000-8000-0000000000c1';
const created = { outcome: 'SESSION_CREATED', session: { expiresAt: '2099-01-01T00:00:00.000Z' } } as const;

const crypto = Layer.mergeAll(
  SecureRandom.layerWebCrypto,
  Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
  Kdf.layerWebCrypto,
  Digest.layerWebCrypto,
);

const portalAnswer = (status: number, body: Parameters<typeof json>[1]) => {
  const headers = new Headers({ 'content-type': 'application/json' });
  headers.append('set-cookie', `${PORTAL_COOKIE}; Path=/; HttpOnly`);
  return Response.json(body, { headers, status });
};

const get = (cookies = '', host = 'shop.example.test') =>
  new Request(`${ORIGIN}${SESSION_PATH}`, { headers: { cookie: cookies, host } });

/** The anti-forgery token the backend gives a page (the Cart's own route answers it; the session route shares it). */
const tokenOf = Effect.fn('tokenOf')(function* token(cookies = '') {
  const { profile } = yield* StorefrontConnection;
  const minted = yield* marketChoiceToken(profile, new Headers({ cookie: cookies, host: 'shop.example.test' }));
  return Option.match(minted, { onNone: () => '', onSome: (value) => Redacted.value(value) });
});

const send = (method: string, token: string, body: string | null, cookies = '', origin: string | null = ORIGIN) => {
  const headers = new Headers({
    'content-type': 'application/json',
    cookie: [cookies, `${CSRF_COOKIE}=${token}`].filter((part) => part !== '').join('; '),
    host: 'shop.example.test',
    'x-csrf-token': token,
  });
  if (origin !== null) {
    headers.set('origin', origin);
  }
  return new Request(`${ORIGIN}${SESSION_PATH}`, { body, headers, method });
};

const credentials = JSON.stringify({ email: 'jana@example.test', password: PASSWORD });
const answerFor = (request: Request) => Effect.map(answerSessionBff(request), Option.getOrThrow);

/** The real relay over a scripted portal: the backend's session route, the foundation's relay and a scripted wire. */
const worldOf = (...answers: readonly Response[]) => {
  const next = { index: 0 };
  const network = fakeNetwork([
    [
      () => true,
      (): Response => {
        const answer = answers[Math.min(next.index, answers.length - 1)] ?? new Response(null, { status: 599 });
        next.index += 1;
        return answer.clone();
      },
    ],
  ]);
  const connection = Layer.effect(StorefrontConnection, StorefrontDeployment).pipe(
    Layer.provide(referenceDeployment()),
  );
  const layer = PortalSessionRelay.layer.pipe(
    Layer.provideMerge(Layer.succeed(PortalAuthEndpoint, { baseUrl: Option.some(PORTAL) })),
    Layer.provideMerge(CsrfTokens.connectionLayer),
    Layer.provideMerge(Layer.mergeAll(network.layer, connection, crypto, Layer.succeed(StorefrontSecurity, {}))),
  );
  return Layer.build(layer).pipe(
    Effect.map((services) => ({
      answerFor: (request: Request) => answerFor(request).pipe(Effect.provideContext(services)),
      network,
      tokenOf: (cookies?: string) => tokenOf(cookies).pipe(Effect.provideContext(services)),
    })),
  );
};

const setCookies = (response: Response) => response.headers.getSetCookie();

it.effect(
  'signs the visitor in through the portal with one call and keeps the session in an HttpOnly cookie only',
  () =>
    Effect.gen(function* signedIn() {
      const world = yield* worldOf(portalAnswer(200, created));
      const guest = `${GUEST_COOKIE}=${encodeURIComponent(GUEST)}`;
      const token = yield* world.tokenOf(guest);
      const response = yield* world.answerFor(send('POST', token, credentials, guest));
      expect(response.status).toBe(200);
      expect(JSON.parse(yield* textOf(response))).toEqual({ outcome: 'SIGNED_IN' });
      expect(world.network.seen).toHaveLength(1);
      expect(world.network.seen[0]?.url.toString()).toBe(`${PORTAL}/sign-in/email`);
      expect(world.network.seen[0]?.headers['origin']).toBe(ORIGIN);
      const cookies = setCookies(response);
      const [session, ...others] = cookies;
      expect(others).toEqual([]);
      expect(session).toContain(`${SESSION_COOKIE}=`);
      expect(session).toContain('HttpOnly');
      expect(session).toContain('Secure');
      expect(session).toContain('SameSite=Lax');
      expect(session).toContain('Path=/');
      expect(session).not.toContain('Domain');
      // The Guest session is not touched: the visitor's own transfer choice runs after the sign-in.
      expect(cookies.join('\n')).not.toContain(GUEST_COOKIE);
      const text = yield* textOf(response);
      expect(text).not.toContain('token-value');
      expect(text).not.toContain(PASSWORD);
    }),
);

it.effect('a new sign-in leaves nothing to tell of the session that ended before it', () =>
  Effect.gen(function* signedInAgain() {
    const world = yield* worldOf(portalAnswer(200, created));
    const ended = '__Host-ontos-session-ended=1';
    const response = yield* world.answerFor(send('POST', yield* world.tokenOf(ended), credentials, ended));
    expect(response.status).toBe(200);
    expect(setCookies(response).join('\n')).toContain('__Host-ontos-session-ended=; Max-Age=0');
  }),
);

for (const [name, answer, status, reason] of [
  ['wrong credentials', json(401, { code: 'authentication_failed', status: 401 }), 401, 'AUTHENTICATION_FAILED'],
  ['a disabled account', json(403, { code: 'account_disabled', status: 403 }), 403, 'ACCOUNT_DISABLED'],
  ['a second factor', portalAnswer(200, { methods: [], outcome: 'MFA_REQUIRED' }), 403, 'MFA_NOT_SUPPORTED'],
] as const) {
  it.effect(`refuses ${name} as the customer's to act on and keeps no session`, () =>
    Effect.gen(function* refused() {
      const world = yield* worldOf(answer);
      const token = yield* world.tokenOf();
      const response = yield* world.answerFor(send('POST', token, credentials));
      expect(response.status).toBe(status);
      expect(JSON.parse(yield* textOf(response))).toEqual({ outcome: 'REFUSED', reason });
      expect(setCookies(response)).toEqual([]);
    }),
  );
}

it.effect('tells a throttled customer how long to wait, in the answer and in Retry-After', () =>
  Effect.gen(function* throttled() {
    const world = yield* worldOf(json(429, { code: 'rate_limited', retryAfterSeconds: 30, status: 429 }));
    const token = yield* world.tokenOf();
    const response = yield* world.answerFor(send('POST', token, credentials));
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('30');
    expect(JSON.parse(yield* textOf(response))).toEqual({
      outcome: 'REFUSED',
      reason: 'RATE_LIMITED',
      retryAfterSeconds: 30,
    });
  }),
);

it.effect('answers 503 when the portal cannot be used and keeps no session', () =>
  Effect.gen(function* unavailable() {
    const world = yield* worldOf(json(503, { code: 'authentication_unavailable', status: 503 }));
    const token = yield* world.tokenOf();
    const response = yield* world.answerFor(send('POST', token, credentials));
    expect(response.status).toBe(503);
    expect(JSON.parse(yield* textOf(response))).toEqual({ outcome: 'UNAVAILABLE' });
    expect(setCookies(response)).toEqual([]);
  }),
);

it.effect('reaches the portal for nothing that is not a sign-in the boundary admitted', () =>
  Effect.gen(function* boundary() {
    const world = yield* worldOf(portalAnswer(200, created));
    const token = yield* world.tokenOf();
    const strange = [
      send('POST', token, credentials, '', 'https://evil.example.test'),
      send('POST', token, credentials, '', null),
      send('POST', 'forged-token', credentials),
      send('POST', token, '{"email":"a"}'),
      send('POST', token, '{"email":"jana@example.test","password":"x","extra":1}'),
      send('POST', token, 'not json'),
      send('POST', token, JSON.stringify({ email: 'jana@example.test', password: 'x'.repeat(2000) })),
    ];
    for (const request of strange) {
      const response = yield* world.answerFor(request);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(setCookies(response)).toEqual([]);
    }
    const unapprovedHost = yield* world.answerFor(
      new Request(`${ORIGIN}${SESSION_PATH}`, { headers: { host: 'evil.example.test' } }),
    );
    expect(unapprovedHost.status).toBe(404);
    expect(world.network.seen).toHaveLength(0);
  }),
);

it.effect('signs out with one call of the portal and has the browser forget the customer session only', () =>
  Effect.gen(function* signedOut() {
    const world = yield* worldOf(json(200, { outcome: 'SESSION_REVOKED' }));
    const held = `${SESSION_COOKIE}=${encodeURIComponent(PORTAL_COOKIE)}; ${GUEST_COOKIE}=${encodeURIComponent(GUEST)}`;
    const token = yield* world.tokenOf(held);
    const response = yield* world.answerFor(send('DELETE', token, null, held));
    expect(response.status).toBe(200);
    expect(JSON.parse(yield* textOf(response))).toEqual({ outcome: 'SIGNED_OUT', revoked: true });
    expect(world.network.seen).toHaveLength(1);
    expect(world.network.seen[0]?.url.toString()).toBe(`${PORTAL}/sign-out`);
    expect(world.network.seen[0]?.headers['cookie']).toContain('commerce-portal.session_token=');
    const [cleared, ...others] = setCookies(response);
    expect(others).toEqual([]);
    expect(cleared).toContain(`${SESSION_COOKIE}=;`);
    expect(cleared).toContain('Max-Age=0');
  }),
);

it.effect('forgets the session in the browser even when the portal does not confirm the sign-out', () =>
  Effect.gen(function* unconfirmed() {
    const world = yield* worldOf(json(503, { code: 'authentication_unavailable', status: 503 }));
    const held = `${SESSION_COOKIE}=${encodeURIComponent(PORTAL_COOKIE)}`;
    const token = yield* world.tokenOf(held);
    const response = yield* world.answerFor(send('DELETE', token, null, held));
    expect(response.status).toBe(200);
    expect(JSON.parse(yield* textOf(response))).toEqual({ outcome: 'SIGNED_OUT', revoked: false });
    expect(setCookies(response).join('\n')).toContain('Max-Age=0');
  }),
);

it.effect('says only whether the browser holds a session, and asks the portal nothing', () =>
  Effect.gen(function* state() {
    const world = yield* worldOf(portalAnswer(200, created));
    const held = `${SESSION_COOKIE}=${encodeURIComponent(PORTAL_COOKIE)}`;
    expect(JSON.parse(yield* textOf(yield* world.answerFor(get(held))))).toEqual({ signedIn: true });
    expect(JSON.parse(yield* textOf(yield* world.answerFor(get(''))))).toEqual({ signedIn: false });
    expect(JSON.parse(yield* textOf(yield* world.answerFor(get(`${SESSION_COOKIE}=bad value`))))).toEqual({
      signedIn: false,
    });
    expect(world.network.seen).toHaveLength(0);
  }),
);

it.effect('puts neither the password nor the session into a log line', () => {
  const lines: string[] = [];
  const logger = Logger.make(({ message }) => {
    lines.push(JSON.stringify(message));
  });
  return Effect.gen(function* logged() {
    const world = yield* worldOf(
      json(503, { code: 'authentication_unavailable', status: 503 }),
      portalAnswer(200, created),
    );
    const token = yield* world.tokenOf();
    yield* world.answerFor(send('POST', token, credentials));
    yield* world.answerFor(send('POST', token, credentials));
    const held = `${SESSION_COOKIE}=${encodeURIComponent(PORTAL_COOKIE)}`;
    const second = yield* world.tokenOf(held);
    yield* world.answerFor(send('DELETE', second, null, held));
    for (const secret of [PASSWORD, 'token-value', 'jana@example.test']) {
      expect(lines.join('\n')).not.toContain(secret);
    }
  }).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])));
});
