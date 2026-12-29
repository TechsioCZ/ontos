import type { VerifyChangeCandidateRequest } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CheckoutChoices } from '@app/commerce-cart-contracts/domain/checkout';
import { Effect, Option, Predicate } from 'effect';
import {
  CheckoutChoiceOwners,
  checkoutChoicesDigest,
  unavailableCheckoutChoiceOwners,
} from './checkout-choices-owners.ts';
import type { CheckoutChoiceEvidence } from './checkout-choices-owners.ts';

// Run after context and exact revision verification, outside the Cart transaction. A choice is
// an input to its owner. Only the owner's response is allowed into the Cart's sealed receipt.
export const collectCheckoutEvidence = Effect.fn('Checkout.verifyChoices')(function* collect(
  request: VerifyChangeCandidateRequest,
  authority: 'READ' | 'PREPARE' | 'SUBMIT' | undefined,
  saved: CheckoutChoices | undefined,
) {
  const { base, checkoutChoices } = request;
  if (
    request.operation !== 'READ' ||
    request.change.kind !== 'READ' ||
    base.kind === 'NO_OPEN_CART' ||
    checkoutChoices === undefined ||
    (authority !== 'PREPARE' && authority !== 'SUBMIT')
  ) {
    return yield* Effect.void;
  }
  const choices = checkoutChoices === 'SAVED' ? (saved ?? {}) : checkoutChoices;
  const owners = Option.getOrElse(
    yield* Effect.serviceOption(CheckoutChoiceOwners),
    () => unavailableCheckoutChoiceOwners,
  );
  const input = { cartId: base.cartRef.resourceId, choices, revision: base.revision };
  const { delivery, invoice, payment } = yield* Effect.all(
    {
      delivery: owners.delivery.discover(input),
      invoice: owners.invoice.resolve(input),
      payment: owners.payment.applicability(input),
    },
    { concurrency: 3 },
  );
  const evidence: CheckoutChoiceEvidence = {
    binding: { cartId: input.cartId, choicesDigest: checkoutChoicesDigest(choices), revision: input.revision },
    delivery,
    invoice,
    payment,
  };
  if (!Predicate.isTagged(delivery, 'OFFERS')) {
    return evidence;
  }
  const offer = delivery.offers.find((candidate) => candidate.offerRef === choices.deliveryOfferId);
  if (offer === undefined) {
    return evidence;
  }
  const selection = yield* owners.delivery.verify({ ...input, offer });
  if (!Predicate.isTagged(selection, 'VERIFIED') || owners.tax === undefined) {
    return { ...evidence, selection };
  }
  const purchaseTax = Option.getOrUndefined(yield* owners.tax({ ...input, selection }));
  return purchaseTax === undefined ? { ...evidence, selection } : { ...evidence, purchaseTax, selection };
});
