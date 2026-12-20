import { defineAccessPortalRole } from '@app/core-runtime/access/portal';

/*
 * What a signed-in shop customer may ask Commerce Order: the invoices of the Orders they placed, nothing else. The
 * module that knows who such a person is assigns it while its own grant for them is live (Commerce Customer Context,
 * with the Retail Portal binding or the Counterparty Access grant). The role only opens the one capability; Commerce
 * Order still answers only for the Principal of the request.
 */
export const ORDER_BUYER_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: ['commerce.order.buyer-invoices.read'],
  key: 'commerce.order.buyer',
  moduleKey: 'commerce.order',
  name: 'Zobrazení vlastních faktur',
});
