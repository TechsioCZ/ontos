import { randomBytes, randomUUID } from 'node:crypto';

import { loadDatabaseConnectionPair, PrincipalResolver } from '@app/core-runtime';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { CoreDatabase, DATABASE_POOLS, makeCoreDatabase } from '@app/core-runtime/db/client';
import { captureRequestEvidence, CurrentRequestEvidence } from '@app/core-runtime/http/request-evidence';
import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { NodeCrypto } from '@effect/platform-node';
import { and, asc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Option, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpRouter } from 'effect/http';

import { AuthConfig, loadAuthConfig } from '../../api/auth/config.ts';
import { AuthDatabase, makeAuthDatabase } from '../../api/auth/db/client.ts';
import {
  account,
  oauthAccessToken,
  oauthClient,
  oauthRefreshToken,
  session,
  staffSecurityEvents,
  user,
  verification,
} from '../../api/auth/db/schema.ts';
import { staffSignInDigest } from '../../api/auth/db/staff-sign-in-throttle.ts';
import { setAuthWriteAttribution } from '../../api/auth/db/write-attribution.ts';
import { makeSupportAuthProvider, makeSupportImpersonationStore } from '../../api/auth/impersonation-service.ts';
import { InvitationTransportLive } from '../../api/auth/invitation/transport.ts';
import { AuthenticationService } from '../../api/auth/service.ts';
import { ensureStageAccountAuthUser } from '../../api/auth/stage-accounts-bootstrap-runtime-infrastructure.ts';
import { makeShellTestAccessGate } from '../support/access-decision-double.ts';
import { makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';
import { shellTestAuthentication } from '../support/shell-authentication.ts';

const EDGE = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';
/** Like a browser: the last value of a name wins. */
const cookieOf = ({ setCookieHeaders }: { readonly setCookieHeaders: readonly string[] }) => {
  const jar = new Map<string, string>();
  for (const header of setCookieHeaders) {
    const [pair = ''] = header.split(';', 1);
    jar.set(pair.slice(0, pair.indexOf('=')), pair);
  }
  return [...jar.values()].join('; ');
};
const from = (path: string, realIp: string) =>
  captureRequestEvidence({
    cookies: {},
    headers: { 'user-agent': EDGE, 'x-real-ip': realIp },
    method: 'POST',
    peerAddress: Option.none(),
    url: path,
  });
const inOneHour = sql<Date>`now() + interval '1 hour'`;

type Person = Readonly<Record<'email' | 'id' | 'password', string>>;
interface SessionPause {
  beforeSession: Effect.Effect<void>;
}

/** The real service, provider, adapter and triggers; only the resolution of a principal is a double. */
const world = Effect.gen(function* credentialWorld() {
  const connections = yield* loadDatabaseConnectionPair();
  const persistence = yield* makeAuthDatabase(connections.runtime);
  const admin = (yield* makeAuthDatabase(connections.admin)).executor;
  const config = { ...(yield* loadAuthConfig()), connectionString: connections.runtime.connectionString };
  const principal = {
    authBindingId: randomUUID(),
    displayName: 'Audited',
    principalId: randomUUID(),
    principalKind: 'human' as const,
    tenantId: randomUUID(),
  };
  const pause: SessionPause = { beforeSession: Effect.void };
  const auth = yield* shellTestAuthentication({ allowFixtureSignUp: true }).pipe(
    Effect.provideService(AuthConfig, config),
    Effect.provideService(AuthDatabase, persistence),
    Effect.provideService(CoreDatabase, yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest)),
    Effect.provideService(
      PrincipalResolver,
      makePrincipalResolverDouble({
        resolveBetterAuthUserForTenant: () => Effect.succeed(principal),
        // Better Auth resolves the principal after it verified the password and before it opens the session's transaction.
        resolveDefaultBetterAuthUser: () => Effect.suspend(() => pause.beforeSession).pipe(Effect.as(principal)),
      }),
    ),
  );
  const userIds: string[] = [];
  yield* Effect.addFinalizer(() =>
    admin
      .delete(user)
      .where(inArray(user.id, userIds))
      .pipe(
        Effect.andThen(admin.delete(staffSecurityEvents).where(inArray(staffSecurityEvents.userId, userIds))),
        Effect.orDie,
      ),
  );
  const newUser = Effect.gen(function* createUser() {
    const email = `${randomUUID()}@example.test`;
    const password = randomUUID();
    const id = yield* auth.createFixtureUser(email, 'Audited', password);
    userIds.push(id);
    return { email, id, password };
  });
  const signIn = (who: Person) => auth.signIn(who.email, who.password, new Headers()).pipe(Effect.map(cookieOf));
  const signedIn = (cookie: string) =>
    auth.currentSession(new Headers({ cookie })).pipe(
      Effect.map(({ identity }) => identity !== null),
      Effect.provideService(AccessDecisionGate, makeShellTestAccessGate()),
    );
  const addSession = Effect.fnUntraced(function* insertSession(
    userId: string,
    values: Partial<typeof session.$inferInsert> = {},
  ) {
    const id = randomUUID();
    yield* admin.insert(session).values({
      expiresAt: inOneHour,
      id,
      token: randomUUID(),
      updatedAt: sql`now()`,
      userId,
      ...values,
    });
    return id;
  });
  /** Runs an operation and returns the trail it left for these users, oldest first. */
  const trailOf = Effect.fnUntraced(function* trailOf<Value, Failure, Requirements>(
    operation: Effect.Effect<Value, Failure, Requirements>,
  ) {
    const [last] = yield* admin
      .select({ at: sql<string>`coalesce(max(${staffSecurityEvents.occurredAt}), '-infinity')::text` })
      .from(staffSecurityEvents)
      .where(inArray(staffSecurityEvents.userId, userIds));
    yield* operation;
    return yield* admin
      .select()
      .from(staffSecurityEvents)
      .where(
        and(
          inArray(staffSecurityEvents.userId, userIds),
          gt(staffSecurityEvents.occurredAt, sql`${last?.at}::timestamptz`),
        ),
      )
      .orderBy(asc(staffSecurityEvents.occurredAt));
  });
  /** Sets a password through the mounted HTTP route, behind the middleware that captures the evidence. */
  const setPasswordByInvitation = Effect.fnUntraced(function* setPassword(userId: string, password: string) {
    const token = randomBytes(32).toString('base64url');
    yield* admin.insert(verification).values({
      expiresAt: inOneHour,
      id: randomUUID(),
      identifier: `reset-password:${token}`,
      value: userId,
    });
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(Layer.mergeAll(InvitationTransportLive, requestTelemetryMiddleware), {
          disableLogger: true,
        }),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const response = yield* Effect.promise(() =>
      handler(
        new Request(`${config.baseUrl}/invitation/set-password`, {
          body: JSON.stringify({ password, token }),
          headers: {
            'content-type': 'application/json',
            origin: config.baseUrl,
            'user-agent': EDGE,
            'x-real-ip': '203.0.113.66',
          },
          method: 'POST',
        }),
        Context.make(AuthenticationService, auth),
      ),
    );
    return response.status;
  });
  return {
    addSession,
    admin,
    auth,
    config,
    connections,
    newUser,
    pause,
    persistence,
    setPasswordByInvitation,
    signedIn,
    signIn,
    trailOf,
  };
});

