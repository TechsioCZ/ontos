import { defineAccessPortalRole } from '@app/core-runtime/access/portal';

/*
 * The first hop of a signed-in customer's purchase candidate at availability (E29 Q2, ADR-0041): the customer's own admission
 * of the candidate, nothing else. The module that knows who such a person is assigns it while its own grant for them is
 * live (Commerce Customer Context). The role only opens the one Read; availability still decides the candidate against the
 * customer's own purchase-purpose context and stores one admission for the customer's own Principal.
 */
export const AVAILABILITY_PURCHASE_ADMISSION_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['commerce.availability.admit-purchase-candidate.read'],
  key: 'commerce.availability.purchase-admission',
  moduleKey: 'commerce.availability',
  name: 'Přijetí nákupního kandidáta v dostupnosti',
});
