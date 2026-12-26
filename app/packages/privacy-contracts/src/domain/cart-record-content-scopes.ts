import { Schema } from 'effect';

/**
 * The Record Content Scopes of a Commerce Cart that Privacy governs (E29 #1978, #1781). They are names, not rules: a
 * Retention Rule bound to one of them (supplied by Privacy and legal, never defaulted here) is what makes a Disposition
 * Decision possible for its content, and a scope without a current rule can never be decided.
 *
 * The Cart asks about its own scope names (`CART_RECORD_CONTENT_SCOPES` of its contracts). Privacy states each one under
 * the reference below, in one explicit mapping: no other name is the Cart's, and a name the Cart adds or renames has no
 * reference here until Privacy adds it. STORED_RESPONSES are Core's and have no Cart scope.
 *
 * The Cart-side change this needs: when the Cart asks Privacy for a decision it must use `CART_RECORD_CONTENT_SCOPE_REFS`
 * (or its own copy of this mapping, held equal by a test) to turn a scope name into the reference Privacy decides on.
 */
export const CART_RECORD_CONTENT_SCOPE_NAMES = [
  'ENCODED_CART',
  'SELECTION_HISTORY',
  'CATALOG_POPULATION_COPY',
  'QUANTITY_PREPARATIONS',
  'PRICE_CONFIRMATIONS',
  'REPEAT_RESULTS',
  'DIAGNOSTICS',
] as const;
export type CartRecordContentScopeName = (typeof CART_RECORD_CONTENT_SCOPE_NAMES)[number];

/** The Privacy content scope reference of each Cart Record Content Scope name. */
export const CART_RECORD_CONTENT_SCOPE_REF_BY_NAME = {
  CATALOG_POPULATION_COPY: 'commerce.cart.catalog-population-copy',
  DIAGNOSTICS: 'commerce.cart.diagnostics',
  ENCODED_CART: 'commerce.cart.encoded-cart',
  PRICE_CONFIRMATIONS: 'commerce.cart.price-confirmations',
  QUANTITY_PREPARATIONS: 'commerce.cart.quantity-preparations',
  REPEAT_RESULTS: 'commerce.cart.repeat-results',
  SELECTION_HISTORY: 'commerce.cart.selection-history',
} as const satisfies Record<CartRecordContentScopeName, string>;

export const CART_RECORD_CONTENT_SCOPE_REFS = [
  CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.ENCODED_CART,
  CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.SELECTION_HISTORY,
  CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.CATALOG_POPULATION_COPY,
  CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.QUANTITY_PREPARATIONS,
  CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.PRICE_CONFIRMATIONS,
  CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.REPEAT_RESULTS,
  CART_RECORD_CONTENT_SCOPE_REF_BY_NAME.DIAGNOSTICS,
] as const;

const CartRecordContentScopeRefSchema = Schema.Literals(CART_RECORD_CONTENT_SCOPE_REFS);

/** Whether a content scope is one of the Cart's own. */
export const isCartRecordContentScopeRef = Schema.is(CartRecordContentScopeRefSchema);
