import { Cause, Deferred, Effect, Exit, Fiber, Option, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { ProofRecorder, ProofRecorderLive } from './report.mts';
import { ownerSession, signInAccount } from './staff.mts';
import { publishAssortment, withOwnerApiKey } from './storefront.mts';

const revocationFailed = 'Owner API key revocation not confirmed';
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
type OwnerReply = () => Response | Effect.Effect<Response>;
const mockOwner = (
  requests: string[],
  revoke: OwnerReply,
  issue: OwnerReply = () => Response.json({ ...binding, enabled: true, secret }),
) => {
  const client = HttpClient.make((request) => {
    const path = new URL(request.url).pathname;
    requests.push(path);
    const response = path === keyPath ? issue() : revoke();
    const reply = Effect.isEffect(response) ? response : Effect.succeed(response);
    return reply.pipe(Effect.map((answer) => HttpClientResponse.fromWeb(request, answer)));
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

const defect = new Error(`${publicationFailed}: ${secret} ${binding.authBindingId}`);
for (const step of ['assortment create rule', 'assortment create binding'] as const) {
  it.effect(`records only ${step} on a defect and revokes and wipes the key`, () =>
    Effect.gen(function* publicationDefect() {
      const requests: string[] = [];
      const session = yield* mockOwner(requests, () => Response.json(binding));
      const keys: Redacted.Redacted[] = [];
      const exit = yield* Effect.exit(
        withOwnerApiKey('offline', session, (key) => {
          keys.push(key);
          return publishAssortment(
            () => {
              if (step === 'assortment create rule') {
                throw defect;
              }
              return Effect.succeed('revision');
            },
            (rule) => {
              expect(rule).toBe('revision');
              return Effect.die(defect);
            },
          );
        }),
      );
      expect(Exit.hasDies(exit)).toBe(true);
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
      expect(yield* (yield* ProofRecorder).checks).toEqual([
        { fields: {}, phase: 'storefront', step, verdict: 'BLOCKED' },
      ]);
      expect(requests).toEqual([keyPath, `${keyPath}/status`]);
      expect(keys.map(Redacted.wipeUnsafe)).toEqual([false]);
    }).pipe(Effect.provide(ProofRecorderLive)),
  );
}

it.effect('retains the complete publication cause even if recording the defect fails', () =>
  Effect.gen(function* recorderFailure() {
    const original = Cause.combine(Cause.die(defect), Cause.die(new Error('second defect')));
    const exit = yield* publishAssortment(
      () => Effect.succeed('revision'),
      () => Effect.failCause(original),
    ).pipe(
      Effect.updateService(ProofRecorder, (recorder) => ({
        ...recorder,
        add: () => Effect.die(new Error('recording failed')),
      })),
      Effect.exit,
    );
    expect(exit).toEqual(Exit.failCause(original));
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('uses the existing browser without another sign-in and revokes even after publication fails', () =>
  Effect.gen(function* usesBrowser() {
    const requests: string[] = [];
    const session = yield* mockOwner(requests, () => Response.json(binding));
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
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('revokes and wipes when constructing the publication throws synchronously', () =>
  Effect.gen(function* constructionDefect() {
    const requests: string[] = [];
    const session = yield* mockOwner(requests, () => Response.json(binding));
    const keys: Redacted.Redacted[] = [];
    const exit = yield* Effect.exit(
      withOwnerApiKey('offline', session, (key) => {
        keys.push(key);
        return Effect.succeed(Schema.decodeUnknownSync(Schema.String)(null));
      }),
    );
    expect(Exit.hasDies(exit)).toBe(true);
    expect(requests).toEqual([keyPath, `${keyPath}/status`]);
    expect(keys.map(Redacted.wipeUnsafe)).toEqual([false]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('revokes and wipes on interruption or after 45 seconds of stalled publication', () =>
  Effect.gen(function* stalledPublication() {
    for (const scenario of ['interrupt', 'timeout'] as const) {
      const requests: string[] = [];
      const session = yield* mockOwner(requests, () => Response.json(binding));
      const publishing = yield* Deferred.make<Redacted.Redacted>();
      const fiber = yield* Effect.forkChild(
        withOwnerApiKey('offline', session, (key) =>
          publishAssortment(
            () => Effect.succeed('revision'),
            () => Deferred.succeed(publishing, key).pipe(Effect.andThen(Effect.never)),
          ),
        ),
      );
      const key = yield* Deferred.await(publishing);
      if (scenario === 'interrupt') {
        yield* Fiber.interrupt(fiber);
        expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
      } else {
        yield* TestClock.adjust('44 seconds');
        expect(requests).toEqual([keyPath]);
        yield* TestClock.adjust('1 second');
        const failure = yield* Effect.flip(Fiber.join(fiber));
        expect(failure.outcome).toMatchObject({ reason: 'publication timed out' });
      }
      expect(requests).toEqual([keyPath, `${keyPath}/status`]);
      expect(Redacted.wipeUnsafe(key)).toBe(false);
    }
    expect(yield* (yield* ProofRecorder).checks).toEqual([]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('bounds masked issuance and revocation at 10 seconds without reissuing a key', () =>
  Effect.gen(function* stalledKeyCalls() {
    for (const scenario of ['issue', 'revoke'] as const) {
      const requests: string[] = [];
      const started = yield* Deferred.make<boolean>();
      const stall = () => Deferred.succeed(started, true).pipe(Effect.andThen(Effect.never));
      const session = yield* mockOwner(requests, stall, scenario === 'issue' ? stall : undefined);
      const keys: Redacted.Redacted[] = [];
      const fiber = yield* Effect.forkChild(
        withOwnerApiKey('offline', session, (key) => {
          keys.push(key);
          return Effect.succeed('published');
        }),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust('9 seconds');
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust('1 second');
      const failure = yield* Effect.flip(Fiber.join(fiber));
      expect(failure.outcome).toMatchObject({
        reason: scenario === 'issue' ? 'API key issuance failed' : revocationFailed,
      });
      expect(requests).toEqual(scenario === 'issue' ? [keyPath] : [keyPath, `${keyPath}/status`]);
      expect(keys.map(Redacted.wipeUnsafe)).toEqual(scenario === 'issue' ? [] : [false]);
    }
    expect(yield* (yield* ProofRecorder).checks).toMatchObject([
      { step: 'Owner API key cleanup unconfirmed', verdict: 'FAIL' },
      { step: revocationFailed, verdict: 'FAIL' },
    ]);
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
      expect(failure.outcome).toMatchObject({ reason: revocationFailed });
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
    expect(checks).toMatchObject([{ step: revocationFailed, verdict: 'FAIL' }]);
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
