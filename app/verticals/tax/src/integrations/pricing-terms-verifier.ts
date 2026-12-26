/**
 * TAX's one question to Pricing about a purchase candidate (#892, #1958): do you still stand behind these terms, for the
 * context verified, and for which subject? The terms are named by their reference; TAX takes the published amounts of its
 * Tax evaluation from the answer and from nothing a caller states.
 *
 * The question is a declared operation of the calling Read (`requirements.operations`, key
 * `commerce.tax.requirement.purchase-purpose-tax*-pricing-verify`, declared by each Read): the Shell relays the request's own subject (the
 * Storefront workload that asks for the verification) to Pricing's verification Read, which admits the Cart and TAX
 * only for that workload. TAX never builds a credential of its own.
 */
import type {
  PurchasePurposePricingVerificationRequest,
  PurchasePurposePricingVerificationResponse,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Effect, Option } from 'effect';

import { PricingTermsVerifierUnavailable } from './pricing-terms-verifier-unavailable.ts';

export { PricingTermsVerifierUnavailable } from './pricing-terms-verifier-unavailable.ts';

export type PricingTermsCall = (
  request: PurchasePurposePricingVerificationRequest,
) => Effect.Effect<CallOutcome<PurchasePurposePricingVerificationResponse>>;

/** What one call to Pricing's verification Read answered; any answer that is not the Read's own is an outage. */
export const pricingTermsFromCall = (call: PricingTermsCall) =>
  Effect.fn('PricingTermsVerifier.verify')(function* verify(request: PurchasePurposePricingVerificationRequest) {
    const answer = callAnswer(yield* call(request));
    return Option.isSome(answer)
      ? answer.value
      : yield* new PricingTermsVerifierUnavailable({ reason: 'OWNER_UNAVAILABLE' });
  });
