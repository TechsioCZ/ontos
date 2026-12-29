import { CART_BFF_PREFIX } from '../cart/cart-bff-paths.ts';

/**
 * The Checkout routes of the application's own backend as a browser addresses them: one per customer intent, each relayed
 * as one request of the Storefront API (E33 #2171, ADR-0041). They sit beside the Cart routes and share their token.
 */
export const checkoutBffPath = {
  choices: `${CART_BFF_PREFIX}/checkouts/current/choices`,
  current: `${CART_BFF_PREFIX}/checkouts/current`,
  priceConsent: `${CART_BFF_PREFIX}/checkouts/current/price-consent`,
  /** The outcome of one submission, by the Cart it closed and the submission the answer named. */
  submission: (cartId: string, submissionId: string) =>
    `${CART_BFF_PREFIX}/checkouts/${encodeURIComponent(cartId)}/submissions/${encodeURIComponent(submissionId)}`,
  submissions: `${CART_BFF_PREFIX}/checkouts/current/submissions`,
} as const;

/** The storefront's own pages a Checkout links to; both are reserved paths of a deployment. */
export const CART_PAGE_PATH = '/cart';
export const CHECKOUT_PAGE_PATH = '/checkout';
