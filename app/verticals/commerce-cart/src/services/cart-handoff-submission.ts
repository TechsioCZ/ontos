/**
 * The durable frozen direct submission of a Cart, as the Cart handoff Reads pass it on (E33 #2152, #2155 for E34
 * #2120, after E29 #1993 and #1996).
 *
 * Checkout's final submission is stored once by the Cart, with the exact source candidate, the review the customer
 * confirmed, its owner evidence, the holder and the Order Commitment Time T. The Storefront handoff reads that record back. It
 * finds it only for the holder and the Cart Scope that submitted it, takes T exactly as stored and passes on the
 * confirmed terms, the service choices by reference and the evidence references, never a contact, an invoice recipient
 * or a delivery destination. A record that does not decode, or whose parts disagree, is no submission to hand over.
 */
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartHandoffOccurrence, CartHandoffSubmission } from '@app/commerce-cart-contracts/domain/cart-handoff';
import { cartScopeKey } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { PricingProposedTermsSnapshotSchema } from '@app/pricing-contracts/domain/price-reconfirmation';
import type { CheckoutChoices } from '@app/commerce-cart-contracts/domain/checkout';
import { CheckoutReviewSchema } from '@app/commerce-cart-contracts/domain/checkout';
import { and, eq } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { cartCheckoutSubmissions, cartPriceConfirmations } from '../database/schema.ts';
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
  readonly choices: CheckoutChoices;
  readonly currentDecision: typeof CheckoutSubmissionCandidateSchema.Type.currentDecision;
  readonly occurrences: readonly CartHandoffOccurrence[];
  readonly pricing: typeof PricingProposedTermsSnapshotSchema.Type | undefined;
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
    row.legalEntityId !== input.scope.sellingLegalEntityId ||
    row.scopeKey !== cartScopeKey(input.scope) ||
    (holder.kind === 'GUEST'
      ? row.holderGuestSessionRef !== holder.continuity.guestSessionRef
      : row.holderPrincipalId !== holder.principalId)
  ) {
    return Option.none<HeldDirectSubmission>();
  }
  const { candidate, evidence, review } = yield* decodeStored(row).pipe(Effect.mapError(unreadable));
  if (
    candidate.cartRef.tenantId !== tenantId ||
    candidate.cartRef.resourceId !== input.cartId ||
    candidate.sourceRevision.revisionId !== row.sourceRevisionId ||
    candidate.closingRevision.revisionId !== row.closingRevisionId ||
    review.reviewId !== row.reviewId
  ) {
    return yield* unreadable();
  }
  // The Storefront projection carries service references alone. Only Order receives the separate confirmed choices.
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
  return Option.some<HeldDirectSubmission>({
    choices: review.choices,
    currentDecision: candidate.currentDecision,
    occurrences: candidate.occurrences,
    pricing: candidate.pricing,
    submission,
  });
});

const samePricing = Schema.toEquivalence(PricingProposedTermsSnapshotSchema);

// Checkout prefixes the choices evidence with the presented termsRef only when amounts were available.
// A confirmation from another revision or with another reference cannot establish these terms.
export const confirmedSubmissionPricing = Effect.fn('cartHandoff.confirmedSubmissionPricing')(
  function* confirmedPricing(
    transaction: ScopedTransactionExecutor,
    scope: CartScope,
    cartId: string,
    held: HeldDirectSubmission,
  ) {
    const { pricing, submission } = held;
    const [termsRef, marker] = submission.evidence;
    if (pricing !== undefined) {
      if (pricing.termsRef !== termsRef) {
        return yield* unreadable();
      }
      return pricing;
    }
    // Older candidates only retained evidence. Require an unambiguous matching confirmation.
    if (marker !== 'checkout-choices.v1' || termsRef === undefined) {
      return yield* unreadable();
    }
    const rows = yield* transaction
      .select({ terms: cartPriceConfirmations.terms })
      .from(cartPriceConfirmations)
      .where(
        and(
          eq(cartPriceConfirmations.tenantId, scope.tenantId),
          eq(cartPriceConfirmations.legalEntityId, scope.sellingLegalEntityId),
          eq(cartPriceConfirmations.cartId, cartId),
          eq(cartPriceConfirmations.revisionId, submission.sourceRevision.revisionId),
        ),
      )
      .pipe(Effect.mapError(unreadable));
    const confirmations = yield* Schema.decodeUnknownEffect(Schema.Array(PricingProposedTermsSnapshotSchema))(
      rows.map((row) => row.terms),
    ).pipe(Effect.mapError(unreadable));
    const matches = confirmations.filter((terms) => terms.termsRef === termsRef);
    const [first] = matches;
    if (first === undefined || matches.some((terms) => !samePricing(first, terms))) {
      return yield* unreadable();
    }
    return first;
  },
);
