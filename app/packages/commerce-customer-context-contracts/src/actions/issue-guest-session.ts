import { Schema } from 'effect';

import { GuestSessionRefSchema } from '../domain/guest-session.ts';

/**
 * Tenant, selling Legal Entity and Storefront come only from the governed context. A caller that already holds a
 * Guest session presents its reference so that one operation verifies it or, when it is no longer Current, issues a
 * new one (#1931): the first insert of a Cart needs no preparatory call. The reference is a claim to verify; it is
 * never an authority of its own.
 */
export const IssueGuestSessionPayloadSchema = Schema.Struct({
  presentedGuestSessionRef: Schema.optionalKey(GuestSessionRefSchema),
});
export type IssueGuestSessionPayload = typeof IssueGuestSessionPayloadSchema.Type;

/**
 * `ISSUED`: no session was presented. `VERIFIED`: the presented session is Current for this Storefront and is the one
 * returned, unchanged. `REPLACED_NOT_CURRENT`: the presented session is expired, revoked, foreign or unknown, a new
 * session was issued, and the earlier continuity is lost: it opens nothing the earlier session held.
 */
export const GuestContinuityOutcomeSchema = Schema.Literals(['ISSUED', 'VERIFIED', 'REPLACED_NOT_CURRENT']);

export const IssueGuestSessionResultSchema = Schema.Struct({
  continuity: GuestContinuityOutcomeSchema,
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