type World = Effect.Success<typeof world>;

/** Both deployed ways to replace a staff password. */
const replacements = {
  invitation: ({ setPasswordByInvitation }: World, person: Person, password: string) =>
    setPasswordByInvitation(person.id, password).pipe(
      Effect.tap((status) => Effect.sync(() => expect(status).toBe(200))),
      Effect.asVoid,
    ),
  operator: ({ config, persistence }: World, person: Person, password: string) =>
    ensureStageAccountAuthUser(
      { authBaseUrl: config.baseUrl, authSecret: config.secret },
      { displayName: 'Audited', email: person.email, password: Redacted.make(password) },
    ).pipe(
      Effect.provideService(AuthDatabase, persistence),
      Effect.tap(({ status }) => Effect.sync(() => expect(status).toBe('password-reset'))),
      Effect.asVoid,
    ),
};

/** Stops every transaction at its first audit event: its locks are taken and its changes made, but not committed. */
const holdTrail = Effect.fnUntraced(function* holdTrail({ admin }: World) {
  const held = yield* Deferred.make<boolean>();
  const release = yield* Deferred.make<boolean>();
  const holder = yield* admin
    .transaction((transaction) =>
      transaction
        .execute(sql`lock table ${staffSecurityEvents} in share mode`, 'objects')
        .pipe(Effect.andThen(Deferred.succeed(held, true)), Effect.andThen(Deferred.await(release))),
    )
    .pipe(Effect.forkScoped);
  yield* Deferred.await(held);
  return { release: Deferred.succeed(release, true).pipe(Effect.andThen(Fiber.join(holder))) };
});
/** Waits, in the database, until exactly this many of its connections wait for a lock. */
const untilWaiting = ({ admin }: World, connections: 1 | 2) =>
  admin.execute(
    sql`do $$ begin
      for attempt in 1..1000 loop
        perform pg_stat_clear_snapshot();
        if (select count(*) from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock') = ${sql.raw(String(connections))} then
          return;
        end if;
        perform pg_sleep(0.01);
      end loop;
      raise exception 'the expected connections never waited for a lock';
    end $$`,
    'objects',
  );
