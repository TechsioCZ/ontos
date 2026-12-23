import { defineAccessPortalRole } from '@app/core-runtime/access/portal';

/*
 * What a signed-in shop customer may ask Pricing: the Current price of their own display purchase, nothing else. The
 * module that knows who such a person is assigns it while its own grant for them is live (Commerce Customer Context,
 * with the Retail Portal binding or the Counterparty Access grant). The role only opens the one capability; Pricing
 * still has the subject of every request verified by that owner (ADR-0036).
 */
export const PRICING_CUSTOMER_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['commerce.pricing.decision.read'],
  key: 'commerce.pricing.customer',
  moduleKey: 'commerce.pricing',
  name: 'Zobrazení vlastních cen',
});

/** Independent display prices for the customer's own purchases, verified by the same subject owner (ADR-0036). */
export const PRICING_CUSTOMER_ALTERNATIVES_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['commerce.pricing.alternatives.read'],
  key: 'commerce.pricing.customer-alternatives',
  moduleKey: 'commerce.pricing',
  name: 'Zobrazení vlastních alternativních cen',
});
