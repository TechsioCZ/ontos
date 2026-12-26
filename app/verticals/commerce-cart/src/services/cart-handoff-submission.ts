/**
 * The durable frozen direct submission of a Cart, as the Cart handoff Reads pass it on (E33 #2152, #2155 for E34
 * #2120, after E29 #1993 and #1996).
 *
 * Checkout's final submission is stored once by the Cart, with the exact source candidate, the review the customer
 * confirmed, its owner evidence, the holder and the Order Commitment Time T. A handoff reads that very record back: it
 * finds it only for the holder and the Cart Scope that submitted it, takes T exactly as stored and passes on the
 * confirmed terms, the service choices by reference and the evidence references, never a contact, an invoice recipient
 * or a delivery destination. A record that does not decode, or whose parts disagree, is no submission to hand over.
 */
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartHandoffOccurrence, CartHandoffSubmission } from '@app/commerce-cart-contracts/domain/cart-handoff';
import { cartScopeKey } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { CheckoutReviewSchema } from '@app/commerce-cart-contracts/domain/checkout';
import { and, eq } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { cartCheckoutSubmissions } from '../database/schema.ts';
import { CheckoutSubmissionCandidateSchema } from './checkout-store.ts';

const UNREADABLE = 'The frozen submission of the Cart could not be read';

/** The service choices of a submission while they are collected; each is set only when the customer made it. */
type HandoffChoices = {
  -readonly [Key in keyof CartHandoffSubmission['choices']]: CartHandoffSubmission['choices'][Key];
};

const unreadable = (cause?: unknown) =>
  Object.defineProperty(
    new CartChangeRejected({ code: 'cart_population_unavailable', reason: UNREADABLE, verdicts: [] }),
    'cause',
    { value: cause },
  );

const decodeStored = Schema.decodeUnknownEffect(
  Schema.Struct({
    candidate: CheckoutSubmissionCandidateSchema,
    evidence: Schema.Array(Schema.String),
    review: CheckoutReviewSchema,
  }),
);

/** The frozen direct submission and the exact occurrences it froze, for the handoff to compare with the revision. */
export interface HeldDirectSubmission {
  readonly occurrences: readonly CartHandoffOccurrence[];
  readonly submission: CartHandoffSubmission;
}

/**
 * The one frozen direct submission of a Cart, when the asker is the holder that submitted it in exactly this Cart Scope;
 * none otherwise, so a submission of another holder is not told apart from a missing one.
 */
export const heldDirectSubmission = Effect.fn('cartHandoff.heldDirectSubmission')(function* loadHeldDirectSubmission(
  transaction: ScopedTransactionExecutor,
  tenantId: string,
  input: { readonly cartId: string; readonly scope: CartScope },
) {
  const [row] = yield* transaction
    .select()
    .from(cartCheckoutSubmissions)
    .where(and(eq(cartCheckoutSubmissions.tenantId, tenantId), eq(cartCheckoutSubmissions.cartId, input.cartId)))
    .limit(1)
    .pipe(Effect.mapError(unreadable));
  const { holder } = input.scope;
  if (
    row === undefined ||
    row.scopeKey !== cartScopeKey(input.scope) ||
    (holder.kind === 'GUEST'
      ? row.holderGuestSessionRef !== holder.continuity.guestSessionRef
      : row.holderPrincipalId !== holder.principalId)
  ) {
    return Option.none<HeldDirectSubmission>();
  }
  const { candidate, evidence, review } = yield* decodeStored(row).pipe(Effect.mapError(unreadable));
  if (
    candidate.cartRef.resourceId !== input.cartId ||
    candidate.sourceRevision.revisionId !== row.sourceRevisionId ||
    candidate.closingRevision.revisionId !== row.closingRevisionId ||
    review.reviewId !== row.reviewId
  ) {
    return yield* unreadable();
  }
  // Only the service choices pass, by reference: contact, invoice recipient and destination stay in the Cart.
  const { deliveryOfferId, paymentMethodId, paymentTermId } = review.choices;
  const choices: HandoffChoices = {};
  if (deliveryOfferId !== undefined) {
    choices.deliveryOfferId = deliveryOfferId;
  }
  if (paymentMethodId !== undefined) {
    choices.paymentMethodId = paymentMethodId;
  }
  if (paymentTermId !== undefined) {
    choices.paymentTermId = paymentTermId;
  }
  const frozen: CartHandoffSubmission = {
    choices,
    closingRevision: candidate.closingRevision,
    evidence,
    orderCommitmentTime: row.orderCommitmentTime.toISOString(),
    path: 'DIRECT',
    reviewId: row.reviewId,
    sourceRevision: candidate.sourceRevision,
    submissionId: row.submissionId,
  };
  const submission: CartHandoffSubmission = review.terms === undefined ? frozen : { ...frozen, terms: review.terms };
  return Option.some<HeldDirectSubmission>({ occurrences: candidate.occurrences, submission });
});