const sessionsOf = ({ admin }: World, person: Person) =>
  admin.$count(session, or(eq(session.userId, person.id), eq(session.impersonatedBy, person.id)));
type Replace = (typeof replacements)[keyof typeof replacements];
const prepared = Effect.gen(function* preparedCase() {
  const here = yield* world;
  const person = yield* here.newUser;
  yield* here.admin.delete(session).where(eq(session.userId, person.id));
  return { here, next: `Aa1!${randomUUID()}`, person };
});
/** A sign-in that verified the old password and stops right before it opens its session. */
const verifiedSignIn = Effect.fnUntraced(function* verifiedSignIn(here: World, person: Person) {
  const verified = yield* Deferred.make<boolean>();
  const proceed = yield* Deferred.make<boolean>();
  here.pause.beforeSession = Deferred.succeed(verified, true).pipe(Effect.andThen(Deferred.await(proceed)));
  const attempt = yield* here.signIn(person).pipe(Effect.exit, Effect.forkScoped);
  yield* Deferred.await(verified);
  here.pause.beforeSession = Effect.void;
  return { attempt, proceed: Deferred.succeed(proceed, true) };
});

const sessionAfterReplacement = (replace: Replace) =>
  Effect.gen(function* sessionAfterReplacementCase() {
    const { here, next, person } = yield* prepared;
    const { attempt, proceed } = yield* verifiedSignIn(here, person);
    yield* replace(here, person, next);
    const digest = staffSignInDigest(person.email, Redacted.make(here.config.secret));
    const refusals = here.admin.$count(
      staffSecurityEvents,
      and(
        eq(staffSecurityEvents.subjectDigest, digest),
        eq(staffSecurityEvents.failureCode, 'InvalidCredentialsError'),
      ),
    );
    expect(yield* refusals).toBe(0);
    yield* proceed;
    const exit = yield* Fiber.join(attempt);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(yield* sessionsOf(here, person)).toBe(0);
    expect(yield* refusals).toBe(1);
    yield* here.admin.delete(staffSecurityEvents).where(eq(staffSecurityEvents.subjectDigest, digest));
    expect(yield* here.signedIn(yield* here.signIn({ ...person, password: next }))).toBe(true);
  });

const sessionDuringReplacement = (replace: Replace) =>
  Effect.gen(function* sessionDuringReplacementCase() {
    const { here, next, person } = yield* prepared;
    const { attempt, proceed } = yield* verifiedSignIn(here, person);
    // The old sessions are to end, so there is one: the replacement stops at an event with its changes uncommitted.
    yield* here.addSession(person.id);
    const trail = yield* holdTrail(here);
    const replacement = yield* replace(here, person, next).pipe(Effect.forkScoped);
    yield* untilWaiting(here, 1);
    yield* proceed;
    yield* untilWaiting(here, 2);
    yield* trail.release;
    yield* Fiber.join(replacement);
    expect(Exit.isFailure(yield* Fiber.join(attempt))).toBe(true);
    expect(yield* sessionsOf(here, person)).toBe(0);
  });

const sessionBeforeReplacement = (replace: Replace) =>
  Effect.gen(function* sessionBeforeReplacementCase() {
    const { here, next, person } = yield* prepared;
    const { attempt, proceed } = yield* verifiedSignIn(here, person);
    const trail = yield* holdTrail(here);
    yield* proceed;
    // The session is inserted but not committed, so the replacement cannot see it. It has to wait for it.
    yield* untilWaiting(here, 1);
    const replacement = yield* replace(here, person, next).pipe(Effect.forkScoped);
    yield* untilWaiting(here, 2);
    yield* trail.release;
    yield* Fiber.join(replacement);
    yield* Fiber.join(attempt);
    expect(yield* sessionsOf(here, person)).toBe(0);
  });

const impersonationOfReplacedSupporter = Effect.gen(function* impersonationOfReplacedSupporterCase() {
  const { here, next, person: supporter } = yield* prepared;
  const person = yield* here.newUser;
  const { api } = makeSupportAuthProvider({ ...here.config, supportUserIds: [supporter.id] }, here.persistence.adapter);
  const cookie = yield* here.signIn(supporter);
  const impersonate = api.impersonateUser({
    body: { userId: person.id },
    headers: new Headers({ cookie, origin: here.config.baseUrl }),
    returnHeaders: true,
  });
  yield* impersonate;
  expect(yield* sessionsOf(here, supporter)).toBe(2);
  const trail = yield* holdTrail(here);
  const replacement = yield* replacements.invitation(here, supporter, next).pipe(Effect.forkScoped);
  yield* untilWaiting(here, 1);
  const late = yield* impersonate.pipe(Effect.exit, Effect.forkScoped);
  yield* untilWaiting(here, 2);
  yield* trail.release;
  yield* Fiber.join(replacement);
  expect(Exit.isFailure(yield* Fiber.join(late))).toBe(true);
  expect(yield* sessionsOf(here, supporter)).toBe(0);
});

