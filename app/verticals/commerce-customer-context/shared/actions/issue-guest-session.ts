import { Schema } from 'effect';

import { GuestSessionRefSchema } from '../domain/guest-session.ts';

/** Tenant, selling Legal Entity and Storefront come only from the governed context. */
export const IssueGuestSessionPayloadSchema = Schema.Struct({});
export type IssueGuestSessionPayload = typeof IssueGuestSessionPayloadSchema.Type;

export const IssueGuestSessionResultSchema = Schema.Struct({
  expiresAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
  guestSessionRef: GuestSessionRefSchema,
  issuedAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type IssueGuestSessionResult = typeof IssueGuestSessionResultSchema.Type;

export class IssueGuestSessionRejected extends Schema.TaggedError<IssueGuestSessionRejected>()(
  'IssueGuestSessionRejected',
  {
    code: Schema.Literals(['GUEST_SESSION_NOT_PERMITTED', 'GUEST_SESSION_UNAVAILABLE']),
    reason: Schema.String,
    retryable: Schema.Boolean,
  },
) {}
