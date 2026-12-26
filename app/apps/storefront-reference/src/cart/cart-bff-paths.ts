/** The address below which the application's own backend answers the Cart routes; the browser calls these and no other. */
export const CART_BFF_PREFIX = '/_bff';

/** The Cart routes of the backend as a browser addresses them: one per intent, each relayed as one request of the API. */
export const cartBffPath = {
  checkoutEntry: `${CART_BFF_PREFIX}/carts/current/checkout-entry`,
  choices: `${CART_BFF_PREFIX}/carts/current/choices`,
  current: `${CART_BFF_PREFIX}/carts/current`,
  line: (lineId: string) => `${CART_BFF_PREFIX}/carts/current/lines/${encodeURIComponent(lineId)}`,
  lines: `${CART_BFF_PREFIX}/carts/current/lines`,
  me: `${CART_BFF_PREFIX}/me`,
  priceConfirmation: `${CART_BFF_PREFIX}/carts/current/price-confirmation`,
  repeatOrder: `${CART_BFF_PREFIX}/carts/current/repeat-order`,
  /** The customer's session: `POST` signs in, `DELETE` signs out, `GET` says whether the browser holds one (E29 #1998). */
  session: `${CART_BFF_PREFIX}/session`,
  /** Gives the page the anti-forgery token its changes need; the backend answers it itself and asks the API nothing. */
  token: `${CART_BFF_PREFIX}/token`,
  transfer: `${CART_BFF_PREFIX}/carts/current/transfer`,
} as const;