const replacementsTogether = Effect.gen(function* replacementsTogetherCase() {
  const { here, next, person } = yield* prepared;
  yield* here.addSession(person.id);
  // Each stops at its first event. Taking account and session in opposite orders, they would now hold one each.
  const trail = yield* holdTrail(here);
  const invitation = yield* replacements.invitation(here, person, next).pipe(Effect.forkScoped);
  yield* untilWaiting(here, 1);
  const operator = yield* replacements.operator(here, person, `${next}-later`).pipe(Effect.forkScoped);
  yield* untilWaiting(here, 2);
  yield* trail.release;
  yield* Fiber.join(invitation);
  yield* Fiber.join(operator);
  expect(yield* sessionsOf(here, person)).toBe(0);
  expect(yield* here.signedIn(yield* here.signIn({ ...person, password: `${next}-later` }))).toBe(true);
});

const replacementsUnderLoad = Effect.gen(function* replacementsUnderLoadCase() {
  const here = yield* world;
  const deadlocks = here.admin
    .execute<{ readonly n: number }>(
      sql`select pg_stat_force_next_flush(), deadlocks::int as n from pg_stat_database where datname = current_database()`,
      'objects',
    )
    .pipe(Effect.map(([row]) => row?.n));
  const before = yield* deadlocks;
  let signedInBefore = 0;
  yield* Effect.forEach(
    Array.from({ length: 24 }, (_, round) => round),
    Effect.fnUntraced(function* raceOnce(round) {
      const person = yield* here.newUser;
      yield* here.admin.delete(session).where(eq(session.userId, person.id));
      const attempts = Effect.all(
        [0, 15, 30, 45].map((delay) =>
          here.admin
            .execute(sql`select pg_sleep(${(delay + (round % 5) * 20) / 1000})`, 'objects')
            .pipe(Effect.andThen(here.signIn(person)), Effect.exit),
        ),
        { concurrency: 4 },
      );
      // Both paths at once: in different lock orders they would deadlock.
      const [outcomes] = yield* Effect.all(
        [
          attempts,
          replacements.invitation(here, person, `Aa1!${randomUUID()}`),
          replacements.operator(here, person, `Aa1!${randomUUID()}`),
        ],
        { concurrency: 3 },
      );
      signedInBefore += outcomes.filter(Exit.isSuccess).length;
      expect(yield* sessionsOf(here, person)).toBe(0);
    }),
    { concurrency: 3, discard: true },
  );
  expect(signedInBefore).toBeGreaterThan(0);
  expect(signedInBefore).toBeLessThan(96);
  expect(yield* deadlocks).toBe(before);
});

const RUNTIME = { databaseClient: expect.stringMatching(/^(?:127\.0\.0\.1|::1|[\d.:a-f]+)(?:\/\d+)?$/u) };

const invitationPassword = Effect.gen(function* invitationPasswordCase() {
  const { admin, connections, newUser, setPasswordByInvitation, trailOf } = yield* world;
  const victim = yield* newUser;
  const next = randomUUID();
  const trail = yield* trailOf(
    Effect.tap(setPasswordByInvitation(victim.id, next), (status) => Effect.sync(() => expect(status).toBe(200))),
  );
  expect(trail).toHaveLength(1);
  expect(trail[0]).toMatchObject({
    ...RUNTIME,
    databaseRole: connections.runtime.expectedRole,
    initiatorUserId: null,
    kind: 'credential_changed',
    requestEvidence: { browser: 'Edg/159', path: '/invitation/set-password', realIp: '203.0.113.66' },
    userId: victim.id,
  });
  const [stored] = yield* admin.select({ hash: account.password }).from(account).where(eq(account.userId, victim.id));
  expect(stored?.hash).toBeTypeOf('string');
  for (const secret of [next, stored?.hash ?? '']) {
    expect(JSON.stringify(trail)).not.toContain(secret);
  }
});

