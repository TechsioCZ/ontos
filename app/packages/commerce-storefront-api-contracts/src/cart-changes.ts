import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  CART_CHANGE_OPERATIONS,
  StorefrontCartAddRequestSchema,
  StorefrontCartChangeResponseSchema,
  StorefrontCartChoiceRequestSchema,
  StorefrontCartLineChangeRequestSchema,
  StorefrontCartLineParamsSchema,
  StorefrontCartPriceConfirmationRequestSchema,
  StorefrontCartQuerySchema,
  StorefrontCartRemovedSuccessSchema,
  StorefrontCartRepeatOrderRequestSchema,
  StorefrontCartRepeatOrderResponseSchema,
  StorefrontCartTransferRequestSchema,
  StorefrontCartTransferResponseSchema,
  cartChangedSuccess,
} from './carts.ts';
import {
  CART_ADD_ISSUES,
  CART_CHANGE_ISSUES,
  CART_CHOICE_ISSUES,
  CART_RECONFIRM_ISSUES,
  CART_REMOVE_ISSUES,
  CART_REPEAT_ISSUES,
  CART_TRANSFER_ISSUES,
  COMMERCE_CART,
  CUSTOMER_CONTEXT,
  PROMOTION,
  cartChange,
} from './endpoint-facts.ts';
import { storefrontProblemSchemas } from './problems.ts';

/*
 * The changes of the caller's Cart (E29 #1906, #1974), one request per customer intent (ADR-0041). Each is handled in the
 * Guest-or-customer form: a presented customer session is proven and never downgraded to a Guest, and a visitor is served
 * under the Guest continuity the first change issues inside the request (ADR-0037, amendment of 19 December 2026).
 */

/**
 * The owners a repeat asks, in call order. A repeat is a signed-in customer's: no Guest session is issued, and it holds no
 * choice, so no Payment Term or currency evidence is asked.
 */
const REPEAT_ORDER_REQUEST_OPERATIONS = CART_CHANGE_OPERATIONS.filter(
  (operation) =>
    !operation.endsWith('.issue-guest-session') &&
    !operation.endsWith('.purchase-currency-resolution') &&
    !operation.endsWith('.payment-terms-resolution') &&
    !operation.endsWith('.guest-payment-terms-resolution') &&
    !operation.endsWith('.api.current-cart') &&
    !operation.endsWith('.api.checkout-entry'),
);

const cartChangeEndpoints = [
  HttpApiEndpoint.post('add', '/storefront/v1/carts/current/lines', {
    error: storefrontProblemSchemas,
    payload: StorefrontCartAddRequestSchema,
    query: StorefrontCartQuerySchema,
    success: cartChangedSuccess(StorefrontCartChangeResponseSchema),
  }),
  HttpApiEndpoint.patch('change', '/storefront/v1/carts/current/lines/:lineId', {
    error: storefrontProblemSchemas,
    params: StorefrontCartLineParamsSchema,
    payload: StorefrontCartLineChangeRequestSchema,
    query: StorefrontCartQuerySchema,
    success: cartChangedSuccess(StorefrontCartChangeResponseSchema),
  }),
  HttpApiEndpoint.delete('remove', '/storefront/v1/carts/current/lines/:lineId', {
    error: storefrontProblemSchemas,
    params: StorefrontCartLineParamsSchema,
    query: StorefrontCartQuerySchema,
    success: StorefrontCartRemovedSuccessSchema,
  }),
  HttpApiEndpoint.post('set-choice', '/storefront/v1/carts/current/choices', {
    error: storefrontProblemSchemas,
    payload: StorefrontCartChoiceRequestSchema,
    query: StorefrontCartQuerySchema,
    success: cartChangedSuccess(StorefrontCartChangeResponseSchema),
  }),
  HttpApiEndpoint.post('transfer', '/storefront/v1/carts/current/transfer', {
    error: storefrontProblemSchemas,
    payload: StorefrontCartTransferRequestSchema,
    query: StorefrontCartQuerySchema,
    success: cartChangedSuccess(StorefrontCartTransferResponseSchema),
  }),
  HttpApiEndpoint.post('repeat-order', '/storefront/v1/carts/current/repeat-order', {
    error: storefrontProblemSchemas,
    payload: StorefrontCartRepeatOrderRequestSchema,
    query: StorefrontCartQuerySchema,
    success: cartChangedSuccess(StorefrontCartRepeatOrderResponseSchema),
  }),
  HttpApiEndpoint.post('confirm-price', '/storefront/v1/carts/current/price-confirmation', {
    error: storefrontProblemSchemas,
    payload: StorefrontCartPriceConfirmationRequestSchema,
    query: StorefrontCartQuerySchema,
    success: cartChangedSuccess(StorefrontCartChangeResponseSchema),
  }),
] as const;

