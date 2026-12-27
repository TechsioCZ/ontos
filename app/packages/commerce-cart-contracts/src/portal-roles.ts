import { defineAccessPortalRole } from '@app/core-runtime/access/portal';

/*
 * What a signed-in shop customer may ask the Cart: their own Cart, read and changed, and nothing else. The module that
 * knows who such a person is assigns it while its own grant for them is live (Commerce Customer Context, with the
 * Retail Portal binding or the Counterparty Access grant). The role only opens the capabilities; the Cart's owner rule
 * still decides every call against the customer's own Cart and their `retail.cart.read`/`retail.cart.prepare` or
 * `counterparty.cart.read`/`counterparty.purchase.prepare` Permission, so a customer without the write Permission
 * reads the Cart and cannot change it. No staff, diagnostics, sweep, finalization or draft capability is in it.
 */
export const CART_CUSTOMER_PORTAL_ROLE = defineAccessPortalRole({
  capabilities: [
    'commerce.cart.cart-change-commit.read',
    'commerce.cart.cart-choice.change',
    'commerce.cart.cart-item.add',
    'commerce.cart.cart-item.change',
    'commerce.cart.cart-item.withdraw',
    'commerce.cart.cart-price.confirm',
    'commerce.cart.checkout-entry.read',
    'commerce.cart.checkout.run',
    'commerce.cart.current-cart.read',
    'commerce.cart.direct-submission.read',
    'commerce.cart.guest-cart.adopt',
    'commerce.cart.order-into-cart.repeat',
  ],
  key: 'commerce.cart.customer',
  moduleKey: 'commerce.cart',
  name: 'Nákupní košík zákazníka',
});