const passwordEndsSessions = Effect.gen(function* passwordEndsSessionsCase() {
  const { admin, newUser, setPasswordByInvitation, signedIn, signIn, trailOf } = yield* world;
  const [victim, bystander] = [yield* newUser, yield* newUser];
  yield* admin.delete(session).where(inArray(session.userId, [victim.id, bystander.id]));
  const old = [yield* signIn(victim), yield* signIn(victim)];
  const other = yield* signIn(bystander);
  const [tied] = yield* admin.select({ id: session.id }).from(session).where(eq(session.userId, victim.id)).limit(1);
  const clientId = randomUUID();
  yield* Effect.acquireRelease(
    admin.insert(oauthClient).values({ clientId, id: clientId, redirectUris: ['https://app.example.test/callback'] }),
    () => admin.delete(oauthClient).where(eq(oauthClient.clientId, clientId)).pipe(Effect.orDie),
  );
  const token = { clientId, expiresAt: inOneHour, sessionId: tied?.id ?? null, userId: victim.id };
  yield* admin.insert(oauthRefreshToken).values([
    { ...token, id: `browser-${clientId}`, scopes: ['openid'], token: randomUUID() },
    { ...token, id: `offline-${clientId}`, scopes: ['openid', 'offline_access'], token: randomUUID() },
  ]);
  yield* admin.insert(oauthAccessToken).values({ ...token, id: clientId, scopes: ['openid'], token: randomUUID() });

  const password = randomUUID();
  const trail = yield* trailOf(
    Effect.tap(setPasswordByInvitation(victim.id, password), (status) => Effect.sync(() => expect(status).toBe(200))),
  );
  for (const cookie of old) {
    expect(yield* signedIn(cookie)).toBe(false);
  }
  expect(yield* signedIn(other)).toBe(true);
  expect(yield* signedIn(yield* signIn({ ...victim, password }))).toBe(true);

  expect(trail.map(({ kind }) => kind)).toEqual(['session_deleted', 'session_deleted', 'credential_changed']);
  for (const event of trail) {
    expect(event).toMatchObject({ initiatorUserId: null, userId: victim.id });
    expect(event.requestEvidence).toEqual(trail[0]?.requestEvidence);
  }
  expect(trail[0]?.requestEvidence).toMatchObject({ browser: 'Edg/159', realIp: '203.0.113.66' });

  // Nothing an app could still use is kept, offline access included; `password-connected-apps` proves the connections.
  for (const table of [oauthAccessToken, oauthRefreshToken]) {
    expect(yield* admin.$count(table, eq(table.clientId, clientId))).toBe(0);
  }
});

const passwordKeptWhenSessionsStay = Effect.gen(function* passwordKeptWhenSessionsStayCase() {
  const { admin, newUser, setPasswordByInvitation, signedIn, signIn, trailOf } = yield* world;
  const victim = yield* newUser;
  const cookie = yield* signIn(victim);
  const trigger = sql.identifier(`refuse_end_${randomBytes(6).toString('hex')}`);
  expect(victim.id).toMatch(/^[A-Za-z0-9]+$/u);
  const quotedId = `'${victim.id}'`;
  // This built-in trigger function raises on any DELETE, so ending this one user's sessions fails.
  const refuseToEndSessions = sql`create trigger ${trigger} before delete on auth.session for each row when (old.user_id = ${sql.raw(quotedId)}) execute function suppress_redundant_updates_trigger()`;
  const password = randomUUID();
  const trail = yield* trailOf(
    Effect.acquireUseRelease(
      admin.execute(refuseToEndSessions, 'objects'),
      () =>
        Effect.tap(setPasswordByInvitation(victim.id, password), (status) =>
          Effect.sync(() => expect(status).toBeGreaterThanOrEqual(500)),
        ),
      () => admin.execute(sql`drop trigger ${trigger} on auth.session`, 'objects').pipe(Effect.orDie),
    ),
  );
  expect(trail).toEqual([]);
  expect(yield* signedIn(cookie)).toBe(true);
  expect(yield* signedIn(yield* signIn(victim))).toBe(true);
  expect(Exit.isFailure(yield* Effect.exit(signIn({ ...victim, password })))).toBe(true);
});

