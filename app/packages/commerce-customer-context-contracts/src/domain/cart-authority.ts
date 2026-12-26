/**
 * The published Cart authority rule of Customer Context (E29 #1932, #1933): which Commerce permission a customer
 * operation on a Cart needs, and what a write may disclose.
 *
 * Reading or restoring a Cart and preparing it (add, edit, remove) are separate rights for a Retail Customer and for
 * a Counterparty Buyer. A caller (the Storefront API edge, Commerce Cart) asks Customer Context whether the acting
 * Principal holds the permission for the exact profile or Counterparty and Storefront, at every operation, and then
 * applies this rule to the permissions Customer Context states. The rule grants nothing: a catalog code with no
 * Current grant authorizes nothing, a Guest holds no permission and is held by owner-verified continuity instead, and
 * submitting a purchase is a different permission owned by Checkout.
 */
import { Schema } from 'effect';

import type { PurchaseCheckoutAuthority } from './purchase-purpose-context.ts';

export const CartAuthorityAudienceSchema = Schema.Literals(['RETAIL', 'COUNTERPARTY']);
export type CartAuthorityAudience = typeof CartAuthorityAudienceSchema.Type;

/** `READ` reads or restores an OPEN Cart; `PREPARE` creates it or changes its purchase intent. */
export const CartAuthorityOperationSchema = Schema.Literals(['READ', 'PREPARE']);
export type CartAuthorityOperation = typeof CartAuthorityOperationSchema.Type;

export const CART_AUTHORITY_PERMISSIONS = {
  COUNTERPARTY: { PREPARE: 'counterparty.purchase.prepare', READ: 'counterparty.cart.read' },
  RETAIL: { PREPARE: 'retail.cart.prepare', READ: 'retail.cart.read' },
} as const;

export type CartAuthorityPermission =
  (typeof CART_AUTHORITY_PERMISSIONS)[CartAuthorityAudience][CartAuthorityOperation];

/** The single permission an operation needs; never a group, a role or a neighbouring permission. */
export const requiredCartPermission = (
  audience: CartAuthorityAudience,
  operation: CartAuthorityOperation,
): CartAuthorityPermission => CART_AUTHORITY_PERMISSIONS[audience][operation];

/**
 * What a write response may carry. A `PREPARE` right alone never discloses Cart content through the answer to a write
 * or a copy of it: the content follows only when the Current `READ` permission is held as well.
 */
export const CartWriteDisclosureSchema = Schema.Literals(['ACKNOWLEDGEMENT_ONLY', 'CONTENT']);
export type CartWriteDisclosure = typeof CartWriteDisclosureSchema.Type;

export type CartAuthorityDecision =
  | { readonly allowed: false; readonly missing: CartAuthorityPermission; readonly outcome: 'PERMISSION_NOT_HELD' }
  | {
      readonly allowed: true;
      readonly disclosure: CartWriteDisclosure;
      readonly outcome: 'PERMITTED';
      readonly required: CartAuthorityPermission;
    };

/**
 * Decides one operation from the permissions Customer Context states as Current for the acting Principal, in the exact
 * scope of the Cart. `held` is a statement of the owner, never a client claim.
 */
export const decideCartAuthority = (input: {
  readonly audience: CartAuthorityAudience;
  readonly held: readonly string[];
  readonly operation: CartAuthorityOperation;
}): CartAuthorityDecision => {
  const required = requiredCartPermission(input.audience, input.operation);
  if (!input.held.includes(required)) {
    return { allowed: false, missing: required, outcome: 'PERMISSION_NOT_HELD' };
  }
  const readable = input.held.includes(requiredCartPermission(input.audience, 'READ'));
  return {
    allowed: true,
    disclosure: input.operation === 'READ' || readable ? 'CONTENT' : 'ACKNOWLEDGEMENT_ONLY',
    outcome: 'PERMITTED',
    required,
  };
};

/**
 * The submit permission of Checkout for each audience (E33 #2113, #2114): a permission of its own, never implied by
 * read or prepare, by a role or by a Binding or access that merely exists.
 */
export const CHECKOUT_SUBMIT_PERMISSIONS = {
  COUNTERPARTY: 'counterparty.purchase.submit',
  RETAIL: 'retail.purchase.submit',
} as const satisfies Record<CartAuthorityAudience, string>;

export type CheckoutSubmitPermission = (typeof CHECKOUT_SUBMIT_PERMISSIONS)[CartAuthorityAudience];

/**
 * The Checkout authority of a Principal from the permissions Customer Context states as Current for the exact profile
 * or Counterparty in the Storefront, or `undefined` when the read permission itself is not held. Submitting needs read,
 * prepare and submit together; a submit grant without prepare gives no more than read.
 */
export const decideCheckoutAuthority = (input: {
  readonly audience: CartAuthorityAudience;
  readonly held: readonly string[];
}): PurchaseCheckoutAuthority | undefined => {
  const holds = (permission: string) => input.held.includes(permission);
  if (!holds(requiredCartPermission(input.audience, 'READ'))) {
    return undefined;
  }
  if (!holds(requiredCartPermission(input.audience, 'PREPARE'))) {
    return 'READ';
  }
  return holds(CHECKOUT_SUBMIT_PERMISSIONS[input.audience]) ? 'SUBMIT' : 'PREPARE';
};
