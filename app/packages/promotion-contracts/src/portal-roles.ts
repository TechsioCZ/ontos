import { defineAccessPortalRole } from '@app/core-runtime/access/portal';

/*
 * The first hop of a signed-in customer's purchase candidate at Promotion (E29 Q2, ADR-0041): the customer's own admission
 * of a candidate that holds a Voucher choice, nothing else. The module that knows who such a person is assigns it while
 * its own grant for them is live (Commerce Customer Context). The role only opens the one Read; Promotion still decides
 * the candidate against the customer's own purchase-purpose context and stores one admission for the customer's own
 * Principal.
 */
export const PROMOTION_PURCHASE_ADMISSION_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['commerce.promotion.admit-purchase-candidate.read'],
  key: 'commerce.promotion.purchase-admission',
  moduleKey: 'commerce.promotion',
  name: 'Přijetí nákupního kandidáta v akcích',
});