export const cartChangesGroupDefinition = HttpApiGroup.make('cart-changes')
  .add(...cartChangeEndpoints)
  .middleware(StorefrontChannelBoundary)
  .annotateMerge(
    storefrontEndpoints(cartChangeEndpoints, {
      add: cartChange({
        ownerIssues: CART_ADD_ISSUES,
        ownerOperations: [...CART_CHANGE_OPERATIONS, `${COMMERCE_CART}.add-cart-item`],
        purpose:
          'Adds exact Variants with their Quantity and Unit to the caller’s Cart of the Market, and opens it with the first addition. A Guest needs no earlier call: the same request issues or verifies its Guest session and answers it. The addition is accepted only when every owner the candidate needs proves it; an owner that cannot answer refuses the change and the Cart stays as it was.',
        versioned: false,
      }),
      change: cartChange({
        ownerIssues: CART_CHANGE_ISSUES,
        ownerOperations: [
          ...CART_CHANGE_OPERATIONS,
          `${COMMERCE_CART}.api.cart-change-commit`,
          `${COMMERCE_CART}.change-cart-item`,
        ],
        purpose:
          'Changes the Quantity or the exact Variant of one held line, at the Cart revision named in If-Match. A stale revision is refused and nothing changes.',
        versioned: true,
      }),
      'confirm-price': cartChange({
        ownerIssues: CART_RECONFIRM_ISSUES,
        ownerOperations: [
          ...CART_CHANGE_OPERATIONS,
          `${COMMERCE_CART}.api.cart-change-commit`,
          `${COMMERCE_CART}.confirm-cart-price-terms`,
        ],
        purpose:
          'Consciously accepts the proposed price terms the caller was shown, at the Cart revision named in If-Match. Terms that changed again are not covered, and the confirmation cures no shortage.',
        versioned: true,
      }),
      remove: cartChange({
        ownerIssues: CART_REMOVE_ISSUES,
        ownerOperations: [
          ...CART_CHANGE_OPERATIONS,
          `${COMMERCE_CART}.api.cart-change-commit`,
          `${COMMERCE_CART}.remove-cart-item`,
        ],
        purpose:
          'Removes one held line, at the Cart revision named in If-Match. Removing the last line leaves the same, empty, open Cart.',
        versioned: true,
      }),
      'repeat-order': cartChange({
        ownerIssues: CART_REPEAT_ISSUES,
        ownerOperations: [
          ...REPEAT_ORDER_REQUEST_OPERATIONS,
          `${CUSTOMER_CONTEXT}.api.repeat-order-preparation`,
          `${COMMERCE_CART}.repeat-order-into-cart`,
          `${CUSTOMER_CONTEXT}.repeat-retail-order`,
          `${CUSTOMER_CONTEXT}.repeat-counterparty-order`,
        ],
        purpose:
          'Repeats one of the caller’s own Orders as a new Cart of the Market, in one request. The caller’s right to the Order and to buy again is proven by Customer Context, every owner is asked about the lines as it is for an addition, and the Cart verifies that evidence before its own Action creates the Cart as the caller. A line that cannot be repeated today is reported with its reason and never stops the others; an open Cart is replaced only on the exact Cart and revision the caller confirmed, as one effect. Nothing of the Order but the exact selection and quantity is carried over, and the Order never changes.',
        versioned: false,
      }),
      'set-choice': cartChange({
        ownerIssues: CART_CHOICE_ISSUES,
        ownerOperations: [
          ...CART_CHANGE_OPERATIONS,
          `${PROMOTION}.api.resolve-voucher-code`,
          `${COMMERCE_CART}.api.cart-change-commit`,
          `${COMMERCE_CART}.change-cart-choice`,
        ],
        purpose:
          'Sets or clears one held choice of the Cart, a Voucher in one of its slots or the Payment Term, at the Cart revision named in If-Match. The whole candidate is judged again with the choice in place; a choice an owner does not accept is refused and the Cart stays as it was. A visitor who typed a Voucher Code states it with the exact target (a held line, the Cart or the Shipping charge): Promotion identifies the Voucher for that target, with the verified purchasing context as the visitor’s authority, and the identity is set in the same request. A code Promotion does not accept for the target, whatever the reason, is refused alike and says nothing of any code. A signed-in customer’s Voucher choice is admitted only where the operator enabled it: Promotion then records the customer’s own entry of the candidate and the storefront workload confirms exactly those choices of that holder before Pricing is asked; otherwise it is refused as ACTION_PERMISSION_DENIED before any owner is asked.',
        versioned: true,
      }),
      transfer: cartChange({
        ownerIssues: CART_TRANSFER_ISSUES,
        ownerOperations: [...CART_CHANGE_OPERATIONS, `${COMMERCE_CART}.transfer-guest-cart`],
        purpose:
          'Moves the Guest Cart the caller presents by its Guest session into the signed-in customer’s Cart of the Market, in one request with both authorities. A populated Guest Cart moves on its own into a missing or empty Cart; when both Carts hold content the answer asks for a choice and nothing changes. Nothing is merged, and the Guest Cart is closed only with the customer’s Cart written.',
        versioned: false,
      }),
    }),
  );

/**
 * Named, so that declaration emit prints the group by this name where the edge's manifest and API merge every group:
 * an anonymous group type pushes the composed contract past the compiler's serialization limit (TS7056).
 */
export type CartChangesChannelGroupContract = HttpApiGroup.HttpApiGroup<
  'cart-changes',
  HttpApiGroup.Endpoints<typeof cartChangesGroupDefinition>
>;

const cartChangesGroupDefinitionNamed: CartChangesChannelGroupContract = cartChangesGroupDefinition;

export const CartChangesChannelApi = HttpApi.make('CartChangesChannelApi').add(cartChangesGroupDefinitionNamed);
