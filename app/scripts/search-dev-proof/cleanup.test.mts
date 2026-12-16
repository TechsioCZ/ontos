import { Deferred, Effect, Fiber, Option, Redacted } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ProofRecorder, ProofRecorderLive } from './report.mts';
import { ownerSession, signInAccount } from './staff.mts';
import { withOwnerApiKey } from './storefront.mts';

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
const secret = 'offline-only-marker';
const keyPath = '/shell-super-app-api/auth/identity/api-keys/self';
const mockOwner = (
  requests: string[],
  revoke: () => Response,
  issue = () => Response.json({ ...binding, enabled: true, secret }),
) => {
  const client = HttpClient.make((request) => {
    const path = new URL(request.url).pathname;
    requests.push(path);
    const response = path === keyPath ? issue() : revoke();
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return ownerSession(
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
};

it.effect('uses the existing browser without another sign-in and revokes even after publication fails', () =>
  Effect.gen(function* usesBrowser() {
    const requests: string[] = [];
    const session = yield* mockOwner(requests, () => Response.json(binding));
    const failure = yield* Effect.flip(withOwnerApiKey('offline', session, () => Effect.fail(publicationFailed)));
    expect(failure).toBe(publicationFailed);
    expect(requests).toEqual([keyPath, `${keyPath}/status`]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('a successful publication cannot pass after refused or unconfirmed revocation', () =>
  Effect.gen(function* checksRevocation() {
    for (const revoke of [
      () => Response.json({ error: { nested: secret } }, { status: 500 }),
      () => Response.json({ ...binding, enabled: true }),
      () => Response.json({ ...binding, cleanupPending: true }),
    ]) {
      const requests: string[] = [];
      const session = yield* mockOwner(requests, revoke);
      const failure = yield* Effect.flip(withOwnerApiKey('offline', session, () => Effect.succeed('published')));
      expect(requests).toEqual([keyPath, `${keyPath}/status`]);
      expect(failure.outcome).toMatchObject({ reason: 'Owner API key revocation not confirmed' });
      expect(JSON.stringify(failure)).not.toContain(secret);
    }
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('records uncertain cleanup when issuance returns no usable key', () =>
  Effect.gen(function* unknownIssue() {
    const requests: string[] = [];
    const session = yield* mockOwner(
      requests,
      () => Response.json(binding),
      () => Response.json({ secret }),
    );
    const failure = yield* Effect.flip(withOwnerApiKey('offline', session, () => Effect.die('unexpected publication')));
    expect(requests).toEqual([keyPath]);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks).toMatchObject([{ step: 'Owner API key cleanup unconfirmed', verdict: 'FAIL' }]);
    expect(JSON.stringify({ checks, failure })).not.toContain(secret);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('reports refused cleanup independently without replacing the publication failure', () =>
  Effect.gen(function* refusesCleanup() {
    const session = yield* mockOwner([], () => Response.json({ error: secret }, { status: 500 }));
    const failure = yield* Effect.flip(withOwnerApiKey('offline', session, () => Effect.fail(publicationFailed)));
    expect(failure).toBe(publicationFailed);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks).toMatchObject([{ step: 'Owner API key revocation not confirmed', verdict: 'FAIL' }]);
    expect(JSON.stringify(checks)).not.toContain(secret);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

const account = {
  email: 'offline@example.invalid',
  expectedState: 'access_blocked',
  password: Redacted.make('unused'),
  principalId: 'owner',
  tenantId: 'tenant',
} as const;
const signOutPath = '/shell-super-app-api/auth/sign-out';
const login = (requests: string[], session: Effect.Effect<Response>, signIn = () => Response.json({})) => {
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
    const identity = {
      displayName: 'Owner',
      email: account.email,
      principalId: account.principalId,
      tenantId: account.tenantId,
    };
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
  }).pipe(Effect.provide(ProofRecorderLive)),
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
  }).pipe(Effect.provide(ProofRecorderLive)),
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
  }).pipe(Effect.provide(ProofRecorderLive)),
);
