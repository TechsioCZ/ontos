import type { PricingGrossBasisEvidence } from '@app/pricing-contracts/domain/promotion-application-set';
import { Context } from 'effect';

/**
 * TAX's GROSS basis of exactly this candidate, as the D24 composition handed it to the purchase-purpose Read (PO decision
 * H4, #1957, #894, #1808). Pricing carries it opaquely to Promotion inside its own basis and derives nothing from it: it
 * is never an input to a price, and Promotion trusts none of it until TAX verified the reference. Set by exactly one
 * caller, the purchase-purpose Read, and only after checking the evidence names the candidate being priced.
 */
export class PricingGrossBasisEvidenceService extends Context.Service<
  PricingGrossBasisEvidenceService,
  PricingGrossBasisEvidence
>()('@app/pricing/services/pricing-gross-basis-evidence/PricingGrossBasisEvidenceService') {}
