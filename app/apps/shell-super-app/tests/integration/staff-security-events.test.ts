import { randomUUID } from 'node:crypto';

import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { captureRequestEvidence, CurrentRequestEvidence } from '@app/core-runtime/http/request-evidence';
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Exit, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { session, staffSecurityEvents, user } from '../../api/auth/db/schema.ts';
import { auditStaffSignIn, StaffSessionObserver } from '../../api/auth/db/staff-security-events.ts';
import { InvalidCredentialsError } from '../../api/auth/errors.ts';

it.live('keeps who signed in, from where, and every session end after the session is gone', () =>
  Effect.scoped(
    Effect.gen(function* staffSecurityTrail() {
      const connections = yield* loadDatabaseConnectionPair();
      const runtime = (yield* makeAuthDatabase(connections.runtime)).executor;
      const admin = (yield* makeAuthDatabase(connections.admin)).executor;
      const userId = randomUUID();
      const sessionIds = [randomUUID(), randomUUID()] as const;
      const digest = randomUUID();
      const own = or(eq(staffSecurityEvents.userId, userId), eq(staffSecurityEvents.subjectDigest, digest));
      yield* Effect.addFinalizer(() =>
        admin
          .delete(user)
          .where(eq(user.id, userId))
          .pipe(Effect.andThen(admin.delete(staffSecurityEvents).where(own)), Effect.orDie),
      );
      yield* runtime.insert(user).values({ email: `${userId}@example.test`, id: userId, name: 'Audited' });

      const evidence = yield* captureRequestEvidence({
        cookies: {},
        headers: { 'user-agent': 'Chrome/159.0.0.0', 'x-real-ip': '192.0.2.7' },
        method: 'POST',
        peerAddress: Option.none(),
        url: '/auth/sign-in',
      });
      const now = yield* DateTime.now;
      const signIn = Effect.gen(function* createSessions() {
        yield* runtime.insert(session).values(
          sessionIds.map((id) => ({
            expiresAt: DateTime.toDateUtc(DateTime.add(now, { hours: 1 })),
            id,
            token: randomUUID(),
            updatedAt: DateTime.toDateUtc(now),
            userId,
          })),
        );
        (yield* StaffSessionObserver)?.({ sessionId: sessionIds[0], userId });
      }).pipe(Effect.orDie);
      yield* signIn.pipe(auditStaffSignIn(runtime, digest), Effect.provideService(CurrentRequestEvidence, evidence));
      // A bulk revocation reaches no provider hook; the database still records each session it ended.
      yield* runtime.delete(session).where(inArray(session.id, sessionIds));
      yield* Effect.flip(Effect.fail(new InvalidCredentialsError()).pipe(auditStaffSignIn(runtime, digest)));

      const trail = yield* admin
        .select()
        .from(staffSecurityEvents)
        .where(own)
        .orderBy(asc(staffSecurityEvents.occurredAt));
      expect(trail.map(({ kind }) => kind)).toEqual([
        'session_created',
        'session_created',
        'sign_in_succeeded',
        'session_deleted',
        'session_deleted',
        'sign_in_failed',
      ]);
      expect(trail[2]).toMatchObject({ requestEvidence: evidence, sessionId: sessionIds[0], userId });
      expect(trail[5]).toMatchObject({ failureCode: 'InvalidCredentialsError', requestEvidence: null, userId: null });
      const [absent] = yield* admin
        .select({ isSqlNull: sql<boolean>`${staffSecurityEvents.requestEvidence} is null` })
        .from(staffSecurityEvents)
        .where(and(eq(staffSecurityEvents.kind, 'sign_in_failed'), eq(staffSecurityEvents.subjectDigest, digest)));
      expect(absent?.isSqlNull).toBe(true);

      // The application appends to the trail. It can neither read, rewrite nor erase it.
      for (const attempt of [
        runtime.select().from(staffSecurityEvents).where(own).pipe(Effect.asVoid, Effect.exit),
        runtime
          .update(staffSecurityEvents)
          .set({ failureCode: 'tampered' })
          .where(own)
          .pipe(Effect.asVoid, Effect.exit),
        runtime.delete(staffSecurityEvents).where(own).pipe(Effect.asVoid, Effect.exit),
      ]) {
        expect(Exit.isFailure(yield* attempt)).toBe(true);
      }
      expect(yield* admin.$count(staffSecurityEvents, own)).toBe(6);
    }),
  ),
);
