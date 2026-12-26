import { Schema } from 'effect';

/*
 * What the Cart's browser run hands between its two halves: the Playwright specs (`tests/cart-browser`), which only watch
 * the pages of the reference Storefront and write down what a visitor sees, and the Effect side
 * (`commerce-storefront-cart-browser.test.ts`), which owns the world, places the faults and judges each journey against
 * what D24 and the owners answered. The files hold the run's session value, so they are never evidence.
 */

/** The words of the reference UI (`apps/storefront-reference/locales/cs`) a journey recognises. */
export const WORDS = {
  added: 'Přidáno do košíku.',
  cartEmpty: 'Košík je prázdný. Přidejte produkt.',
  cartExpired: 'Košík vypršel po 30 dnech',
  cartForbidden: 'Tento košík pro vás není dostupný.',
  cartUnavailable: 'Košík teď nelze načíst ani změnit. Nic se nezměnilo.',
  checkoutAllowed: 'Košík je připravený k dokončení nákupu.',
  checkoutNotAllowed: 'Košík zatím nelze předat k dokončení nákupu.',
  conflict: 'Košík se mezitím změnil',
  notPurchasable: 'Produkt nelze ve vašem nákupním kontextu koupit, proto nebyl přidán.',
  ready: 'Košík je připraven k pokračování.',
  rejected: 'Produkt se nepodařilo přidat. Košík zůstal, jak byl.',
  retry: 'Zopakovat přidání',
  reverify: 'Ověřit znovu',
  unavailable: 'Košík teď nelze změnit. Nic se nepřidalo.',
  uncertain: 'Nepodařilo se potvrdit, zda se produkt přidal.',
} as const;

export const AddStateSchema = Schema.Literals(['ADDED', 'FORBIDDEN', 'REJECTED', 'UNAVAILABLE', 'UNCERTAIN']);
export const CartStateSchema = Schema.Literals(['EMPTY', 'FORBIDDEN', 'LINES', 'UNAVAILABLE']);

/** What the Add button's region said after one press, and what the backend answered the browser. */
export const AddFactsSchema = Schema.Struct({
  /** The `Idempotency-Key` the browser sent, or an empty text when it sent none. */
  operation: Schema.String,
  state: AddStateSchema,
  status: Schema.Number,
  text: Schema.String,
});

/** What the Cart screen showed. */
export const CartFactsSchema = Schema.Struct({ state: CartStateSchema, text: Schema.String });

export const FactsSchema = Schema.Struct({
  add: Schema.optionalKey(AddFactsSchema),
  cart: Schema.optionalKey(CartFactsSchema),
  retry: Schema.optionalKey(AddFactsSchema),
  /** Named things a visitor saw, as text; a journey reads the ones it asked for. */
  steps: Schema.Record(Schema.String, Schema.String),
});
export type Facts = typeof FactsSchema.Type;

const ProductInputSchema = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  product: Schema.String,
  unit: Schema.String,
  variant: Schema.String,
});

export const CartBrowserInputSchema = Schema.Struct({
  denied: ProductInputSchema,
  purchasable: ProductInputSchema,
  /** The session of a Counterparty Buyer, or an empty text when the world has none. */
  buyerSession: Schema.String,
  /** The value of the customer's session cookie at the backend, after the realm's own sign-in. */
  session: Schema.String,
});
export const CartBrowserInputJson = Schema.fromJsonString(CartBrowserInputSchema);

export const FactsJson = Schema.fromJsonString(FactsSchema);

export const INPUT_VARIABLE = 'ONTOS_CART_BROWSER_INPUT';
export const OUTPUT_VARIABLE = 'ONTOS_CART_BROWSER_OUTPUT';
export const PORT_VARIABLE = 'ONTOS_CART_BROWSER_PORT';
export const HOST = 'localhost';
export const CUSTOMER_COOKIE = '__Host-ontos-session';
export const GUEST_COOKIE = '__Host-ontos-guest';
