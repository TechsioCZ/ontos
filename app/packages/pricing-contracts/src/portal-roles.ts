import { defineAccessPortalRole } from '@app/core-runtime/access/portal';

const PRICING_MODULE_KEY = 'commerce.pricing';

/*
 * What a signed-in shop customer may ask Pricing: the Current price of their own display purchase, nothing else. The
 * module that knows who such a person is assigns it while its own grant for them is live (Commerce Customer Context,
 * with the Retail Portal binding or the Counterparty Access grant). The role only opens the one capability; Pricing
 * still has the subject of every request verified by that owner (ADR-0036).
 */
export const PRICING_CUSTOMER_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['commerce.pricing.decision.read'],
  key: 'commerce.pricing.customer',
  moduleKey: PRICING_MODULE_KEY,
  name: 'Zobrazení vlastních cen',
});

/** Independent display prices for the customer's own purchases, verified by the same subject owner (ADR-0036). */
export const PRICING_CUSTOMER_ALTERNATIVES_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['commerce.pricing.alternatives.read'],
  key: 'commerce.pricing.customer-alternatives',
  moduleKey: PRICING_MODULE_KEY,
  name: 'Zobrazení vlastních alternativních cen',
});

/**
 * The first hop of a signed-in customer's purchase candidate at Pricing (E29 Q2, ADR-0041): the customer's own admission
 * of the candidate, nothing else. A role of its own, because a role somebody already holds is never widened (the display
 * price role above stays exactly as it was). Pricing still decides the candidate against the customer's own
 * purchase-purpose context and stores one admission for the customer's own Principal.
 */
export const PRICING_PURCHASE_ADMISSION_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['commerce.pricing.admit-purchase-candidate.read'],
  key: 'commerce.pricing.purchase-admission',
  moduleKey: PRICING_MODULE_KEY,
  name: 'Přijetí nákupního kandidáta v cenách',
});
