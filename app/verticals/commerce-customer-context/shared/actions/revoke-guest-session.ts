import { Schema } from 'effect';

import { GuestSessionRefSchema } from '../domain/guest-session.ts';

export const RevokeGuestSessionPayloadSchema = Schema.Struct({ guestSessionRef: GuestSessionRefSchema });
export type RevokeGuestSessionPayload = typeof RevokeGuestSessionPayloadSchema.Type;

export const RevokeGuestSessionResultSchema = Schema.Struct({
  guestSessionRef: GuestSessionRefSchema,
  outcome: Schema.Literals(['REVOKED', 'ALREADY_REVOKED']),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type RevokeGuestSessionResult = typeof RevokeGuestSessionResultSchema.Type;

export class RevokeGuestSessionRejected extends Schema.TaggedError<RevokeGuestSessionRejected>()(
  'RevokeGuestSessionRejected',
  {
    code: Schema.Literals(['GUEST_SESSION_NOT_FOUND', 'GUEST_SESSION_UNAVAILABLE']),
    reason: Schema.String,
    retryable: Schema.Boolean,
  },
) {}
