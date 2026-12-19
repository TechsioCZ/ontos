import { randomUUID } from 'node:crypto';

import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { eq, inArray, sql } from 'drizzle-orm';
import { Cause, Deferred, Effect, Exit, Fiber, Redacted, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { staffSignInLimits } from '../../api/auth/db/schema.ts';
import { reserveStaffSignIn, staffSignInDigest } from '../../api/auth/db/staff-sign-in-throttle.ts';
import { StaffSignInThrottled } from '../../api/auth/errors.ts';

it.live('shares one atomic staff budget across pools and never refunds a newer window', () =>
  Effect.scoped(
    Effect.gen(function* concurrentSignIns() {
      const { runtime } = yield* loadDatabaseConnectionPair();
      const first = yield* makeAuthDatabase(runtime);
      const second = yield* makeAuthDatabase(runtime);
      const secret = Redacted.make(randomUUID());
      const email = 'unknown@example.test';
      const other = 'other@example.test';
      const digest = staffSignInDigest(email, secret);
      const otherDigest = staffSignInDigest(other, secret);
      const subject = eq(staffSignInLimits.subjectDigest, digest);
      yield* Effect.addFinalizer(() =>
        first.executor
          .delete(staffSignInLimits)
          .where(inArray(staffSignInLimits.subjectDigest, [digest, otherDigest]))
          .pipe(Effect.orDie),
      );

      const claims = yield* Effect.all(
        Array.from({ length: 10 }, (_, index) =>
          Effect.exit(
            index % 2 === 0
              ? reserveStaffSignIn(first.executor, email, secret)
              : reserveStaffSignIn(second.executor, ` ${email.toUpperCase()} `, secret),
          ),
        ),
        { concurrency: 2 },
      );
      const accepted = claims.filter(Exit.isSuccess);
      expect(accepted).toHaveLength(5);
      for (const refused of claims.filter(Exit.isFailure)) {
        expect(Schema.is(StaffSignInThrottled)(Cause.squash(refused.cause))).toBe(true);
      }
      const readBudget = first.executor.select().from(staffSignInLimits).where(subject);
      const full = yield* readBudget;
      expect(full).toMatchObject([{ attempts: 5, subjectDigest: digest }]);
      const denied = yield* Effect.flip(reserveStaffSignIn(second.executor, email, secret));
      expect(Schema.is(StaffSignInThrottled)(denied)).toBe(true);
      expect(yield* readBudget).toEqual(full);

      // One successful verification frees just its own slot. A different login is independent.
      const [success, slow] = accepted;
      assert.isDefined(success);
      assert.isDefined(slow);
      yield* success.value.release;
      expect(yield* readBudget).toMatchObject([{ attempts: 4 }]);
      yield* reserveStaffSignIn(second.executor, other, secret);
      yield* first.executor
        .update(staffSignInLimits)
        .set({ expiresAt: sql`now() - interval '1 day'` })
        .where(inArray(staffSignInLimits.subjectDigest, [digest, otherDigest]));
      yield* reserveStaffSignIn(second.executor, email, secret);
      yield* slow.value.release;
      expect(yield* readBudget).toMatchObject([{ attempts: 1 }]);
      expect(
        yield* first.executor.select().from(staffSignInLimits).where(eq(staffSignInLimits.subjectDigest, otherDigest)),
      ).toHaveLength(0);
    }),
  ),
);

it.live('opens a new window when a full budget expires while the reservation waits for its lock', () =>
  Effect.scoped(
    Effect.gen(function* waitingReservation() {
      const { runtime } = yield* loadDatabaseConnectionPair();
      const first = yield* makeAuthDatabase(runtime);
      const second = yield* makeAuthDatabase(runtime);
      const secret = Redacted.make(randomUUID());
      const email = 'waiting@example.test';
      const subjectDigest = staffSignInDigest(email, secret);
      const subject = eq(staffSignInLimits.subjectDigest, subjectDigest);
      yield* Effect.addFinalizer(() => first.executor.delete(staffSignInLimits).where(subject).pipe(Effect.orDie));
      yield* first.executor.insert(staffSignInLimits).values({
        attempts: 5,
        expiresAt: sql`clock_timestamp() + interval '1 minute'`,
        subjectDigest,
      });
      const locked = yield* Deferred.make<boolean>();
      const waiter = yield* Deferred.await(locked).pipe(
        Effect.andThen(reserveStaffSignIn(second.executor, email, secret)),
        Effect.forkChild,
      );
      yield* first.executor.transaction((tx) =>
        Effect.gen(function* expireWhileBlocked() {
          yield* tx.select().from(staffSignInLimits).where(subject).for('update');
          yield* Deferred.succeed(locked, true);
          // Set expiry strictly after the waiting statement started, without racing a timer.
          let blocked = false;
          for (let probe = 0; probe < 100 && !blocked; probe += 1) {
            const rows = yield* tx.execute(
              sql`select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`,
              'objects',
            );
            blocked = rows.length > 0;
          }
          expect(blocked).toBe(true);
          yield* tx
            .update(staffSignInLimits)
            .set({ expiresAt: sql`clock_timestamp()` })
            .where(subject);
        }),
      );
      yield* Fiber.join(waiter);
      expect(yield* first.executor.select().from(staffSignInLimits).where(subject)).toMatchObject([{ attempts: 1 }]);
    }),
  ),
);
