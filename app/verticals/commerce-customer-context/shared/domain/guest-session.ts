/**
 * The Guest session Customer Context records for a visitor with no Portal account (#895, #1419). It states the Tenant,
 * selling Legal Entity, Storefront, its identity, issue and expiry time and revision, and nothing about a person.
 */
import { Schema } from 'effect';

const GUEST_SESSION_REFERENCE_PREFIX = 'ccc:guest-session:';

/** What the storefront holds and presents: the owner's reference of one session. It grants no access by itself. */
export const GuestSessionRefSchema = Schema.String.check(
  Schema.isPattern(/^ccc:guest-session:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u),
);

export const guestSessionRefOf = (guestSessionId: string): string =>
  `${GUEST_SESSION_REFERENCE_PREFIX}${guestSessionId}`;
export const guestSessionIdOf = (guestSessionRef: string): string =>
  guestSessionRef.slice(GUEST_SESSION_REFERENCE_PREFIX.length);
/** The reference of what the owner holds as evidence of the Guest: its own session record. */
export const guestEvidenceRefOf = (guestSessionId: string): string => `ccc:guest-evidence:${guestSessionId}`;
