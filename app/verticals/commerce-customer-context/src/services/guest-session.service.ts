/**
 * The Guest session lifecycle of Customer Context: issue, expiry and revocation (#895, #1419). A session is Current
 * only for the Tenant, company and Storefront that recorded it, before its expiry and unless revoked. An unreadable
 * record is a failure, never an unknown session.
 */
import { Config, DateTime, Duration, Effect, Option, Schema } from 'effect';

import type { GuestSessionRecord } from '../persistence/guest-session-persistence.ts';

class GuestSessionLifetimeInvalid extends Schema.TaggedError<GuestSessionLifetimeInvalid>()(
  'GuestSessionLifetimeInvalid',
  { reason: Schema.String },
) {}

/** Required deployment configuration such as `24 hours`: how long an issued session lives. There is no default. */
export const guestSessionLifetime = Config.Duration('ONTOS_GUEST_SESSION_LIFETIME').pipe(
  Effect.filterOrFail(
    (lifetime) => Number.isFinite(Duration.toMillis(lifetime)) && Duration.toMillis(lifetime) > 0,
    () => new GuestSessionLifetimeInvalid({ reason: 'A Guest session lifetime must be positive and finite' }),
  ),
);

// A recorded session was issued, so `issuedAt` is not compared: another replica's clock may run slightly behind.
export const isCurrentGuestSession = (record: GuestSessionRecord, nowMillis: number): boolean =>
  !record.revoked && nowMillis < record.expiresAt;

/** What the owner's record holds, kept only while it is Current: `none` is no Current session of that identity. */
export const currentGuestSession = <Failure>(read: Effect.Effect<Option.Option<GuestSessionRecord>, Failure>) =>
  Effect.all([read, DateTime.now], { concurrency: 1 }).pipe(
    Effect.map(([record, now]) =>
      record.pipe(Option.filter((found) => isCurrentGuestSession(found, DateTime.toEpochMillis(now)))),
    ),
  );
