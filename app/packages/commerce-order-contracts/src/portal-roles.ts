import { defineAccessPortalRole } from '@app/core-runtime/access/portal';

// Commerce Customer Context grants this role for the lifetime of the Retail or Counterparty binding.
// Portal sessions may read only their own invoices and the customer outcome of their verified submission.
export const ORDER_BUYER_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['commerce.order.buyer-invoices.read', 'commerce.order.commitment.read-state'],
  key: 'commerce.order.buyer',
  moduleKey: 'commerce.order',
  name: 'Vlastní faktury a stav objednávky',
});
