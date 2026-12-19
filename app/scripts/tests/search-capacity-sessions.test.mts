import { Cause, Deferred, Duration, Effect, Exit, Fiber, Match, Redacted, Ref, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import type { RegisterSignOut } from '../bench/search-foundation/targets.mts';
import {
  CapacityTargetError,
  runAttempt,
  signInStaff,
  withStaffSessions,
} from '../bench/search-foundation/targets.mts';

const target = { origin: new URL('https://offline.invalid'), timeout: Duration.seconds(1) };
const legalEntityId = Schema.decodeUnknownSync(
  Schema.String.check(Schema.isUUID()).pipe(Schema.brand('CapacityLegalEntityId')),
)('00000000-0000-4000-8000-000000000001');
const account = { email: 'staff@example.test', key: 'staff', legalEntityId, purpose: 'offline' };
const identity = {
  displayName: 'Staff',
  email: account.email,
  principalId: '00000000-0000-4000-8000-000000000002',
  tenantId: '00000000-0000-4000-8000-000000000003',
};
const cookie = 'session=staff';
const compositionRevision = 'a'.repeat(64);
const signIn = (register: RegisterSignOut) =>
  signInStaff(register, target, account, Redacted.make('offline'), identity.tenantId);

const shell = (
  options: {
    readonly selection?: Effect.Effect<Response>;
    readonly signInIdentity?: Partial<typeof identity>;
    readonly signOut?: Effect.Effect<Response>;
  } = {},
) => {
  const signedOut: (string | undefined)[] = [];
  let selections = 0;
  const http = HttpClient.make((request, url) => {
    const reply = (response: Response) => Effect.succeed(HttpClientResponse.fromWeb(request, response));
    return Match.value(`${request.method} ${url.pathname}`).pipe(
      Match.when('POST /shell-super-app-api/auth/sign-in', () =>
        reply(
          Response.json(
            { identity: options.signInIdentity ?? identity },
            {
              headers: { 'set-cookie': `${cookie}; Path=/; Secure; HttpOnly` },
            },
          ),
        ),
      ),
      Match.when('POST /shell-super-app-api/auth/legal-entity/switch', () => {
        selections += 1;
        return options.selection
          ? options.selection.pipe(Effect.flatMap(reply))
          : reply(Response.json({ selectedLegalEntityId: legalEntityId }));
      }),
      Match.when('GET /shell-super-app-api/auth/session', () =>
        reply(
          Response.json({ identity: { ...identity, legalEntityId, legalName: 'Company' }, state: 'authenticated' }),
        ),
      ),
      Match.when('GET /shell-super-app-api/shell/composition', () =>
        reply(
          Response.json({
            compositionRevision,
            deniedAppIds: [],
            gatewayAudiences: [],
            homeComponents: [],
            integrationComponents: [],
            navigation: [],
            state: 'available',
            unavailableDeployments: [],
          }),
        ),
      ),
      Match.when('POST /shell-super-app-api/auth/sign-out', () => {
        signedOut.push(request.headers['cookie']);
        return options.signOut
          ? options.signOut.pipe(Effect.flatMap(reply))
          : reply(Response.json({ signedOut: true }));
      }),
      Match.orElse(() => Effect.die(`Unexpected request: ${url.pathname}`)),
    );
  });
  return { provide: Effect.provideService(HttpClient.HttpClient, http), selections: () => selections, signedOut };
};

it.effect('keeps the session open during use and signs out once with its cookie before returning', () =>
  Effect.gen(function* successfulUse() {
    const server = shell();
    const revision = yield* withStaffSessions((register) =>
      signIn(register).pipe(
        Effect.map((session) => {
          expect(server.signedOut).toEqual([]);
          return session.compositionRevision;
        }),
      ),
    ).pipe(server.provide);
    expect(revision).toEqual({ failedSignOuts: 0, value: compositionRevision });
    expect(server.signedOut).toEqual([cookie]);
  }),
);

it.effect('reports a failed sign-out after successful use', () =>
  Effect.gen(function* failedCleanup() {
    const server = shell({ signOut: Effect.succeed(new Response(null, { status: 503 })) });
    const result = yield* withStaffSessions((register) => signIn(register).pipe(Effect.as('measurement'))).pipe(
      server.provide,
    );
    expect(result).toEqual({ failedSignOuts: 1, value: 'measurement' });
    expect(server.signedOut).toEqual([cookie]);
  }),
);

it.effect('preserves a typed measurement failure when cleanup also fails', () =>
  Effect.gen(function* failedUse() {
    const server = shell({ signOut: Effect.succeed(new Response(null, { status: 503 })) });
    const original = { _tag: 'MeasurementFailed' } as const;
    const use = (register: RegisterSignOut) => signIn(register).pipe(Effect.andThen(Effect.fail(original)));
    expect(yield* withStaffSessions(use).pipe(server.provide, Effect.flip)).toBe(original);
    expect(server.signedOut).toEqual([cookie]);
  }),
);

it.effect('preserves the company rejection even if sign-out also fails', () =>
  Effect.gen(function* failedSelection() {
    const server = shell({
      selection: Effect.succeed(new Response(null, { status: 403 })),
      signOut: Effect.succeed(new Response(null, { status: 503 })),
    });
    const failure = yield* withStaffSessions(signIn).pipe(server.provide, Effect.flip);
    expect(failure.reason).toBe('company selection of staff answered 403');
    expect(server.signedOut).toEqual([cookie]);
  }),
);

it.effect('signs out a mismatched or malformed sign-in before selecting a company', () =>
  Effect.gen(function* rejectedIdentity() {
    for (const signInIdentity of [
      { ...identity, email: 'other@example.test' },
      { ...identity, tenantId: identity.principalId },
      {},
    ]) {
      const server = shell({ signInIdentity });
      const failure = yield* withStaffSessions(signIn).pipe(server.provide, Effect.flip);
      expect(failure).toBeInstanceOf(CapacityTargetError);
      expect(server.selections()).toBe(0);
      expect(server.signedOut).toEqual([cookie]);
    }
  }),
);

it.effect('signs out on interruption during setup without replacing the interruption', () =>
  Effect.gen(function* interruptedSetup() {
    const selecting = yield* Deferred.make<boolean>();
    const server = shell({
      selection: Deferred.succeed(selecting, true).pipe(Effect.andThen(Effect.never)),
      signOut: Effect.succeed(new Response(null, { status: 503 })),
    });
    const fiber = yield* withStaffSessions(signIn).pipe(server.provide, Effect.forkChild);
    yield* Deferred.await(selecting);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(server.signedOut).toEqual([cookie]);
  }),
);

it.effect('bounds a stalled sign-out at ten seconds independently of the attempt timeout', () =>
  Effect.gen(function* boundedCleanup() {
    const closing = yield* Deferred.make<boolean>();
    const server = shell({ signOut: Deferred.succeed(closing, true).pipe(Effect.andThen(Effect.never)) });
    const fiber = yield* withStaffSessions(signIn).pipe(server.provide, Effect.timed, Effect.forkChild);
    yield* Deferred.await(closing);
    yield* TestClock.adjust('10 seconds');
    const [elapsed, result] = yield* Fiber.join(fiber);
    expect(Duration.toMillis(elapsed)).toBe(10_000);
    expect(result.failedSignOuts).toBe(1);
    expect(server.signedOut).toEqual([cookie]);
  }),
);

it.effect('records only the refusal status, never arbitrary error or code text from a 503', () =>
  Effect.gen(function* refusedAttempt() {
    for (const body of [{ code: 'private code' }, { error: 'private error' }]) {
      const http = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status: 503 }))),
      );
      const clients = {
        http,
        staff: new Map([[account.key, { account, client: http, compositionRevision }]]),
        storefrontToken: yield* Ref.make(Redacted.make('unused')),
      };
      const attempt = yield* runAttempt(target, clients, {
        cohort: 'ordinary',
        phase: 'mixed',
        question: {
          account: account.key,
          class: 'staff.suggestions',
          cohort: 'ordinary',
          expect: { returned: { exact: 0 } },
          id: 'staff-suggestions',
          request: { query: 'nov' },
        },
        sequence: 0,
        window: 0,
      });
      expect(attempt.outcome).toEqual({ kind: 'refused', status: 503 });
    }
  }),
);