const endedSessions = Effect.gen(function* endedSessionsCase() {
  const { addSession, auth, config, newUser, persistence, signedIn, signIn, trailOf } = yield* world;
  const person = yield* newUser;
  const signOutEvidence = yield* from('/auth/sign-out', '192.0.2.7');

  const leaving = yield* signIn(person);
  const signOut = yield* trailOf(
    auth
      .signOut(new Headers({ cookie: leaving, origin: config.baseUrl }))
      .pipe(Effect.provideService(CurrentRequestEvidence, signOutEvidence)),
  );
  expect(signOut.find(({ kind }) => kind === 'session_deleted')).toMatchObject({
    initiatorUserId: person.id,
    requestEvidence: signOutEvidence,
  });

  const caller = yield* signIn(person);
  yield* addSession(person.id);
  yield* addSession(person.id);
  const revokeEvidence = yield* from('/revoke-sessions', '198.51.100.9');
  const endpoint = auth.oauth;
  if (endpoint === undefined) {
    expect.unreachable('Missing native Better Auth endpoint');
  }
  const revoked = yield* trailOf(
    endpoint
      .handler(
        new Request(`${endpoint.issuer}/revoke-sessions`, {
          headers: { cookie: caller, origin: config.baseUrl },
          method: 'POST',
        }),
      )
      .pipe(
        Effect.tap((response) => Effect.sync(() => expect(response.status).toBe(200))),
        Effect.provideService(CurrentRequestEvidence, revokeEvidence),
      ),
  );
  expect(revoked).toHaveLength(3);
  for (const event of revoked) {
    expect(event).toMatchObject({
      initiatorUserId: person.id,
      kind: 'session_deleted',
      requestEvidence: revokeEvidence,
    });
  }

  const supporter = randomUUID();
  const supported = yield* addSession(person.id, { impersonatedBy: supporter });
  const support = yield* trailOf(
    makeSupportImpersonationStore(persistence.executor)
      .deleteSession(supported)
      .pipe(Effect.provideService(CurrentRequestEvidence, revokeEvidence)),
  );
  expect(support).toHaveLength(1);
  expect(support[0]).toMatchObject({
    impersonatorId: supporter,
    initiatorUserId: supporter,
    kind: 'session_deleted',
    requestEvidence: revokeEvidence,
  });

  // Nobody ends an expired session: the next read only cleans it up.
  const stale = yield* signIn(person);
  yield* persistence.executor
    .update(session)
    .set({ expiresAt: new Date(0) })
    .where(eq(session.userId, person.id));
  const expired = yield* trailOf(signedIn(stale));
  expect(expired).toHaveLength(1);
  expect(expired[0]).toMatchObject({ initiatorUserId: null, kind: 'session_expired' });
});

const supportImpersonation = Effect.gen(function* supportImpersonationCase() {
  const { config, newUser, persistence, signIn, trailOf } = yield* world;
  const [supporter, person] = [yield* newUser, yield* newUser];
  const { api } = makeSupportAuthProvider({ ...config, supportUserIds: [supporter.id] }, persistence.adapter);
  const started = yield* api.impersonateUser({
    body: { userId: person.id },
    headers: new Headers({ cookie: yield* signIn(supporter), origin: config.baseUrl }),
    returnHeaders: true,
  });
  const requestEvidence = yield* from('/support/stop', '192.0.2.44');
  const cookie = cookieOf({ setCookieHeaders: started.headers.getSetCookie() });
  const trail = yield* trailOf(
    api
      .stopImpersonating({ headers: new Headers({ cookie, origin: config.baseUrl }), returnHeaders: true })
      .pipe(Effect.provideService(CurrentRequestEvidence, requestEvidence)),
  );
  expect(trail).toHaveLength(1);
  expect(trail[0]).toMatchObject({
    impersonatorId: supporter.id,
    initiatorUserId: supporter.id,
    kind: 'session_deleted',
    requestEvidence,
    userId: person.id,
  });
});

const operatorPassword = Effect.gen(function* operatorPasswordCase() {
  const { addSession, config, newUser, persistence, trailOf } = yield* world;
  const person = yield* newUser;
  yield* addSession(person.id);
  const trail = yield* trailOf(
    ensureStageAccountAuthUser(
      { authBaseUrl: config.baseUrl, authSecret: config.secret },
      { displayName: 'Audited', email: person.email, password: Redacted.make(`Aa1!${randomUUID()}`) },
    ).pipe(Effect.provideService(AuthDatabase, persistence)),
  );
  expect(trail.map(({ kind }) => kind)).toEqual(['credential_changed', 'session_deleted']);
  for (const event of trail) {
    expect(event).toMatchObject({
      databaseApplication: 'ontos-stage-accounts-bootstrap',
      initiatorUserId: null,
      requestEvidence: null,
    });
  }
});

