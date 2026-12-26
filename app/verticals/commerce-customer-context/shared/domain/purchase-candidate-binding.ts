import { Schema } from 'effect';

/**
 * The purchase candidate a resolution is for, before any Cart exists (#1950, #1960, #1930): the purchase-purpose
 * context Customer Context issued for exactly this candidate and the holder facts it needs to verify it again. A Guest
 * names its session continuity; a Counterparty buyer names the Counterparty its Principal buys for where the request
 * does not already. Every field is a claim, never a proof.
 */
export const PurchaseCandidateBindingSchema = Schema.Struct({
  candidateDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  contextRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  continuity: Schema.optionalKey(
    Schema.Struct({
      guestEvidenceRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
      guestSessionRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
    }),
  ),
  /**
   * The operation the context was issued for. Absent means `PREPARE`, which is what resolving a Quantity or Payment
   * Terms for a Cart write is; a read-only resolution names `READ`.
   */
  counterpartyResourceId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
      Schema.brand('PurchaseCandidateCounterpartyResourceId'),
      Schema.decodeTo(Schema.String),
    ),
  ),
  operation: Schema.optionalKey(Schema.Literals(['READ', 'PREPARE'])),
});
export type PurchaseCandidateBinding = typeof PurchaseCandidateBindingSchema.Type;

/** The purchase-purpose context of the candidate is not the verified one: nothing is resolved for it. */
export class PurchaseCandidateRefused extends Schema.TaggedError<PurchaseCandidateRefused>()(
  'PurchaseCandidateRefused',
  {
    reason: Schema.Literals(['CONTEXT_MISMATCH', 'CONTEXT_NOT_AUTHORIZED']),
  },
) {}
