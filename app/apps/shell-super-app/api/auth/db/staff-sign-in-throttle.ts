import { recoverSqlTransactionError } from '@app/core-runtime';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { sql } from 'drizzle-orm';
import { Effect, Redacted } from 'effect';

import { staffSignInLimits } from './schema.ts';
import type { AuthDatabaseExecutor } from './types.ts';
import { AuthenticationUnavailableError, StaffSignInThrottled } from '../errors.ts';

const MAX_ATTEMPTS = 5;
const WINDOW_SECONDS = 60;

const unavailable = () => Effect.fail(new AuthenticationUnavailableError({ reason: 'database_unavailable' }));
const releaseFailed = () => Effect.logWarning('Could not release a successful staff sign-in attempt');

// The Shell has no trusted client address. Use the same key for every spelling of the attempted
// login, known or unknown, independent of forwarded headers and before any account lookup.
export const staffSignInDigest = (email: string, secret: Redacted.Redacted) =>
  bytesToHex(
    hmac(sha256, secret.pipe(Redacted.value, utf8ToBytes), utf8ToBytes(`staff-sign-in\0${email.trim().toLowerCase()}`)),
  );

/**
 * Better Auth's router limiter does not run for server-side signInEmail. Reserve before starting
 * that promise. PostgreSQL serializes the guarded upsert per digest; blocked attempts neither
 * write nor move the deadline. Sweep a bounded batch of other expired keys on opening a window.
 */
export const reserveStaffSignIn = Effect.fn('StaffSignIn.reserve')(function* reserveStaffSignInEffect(
  executor: Pick<AuthDatabaseExecutor, 'execute'>,
  email: string,
  secret: Redacted.Redacted,
) {
  const digest = staffSignInDigest(email, secret);
  // Only the conflict arm references locked_time. PostgreSQL first demands it after locking
  // the conflicting tuple, then shares that sample across the guard and both assignments.
  const [reservation] = yield* executor
    .execute<{ readonly window_end: string }>(
      sql`with locked_time as materialized (select clock_timestamp() as sampled_at), reserved as (
        insert into ${staffSignInLimits} as budget (subject_digest, attempts, expires_at)
        values (${digest}, 1, clock_timestamp() + make_interval(secs => ${WINDOW_SECONDS}))
        on conflict (subject_digest) do update set
          attempts = case when budget.expires_at <= (select sampled_at from locked_time)
            then 1 else budget.attempts + 1 end,
          expires_at = case when budget.expires_at <= (select sampled_at from locked_time)
            then (select sampled_at from locked_time) + make_interval(secs => ${WINDOW_SECONDS})
            else budget.expires_at end
        where budget.expires_at <= (select sampled_at from locked_time) or budget.attempts < ${MAX_ATTEMPTS}
        returning expires_at::text as window_end, attempts
      ), swept as (
        delete from ${staffSignInLimits} where subject_digest in (
          select subject_digest from ${staffSignInLimits}
          where (select attempts from reserved) = 1
            and expires_at <= statement_timestamp() and subject_digest <> ${digest}
          order by expires_at limit 16 for update skip locked
        )
      )
      select window_end from reserved`,
      'objects',
    )
    .pipe(
      recoverSqlTransactionError,
      Effect.catchTags({ EffectDrizzleQueryError: unavailable, SqlError: unavailable }),
    );
  if (reservation === undefined) {
    return yield* new StaffSignInThrottled({ retryAfterSeconds: WINDOW_SECONDS });
  }

  // Return only this successful attempt, never concurrent failures or a later window's slot.
  // Keep PostgreSQL's full timestamp precision. A failed refund expires without losing the session.
  const release = executor
    .execute(
      sql`update ${staffSignInLimits} set attempts = attempts - 1
        where subject_digest = ${digest} and expires_at = ${reservation.window_end}::timestamptz
          and expires_at > clock_timestamp() and attempts > 0`,
      'objects',
    )
    .pipe(
      recoverSqlTransactionError,
      // Cancellation starts at 2s; sql-pg can take another 5s to drain before sign-in resumes.
      Effect.timeout('2 seconds'),
      Effect.asVoid,
      Effect.catchTags({
        EffectDrizzleQueryError: releaseFailed,
        SqlError: releaseFailed,
        TimeoutError: releaseFailed,
      }),
    );
  return { release };
});