const directSql = Effect.gen(function* directSqlCase() {
  const { addSession, admin, connections, newUser, trailOf } = yield* world;
  const person = yield* newUser;
  yield* addSession(person.id);
  const role = `audit_probe_${randomBytes(6).toString('hex')}`;
  const secret = randomBytes(16).toString('hex');
  const bySql = randomUUID();
  const quoted = `'${secret}'`;
  const name = sql.identifier(role);
  yield* Effect.acquireRelease(
    admin.execute(sql`create role ${name} login password ${sql.raw(quoted)}`, 'objects'),
    () =>
      admin
        .execute(sql`drop owned by ${name}`, 'objects')
        .pipe(Effect.andThen(admin.execute(sql`drop role ${name}`, 'objects')), Effect.orDie),
  );
  yield* admin.execute(sql`grant usage on schema auth to ${name}`, 'objects');
  yield* admin.execute(sql`grant select, update, delete on auth.session, auth.account to ${name}`, 'objects');
  const url = new URL(connections.runtime.connectionString);
  url.username = role;
  url.password = secret;
  url.searchParams.set('application_name', 'psql-probe');
  const trail = yield* trailOf(
    Effect.scoped(
      Effect.gen(function* probe() {
        const database = yield* makeAuthDatabase({ connectionString: url.href, expectedRole: role });
        yield* database.executor.update(account).set({ password: bySql }).where(eq(account.userId, person.id));
        yield* database.executor.delete(session).where(eq(session.userId, person.id));
        yield* database.executor.update(account).set({ password: null }).where(eq(account.userId, person.id));
        yield* database.executor.update(account).set({ password: bySql }).where(eq(account.userId, person.id));
        yield* database.executor.delete(account).where(eq(account.userId, person.id));
      }),
    ),
  );
  expect(trail.map(({ kind }) => kind)).toEqual([
    'credential_changed',
    'session_deleted',
    'credential_removed',
    'credential_created',
    'credential_removed',
  ]);
  for (const event of trail) {
    expect(event).toMatchObject({
      ...RUNTIME,
      databaseRole: role,
      initiatorUserId: null,
      requestEvidence: null,
    });
  }
  expect(JSON.stringify(trail)).not.toContain(bySql);
});

const truncated = Effect.gen(function* truncatedCase() {
  const { admin } = yield* world;
  // The suite shares this database, so the truncation is rolled back once its trail was read.
  const kinds = yield* admin
    .transaction((transaction) =>
      Effect.gen(function* truncateAndRead() {
        yield* transaction.execute(sql`truncate auth.session, auth.account cascade`, 'objects');
        const rows = yield* transaction
          .select({ kind: staffSecurityEvents.kind, role: staffSecurityEvents.databaseRole })
          .from(staffSecurityEvents)
          .where(
            or(
              eq(staffSecurityEvents.kind, 'sessions_truncated'),
              eq(staffSecurityEvents.kind, 'credentials_truncated'),
            ),
          );
        return yield* Effect.fail({ rows });
      }),
    )
    .pipe(Effect.flip);
  const [{ role } = { role: null }] = yield* admin.execute<{ role: string }>(
    sql`select session_user::text as role`,
    'objects',
  );
  expect('rows' in kinds ? kinds.rows.toSorted((a, b) => a.kind.localeCompare(b.kind)) : kinds).toEqual([
    { kind: 'credentials_truncated', role },
    { kind: 'sessions_truncated', role },
  ]);
});

const malformedEvidence = Effect.gen(function* malformedEvidenceCase() {
  const { addSession, newUser, persistence, trailOf } = yield* world;
  const person = yield* newUser;
  for (const stated of ['{"browser": ', String.raw`{"path": "\u0000"}`, '"text"', 'null']) {
    yield* addSession(person.id);
    const trail = yield* trailOf(
      persistence.executor.transaction((transaction) =>
        Effect.gen(function* changeWithMalformedEvidence() {
          yield* transaction.execute(sql`select set_config('ontos.request_evidence', ${stated}, true)`, 'objects');
          yield* transaction.update(account).set({ password: randomUUID() }).where(eq(account.userId, person.id));
          yield* transaction.delete(session).where(eq(session.userId, person.id));
        }),
      ),
    );
    expect(trail.map(({ kind, requestEvidence }) => ({ kind, requestEvidence }))).toEqual([
      { kind: 'credential_changed', requestEvidence: null },
      { kind: 'session_deleted', requestEvidence: null },
    ]);
  }
});

const unencodableEvidence = Effect.gen(function* unencodableEvidenceCase() {
  const { addSession, newUser, persistence, trailOf } = yield* world;
  const person = yield* newUser;
  const evidence = yield* from('/auth/sign-out', '192.0.2.9');
  const logs: string[] = [];
  const loggers = new Set([
    Logger.make((entry) => {
      logs.push(JSON.stringify(Logger.formatStructured.log(entry)));
    }),
  ]);
  /** A field no type allows, as a later change could add it: undefined unless a value is given. */
  const withField = (field: string, value?: bigint | typeof evidence) => {
    const changed = { ...evidence };
    Reflect.set(changed, field, value);
    return changed;
  };
  const signOutWith = (requestEvidence: typeof evidence) =>
    Effect.gen(function* endSession() {
      yield* addSession(person.id);
      const trail = yield* trailOf(
        persistence.executor.transaction((transaction) =>
          setAuthWriteAttribution(transaction, { initiatorUserId: person.id, requestEvidence }).pipe(
            Effect.andThen(transaction.delete(session).where(eq(session.userId, person.id))),
          ),
        ),
      );
      return trail.map((event) => [event.kind, event.initiatorUserId, event.requestEvidence]);
    }).pipe(Effect.provideService(Logger.CurrentLoggers, loggers));

  expect(yield* signOutWith(withField('later'))).toEqual([['session_deleted', person.id, evidence]]);
  expect(yield* signOutWith(withField('later', withField('hint')))).toEqual([
    ['session_deleted', person.id, { ...evidence, later: evidence }],
  ]);
  expect(logs).toEqual([]);
  expect(yield* signOutWith(withField('later', 1n))).toEqual([['session_deleted', person.id, null]]);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain('Request evidence could not be encoded');
  expect(logs[0]).not.toContain('192.0.2.9');
});

