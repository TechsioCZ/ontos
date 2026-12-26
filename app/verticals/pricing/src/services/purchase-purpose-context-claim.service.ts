import type { VerifyPurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import { Context } from 'effect';

/**
 * The purchase-purpose context one whole-candidate evaluation prices for (E29 Q2, ADR-0041): the claim and the reference
 * the Storefront workload was handed. It is provided around that one evaluation only, so that every Price Group question
 * the evaluation asks Customer Context is asked of the holder of that verified context, never of a profile it names.
 */
export class PurchasePurposeContextClaim extends Context.Service<
  PurchasePurposeContextClaim,
  VerifyPurchasePurposeContextRequest
>()('@app/pricing/services/purchase-purpose-context-claim.service/PurchasePurposeContextClaim') {}
