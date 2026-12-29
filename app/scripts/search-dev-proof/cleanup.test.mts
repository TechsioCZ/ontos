import { Deferred, Effect, Fiber, Option, Redacted } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ProofRecorder, proofRecorder } from './report.mts';
import { ownerSession, signInAccount } from './staff.mts';
import { publishAssortment, withOwnerApiKey } from './storefront.mts';

// The owner API key lifecycle (issue, publish, revoke, wipe, unconfirmed cleanup) is proven in owner-key.test.mts.
const publicationFailed = 'publication failed';
const binding = {
  authBindingId: '00000000-0000-4000-8000-000000000001',
  cleanupPending: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  enabled: false,
  expiresAt: null,
  name: null,
  start: null,
};
const keyPath = '/shell-super-app-api/auth/identity/api-keys/self';

it.effect('uses the existing browser without another sign-in and revokes even after publication fails', () =>
  Effect.gen(function* usesBrowser() {
    const requests: string[] = [];
    const client = HttpClient.make((request) => {
      const path = new URL(request.url).pathname;
      requests.push(path);
      const issued = { ...binding, enabled: true, secret: 'offline-only-marker' };
      const answer = Response.json(path === keyPath ? issued : binding);
      return Effect.succeed(HttpClientResponse.fromWeb(request, answer));
    });
    const session = yield* ownerSession(
      {
        account: {
          email: 'offline@example.invalid',
          expectedState: 'authenticated',
          password: Redacted.make('unused'),
          principalId: 'owner',
          tenantId: 'tenant',
        },
        browser: { client, origin: 'https://shell.invalid' },
        compositionRevision: Option.some('revision'),
        legalEntityId: Option.none(),
      },
      'revision',
    );
    const keys: Redacted.Redacted[] = [];
    const failure = yield* Effect.flip(
      withOwnerApiKey('offline', session, (key) => {
        keys.push(key);
        return publishAssortment(
          () => Effect.succeed('revision'),
          () => Effect.fail(publicationFailed),
        );
      }),
    );
    expect(keys.map(Redacted.wipeUnsafe)).toEqual([false]);
    expect(yield* (yield* ProofRecorder).checks).toEqual([]);
    expect(failure).toBe(publicationFailed);
    expect(requests).toEqual([keyPath, `${keyPath}/status`]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const account = {
  email: 'offline@example.invalid',
  expectedState: 'access_blocked',
  password: Redacted.make('unused'),
  principalId: 'owner',
  tenantId: 'tenant',
} as const;
const identity = {
  displayName: 'Owner',
  email: account.email,
  principalId: account.principalId,
  tenantId: account.tenantId,
};
const signOutPath = '/shell-super-app-api/auth/sign-out';
const login = (requests: string[], session: Effect.Effect<Response>, signIn = () => Response.json({ identity })) => {
  const client = HttpClient.make((request) => {
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path.endsWith('/sign-in')) {
      return Effect.sync(() => HttpClientResponse.fromWeb(request, signIn()));
    }
    const response = path.endsWith('/session')
      ? session
      : Effect.succeed(Response.json(path.endsWith('/sign-out') ? { signedOut: true } : {}));
    return response.pipe(Effect.map((answer) => HttpClientResponse.fromWeb(request, answer)));
  });
  return signInAccount('https://shell.invalid', account).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.scoped,
  );
};

it.effect('accepts only the enrolled identity and signs out even on mismatch or impersonation', () =>
  Effect.gen(function* invalidSession() {
    const session = { identity, state: 'access_blocked' };
    expect(Option.isSome(yield* login([], Effect.succeed(Response.json(session))))).toBe(true);
    for (const body of [
      {},
      { ...session, identity: { ...identity, principalId: 'other' } },
      { ...session, identity: { ...identity, email: 'other@example.invalid' } },
      { ...session, identity: { ...identity, impersonating: true } },
    ]) {
      const requests: string[] = [];
      expect(Option.isNone(yield* login(requests, Effect.succeed(Response.json(body))))).toBe(true);
      expect(requests.at(-1)).toBe(signOutPath);
    }
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('signs out when interrupted during session validation', () =>
  Effect.gen(function* interruptSession() {
    const requests: string[] = [];
    const validating = yield* Deferred.make<boolean>();
    const fiber = yield* login(requests, Deferred.succeed(validating, true).pipe(Effect.andThen(Effect.never))).pipe(
      Effect.forkChild,
    );
    yield* Deferred.await(validating);
    yield* Fiber.interrupt(fiber);
    expect(requests.at(-1)).toBe(signOutPath);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const unreadable = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error('interrupted body'));
      },
    }),
    { headers: { 'Set-Cookie': 'session=test; Path=/' } },
  );

it.effect('signs out if sign-in set a cookie but the response body could not be read', () =>
  Effect.gen(function* lostLogin() {
    const requests: string[] = [];
    expect(Option.isNone(yield* login(requests, Effect.die('unexpected session'), unreadable))).toBe(true);
    expect(requests).toEqual(['/shell-super-app-api/auth/sign-in', signOutPath]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);
