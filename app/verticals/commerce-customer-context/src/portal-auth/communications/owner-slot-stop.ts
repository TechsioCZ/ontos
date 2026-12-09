import { Schema } from 'effect';

/**
 * Closed reasons Auth releases nothing of an issuance. They name an Auth lifecycle fact and
 * never carry a value: no token, link, code, address or provider text can travel in one.
 * - EXPIRED / CONSUMED / REVOKED / SUPERSEDED: the issuance is no longer usable (Auth's own state; SUPERSEDED = a newer one replaced it);
 * - NOT_RESUMABLE: this runtime no longer holds the protected handoff of the issuance (a restart, another instance). The
 *   secret is never reproduced; only Auth itself can issue a new one;
 * - SLOT_NOT_DECLARED: the asked slot is not the one the issuance's own flow owns;
 * - FOREIGN_RECIPIENT: the issuance was made for another account than the named one.
 */
export const OwnerSlotStopReasonSchema = Schema.Literals([
  'CONSUMED',
  'EXPIRED',
  'FOREIGN_RECIPIENT',
  'NOT_RESUMABLE',
  'REVOKED',
  'SLOT_NOT_DECLARED',
  'SUPERSEDED',
]);

/** Expected failure: Auth releases nothing of the issuance. Nothing is reproduced and nothing is reissued. */
export class OwnerSlotStop extends Schema.TaggedError<OwnerSlotStop>()('OwnerSlotStop', {
  reason: OwnerSlotStopReasonSchema,
}) {}
