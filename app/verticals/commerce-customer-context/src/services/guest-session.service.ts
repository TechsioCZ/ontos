/**
 * The Guest session lifecycle of Customer Context: issue, expiry and revocation (#895, #1419). A session is Current
 * only for the Tenant, company and Storefront that recorded it, before its expiry and unless revoked. An unreadable
 * record is a failure, never an unknown session.
 */
import { trustedNow } from '@app/core-runtime';
import type { OperationContextUnavailable } from '@app/core-runtime';
import { Config, DateTime, Duration, Effect, Option, Schema } from 'effect';

import { GuestSessionRefSchema, guestSessionIdOf } from '../../shared/domain/guest-session.ts';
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
  Effect.all([read, trustedNow], { concurrency: 1 }).pipe(
    Effect.map(([record, now]) =>
      record.pipe(Option.filter((found) => isCurrentGuestSession(found, DateTime.toEpochMillis(now)))),
    ),
  );

export type GuestContinuityVerification =
  | { readonly outcome: 'NONE_PRESENTED' }
  | { readonly outcome: 'NOT_CURRENT' }
  | {
      readonly guestSessionId: string;
      readonly outcome: 'CURRENT';
      readonly record: GuestSessionRecord;
    };

/**
 * Verifies a presented Guest session reference against the owner's record for exactly this Storefront. A reference
 * that is malformed, unknown, expired, revoked or recorded for another Storefront is `NOT_CURRENT`; an unreadable
 * record is the reader's failure and never a `NOT_CURRENT` answer, so an unavailable owner issues nothing new.
 */
export const verifyPresentedGuestSession = <Failure>(input: {
  readonly presentedGuestSessionRef: string | undefined;
  readonly read: (query: {
    readonly guestSessionId: string;
    readonly storefrontAppId: string;
  }) => Effect.Effect<Option.Option<GuestSessionRecord>, Failure>;
  readonly storefrontAppId: string;
}): Effect.Effect<GuestContinuityVerification, Failure | OperationContextUnavailable> => {
  const { presentedGuestSessionRef, read, storefrontAppId } = input;
  if (presentedGuestSessionRef === undefined) {
    return Effect.succeed({ outcome: 'NONE_PRESENTED' });
  }
  if (!Schema.is(GuestSessionRefSchema)(presentedGuestSessionRef)) {
    return Effect.succeed({ outcome: 'NOT_CURRENT' });
  }
  const guestSessionId = guestSessionIdOf(presentedGuestSessionRef);
  return currentGuestSession(read({ guestSessionId, storefrontAppId })).pipe(
    Effect.map(
      Option.match({
        onNone: (): GuestContinuityVerification => ({ outcome: 'NOT_CURRENT' }),
        onSome: (record): GuestContinuityVerification => ({ guestSessionId, outcome: 'CURRENT', record }),
      }),
    ),
  );
};