const pooledConnection = Effect.gen(function* pooledConnectionCase() {
  const { addSession, newUser, persistence, trailOf } = yield* world;
  const [first, second] = [yield* newUser, yield* newUser];
  const ended = { first: yield* addSession(first.id), second: yield* addSession(second.id) };
  const requestEvidence = yield* from('/first', '192.0.2.7');
  const endSession = (id: string, attributed: boolean) =>
    persistence.executor.transaction((transaction) =>
      Effect.gen(function* endInTransaction() {
        if (attributed) {
          yield* setAuthWriteAttribution(transaction, {
            applicationName: 'first-tool',
            initiatorUserId: first.id,
            requestEvidence,
          });
        }
        yield* transaction.delete(session).where(eq(session.id, id));
        const [connection] = yield* transaction.execute<{ pid: number }>(
          sql`select pg_backend_pid() as pid`,
          'objects',
        );
        return connection?.pid;
      }),
    );
  const pids: (number | undefined)[] = [];
  const trail = yield* trailOf(
    Effect.gen(function* consecutive() {
      pids.push(yield* endSession(ended.first, true), yield* endSession(ended.second, false));
    }),
  );
  expect(pids[0]).toBeTypeOf('number');
  expect(pids[1]).toBe(pids[0]);
  expect(trail).toHaveLength(2);
  expect(trail[0]).toMatchObject({
    databaseApplication: 'first-tool',
    initiatorUserId: first.id,
    requestEvidence,
  });
  expect(trail[1]).toMatchObject({ initiatorUserId: null, requestEvidence: null, sessionId: ended.second });
  expect(trail[1]?.databaseApplication).not.toBe('first-tool');
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('staff credential events', (live) => {
  live.effect('records a password set by invitation with the address and browser, and without a password', () =>
    Effect.scoped(invitationPassword),
  );
  live.effect('ends every session of an account whose password is set, and nobody else’s', () =>
    Effect.scoped(passwordEndsSessions),
  );
  live.effect('keeps the old password when its sessions cannot be ended', () =>
    Effect.scoped(passwordKeptWhenSessionsStay),
  );
  for (const [name, replace] of Object.entries(replacements)) {
    live.effect(`refuses a session for the old password after the ${name} replaced it`, () =>
      Effect.scoped(sessionAfterReplacement(replace)),
    );
    live.effect(`refuses a session for the old password while the ${name} replaces it`, () =>
      Effect.scoped(sessionDuringReplacement(replace)),
    );
    live.effect(`ends a session still being committed when the ${name} replaces the password`, () =>
      Effect.scoped(sessionBeforeReplacement(replace)),
    );
  }
  live.effect('ends and refuses impersonations of a supporter whose password is replaced', () =>
    Effect.scoped(impersonationOfReplacedSupporter),
  );
  live.effect('never deadlocks an invitation with the operator tool', () => Effect.scoped(replacementsTogether));
  live.effect('leaves no old session and no deadlock when sign-ins and both replacements race', () =>
    Effect.scoped(replacementsUnderLoad),
  );
  live.effect('names who ended a session: sign-out, bulk revocation, support and expiry', () =>
    Effect.scoped(endedSessions),
  );
  live.effect('names the supporter, not the impersonated person, who stops an impersonation', () =>
    Effect.scoped(supportImpersonation),
  );
  live.effect('names the operator tool that sets a password without a request', () => Effect.scoped(operatorPassword));
  live.effect('records direct SQL under its own database login, which needs no right to the trail', () =>
    Effect.scoped(directSql),
  );
  live.effect('records TRUNCATE of the sessions and the accounts', () => Effect.scoped(truncated));
  live.effect('keeps the change and the event when the stated evidence is malformed', () =>
    Effect.scoped(malformedEvidence),
  );
  live.effect('ends a session whose evidence cannot be encoded, and logs that without the evidence', () =>
    Effect.scoped(unencodableEvidence),
  );
  live.effect('never carries one person to the next transaction of the same pooled connection', () =>
    Effect.scoped(pooledConnection),
  );
});
