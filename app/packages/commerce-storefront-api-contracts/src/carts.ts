import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  ASSORTMENT_ISSUE_PURCHASE,
  CART_CHECKOUT_ENTRY_ISSUES,
  CART_READ_ISSUES,
  CART_VERIFY_CANDIDATE,
  COMMERCE_CART,
  CURRENT_AVAILABILITY,
  PRICING_PURCHASE,
  PURCHASE_ADMISSIONS,
  VOUCHER_CHOICE_ADMISSION,
  VOUCHER_CHOICE_CONFIRMATION,
  QUANTITY_PREPARATION,
  CUSTOMER_CONTEXT,
  CUSTOMER_PURCHASING_CONTEXT,
  STOREFRONT_PURCHASING_CONTEXT,
  TAX_GROSS_BASIS,
  cartRead,
} from './endpoint-facts.ts';
import { StorefrontCurrencyCodeSchema } from './price.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontEntityTagSchema } from './request-headers.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

/*
 * The Cart of the caller (E29 #1906, #1974): one request per customer intent (ADR-0041). The caller names the Market and
 * the business ids of what it buys; the edge composes the Guest continuity or the customer's subject, the purchase-purpose
 * context, the current revision and the Cart operation itself. No route here asks the caller to hold a context reference,
 * a Guest evidence reference or a Cart reference it was not given by an earlier answer of these routes.
 */

const revision = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 }));
const amount = Schema.String.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u),
  Schema.makeFilter((value) => (/^0(?:\.0+)?$/u.test(value) ? 'The quantity must be positive' : undefined)),
);
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/**
 * The Cart is held per Market (its scope names one), so every Cart route states it. A signed-in person who holds several
 * subjects (Retail profiles or Counterparties) names the one the request is for with `subject`; without it the request is
 * refused as SELECTION_REQUIRED and nothing is chosen for them.
 */
export const StorefrontCartQuerySchema = Schema.Struct({
  marketId: StorefrontSelectorSchema,
  subject: Schema.optionalKey(StorefrontSelectorSchema),
});
export type StorefrontCartQuery = typeof StorefrontCartQuerySchema.Type;

export const StorefrontCartLineParamsSchema = Schema.Struct({ lineId: StorefrontSelectorSchema });

export const StorefrontCartQuantitySchema = Schema.Struct({ amount, unitId: StorefrontSelectorSchema });
export type StorefrontCartQuantity = typeof StorefrontCartQuantitySchema.Type;

/** What a customer adds: the exact Variant of a Product with its Quantity and Unit. `MERGE` raises a matching line. */
export const StorefrontCartAdditionSchema = Schema.Struct({
  intent: Schema.optionalKey(Schema.Literals(['INDEPENDENT', 'MERGE'])),
  productId: StorefrontSelectorSchema,
  quantity: StorefrontCartQuantitySchema,
  variantId: StorefrontSelectorSchema,
});
export type StorefrontCartAddition = typeof StorefrontCartAdditionSchema.Type;

export const StorefrontCartAddRequestSchema = Schema.Struct({
  additions: Schema.Array(StorefrontCartAdditionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
});
export type StorefrontCartAddRequest = typeof StorefrontCartAddRequestSchema.Type;

/** A partial change of one held line: another Quantity, another exact Variant, or both. */
export const StorefrontCartLineChangeRequestSchema = Schema.Struct({
  quantity: Schema.optionalKey(StorefrontCartQuantitySchema),
  variant: Schema.optionalKey(
    Schema.Struct({ productId: StorefrontSelectorSchema, variantId: StorefrontSelectorSchema }),
  ),
}).check(
  Schema.makeFilter((change) =>
    change.quantity === undefined && change.variant === undefined
      ? 'A change states a new quantity or a new variant'
      : undefined,
  ),
);
export type StorefrontCartLineChangeRequest = typeof StorefrontCartLineChangeRequestSchema.Type;

/** The exact price terms the customer saw and consciously accepts; terms that changed again are not covered. */
export const StorefrontCartPriceConfirmationRequestSchema = Schema.Struct({ termsRef: text });
export type StorefrontCartPriceConfirmationRequest = typeof StorefrontCartPriceConfirmationRequestSchema.Type;

/** `ISSUED`: no Guest session was presented. `VERIFIED`: it is Current. `REPLACED_NOT_CURRENT`: a new one was issued. */
export const StorefrontGuestContinuitySchema = Schema.Struct({
  continuity: Schema.Literals(['ISSUED', 'REPLACED_NOT_CURRENT', 'VERIFIED']),
  expiresAt: Schema.toEncoded(Schema.DateTimeUtcFromString),
  guestSessionRef: Schema.String,
});
export type StorefrontGuestContinuity = typeof StorefrontGuestContinuitySchema.Type;

const voucherId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('StorefrontVoucherId'));

/** The exact target a typed Voucher Code is meant for: one held line, the whole Cart or the Shipping charge. */
export const StorefrontVoucherCodeTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('PRODUCT'), lineId: StorefrontSelectorSchema }),
  Schema.Struct({ kind: Schema.Literal('CART') }),
  Schema.Struct({ kind: Schema.Literal('SHIPPING') }),
]);
export type StorefrontVoucherCodeTarget = typeof StorefrontVoucherCodeTargetSchema.Type;

/**
 * One change of a held choice (#1957, #1960): a Voucher identity in one of its slots or the Payment Term. A Voucher is
 * named by its owner's identity; clearing a slot that holds nothing changes nothing. `ENTER_VOUCHER_CODE` is the one intent
 * of a visitor who typed a code: the edge has Promotion identify the Voucher for the stated target and sets that identity in
 * the same request, so the code itself is lookup text that is never held, answered, logged or echoed (#1957).
 */
export const StorefrontCartChoiceRequestSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('SET_PRODUCT_VOUCHER'), lineId: StorefrontSelectorSchema, voucherId }),
  Schema.Struct({ kind: Schema.Literal('SET_CART_VOUCHER'), voucherId }),
  Schema.Struct({ kind: Schema.Literal('SET_SHIPPING_VOUCHER'), voucherId }),
  Schema.Struct({ kind: Schema.Literal('CLEAR_PRODUCT_VOUCHER'), lineId: StorefrontSelectorSchema }),
  Schema.Struct({ kind: Schema.Literal('CLEAR_CART_VOUCHER') }),
  Schema.Struct({ kind: Schema.Literal('CLEAR_SHIPPING_VOUCHER') }),
  Schema.Struct({ kind: Schema.Literal('SET_PAYMENT_TERM'), paymentTermId: StorefrontSelectorSchema }),
  Schema.Struct({ kind: Schema.Literal('CLEAR_PAYMENT_TERM') }),
  Schema.Struct({
    kind: Schema.Literal('ENTER_VOUCHER_CODE'),
    target: StorefrontVoucherCodeTargetSchema,
    voucherCode: text,
  }),
]);
export type StorefrontCartChoiceRequest = typeof StorefrontCartChoiceRequestSchema.Type;

/** One held line of the Cart: the exact selection, its Quantity and Unit and, after normalization, both amounts. */
export const StorefrontCartLineSchema = Schema.Struct({
  lineId: StorefrontSelectorSchema,
  preparation: Schema.optionalKey(
    Schema.Struct({
      changed: Schema.Boolean,
      notice: Schema.Union([Schema.Literal('ROUNDED'), Schema.Null]),
      requestedAmount: amount,
      resultingAmount: amount,
    }),
  ),
  productId: StorefrontSelectorSchema,
  quantity: StorefrontCartQuantitySchema,
  variantId: StorefrontSelectorSchema,
});

const StorefrontCartHeldChoicesSchema = Schema.Struct({
  paymentTermId: Schema.optionalKey(StorefrontSelectorSchema),
  vouchers: Schema.optionalKey(
    Schema.Struct({
      cartVoucherId: Schema.optionalKey(StorefrontSelectorSchema),
      product: Schema.Array(Schema.Struct({ lineId: StorefrontSelectorSchema, voucherId: StorefrontSelectorSchema })),
      shippingVoucherId: Schema.optionalKey(StorefrontSelectorSchema),
    }),
  ),
});

/** The whole-Cart Voucher's own benefit. The lines, total and Tax already reflect it; never subtract it again. */
const StorefrontCartVoucherSchema = Schema.Union([
  Schema.Struct({
    discount: Schema.Struct({
      amount: Schema.String.check(Schema.isPattern(/^(?=.*[1-9])(?:0|[1-9]\d{0,57})(?:\.\d{0,17}[1-9])?$/u)),
      amountBasis: Schema.Literals(['GROSS', 'NET_TAX_EXCLUSIVE']),
      currencyCode: StorefrontCurrencyCodeSchema,
    }),
    kind: Schema.Literal('APPLIED'),
  }),
  Schema.Struct({ kind: Schema.Literal('NOT_APPLIED') }),
]);

const StorefrontCartBlockerSchema = Schema.Struct({
  code: Schema.Literals([
    'AUTHORITY',
    'AVAILABILITY',
    'CART_CLOSED',
    'CURRENCY',
    'EMPTY_CART',
    'MANDATORY_CHOICE',
    'PRICE_RECONFIRMATION',
    'PRICING',
    'PURCHASE_ELIGIBILITY',
    'QUANTITY',
    'SELECTION',
    'TAX',
  ]),
  lineId: Schema.optionalKey(StorefrontSelectorSchema),
  /** `REJECTED`: the owner knows the condition is not met. `UNVERIFIABLE`: no usable answer exists, which is no refusal. */
  outcome: Schema.Literals(['REJECTED', 'UNVERIFIABLE']),
  reason: Schema.String,
});

/**
 * `NO_OPEN_CART` is an answer: a read never creates a Cart and never reveals another holder's. `CART_EXPIRED` is the answer
 * for the holder's own Cart that reached its inactivity boundary (30 days for a Guest, #1977, #1978): it is not restored and
 * states no content; the next add opens another Cart.
 */
export const StorefrontCartReadResponseSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('NO_OPEN_CART') }),
  Schema.Struct({ state: Schema.Literal('CART_EXPIRED') }),
  Schema.Struct({
    amounts: Schema.optionalKey(
      Schema.Struct({
        currencyCode: Schema.String,
        /** How the merchandise is shown; stated only when TAX itself verified it for these very terms. */
        displayMode: Schema.optionalKey(Schema.Literals(['GROSS', 'NET', 'NO_TAX_ADDED'])),
        lines: Schema.Array(Schema.Struct({ amount: Schema.String, lineId: StorefrontSelectorSchema })),
        /** The merchandise Tax TAX decided for these very terms; a Tax TAX did not verify is absent, never zero. */
        tax: Schema.optionalKey(
          Schema.Union([
            Schema.Struct({ amount: Schema.String, currencyCode: Schema.String, kind: Schema.Literal('TAX_AMOUNT') }),
            Schema.Struct({ kind: Schema.Literal('SELLER_NOT_VAT_PAYER') }),
          ]),
        ),
        termsRef: text,
        total: Schema.String,
        voucher: Schema.optionalKey(StorefrontCartVoucherSchema),
      }),
    ),
    cartId: StorefrontSelectorSchema,
    /** The choices the Cart holds, by the owners' identities; absent when it holds none. */
    choices: Schema.optionalKey(StorefrontCartHeldChoicesSchema),
    lines: Schema.Array(StorefrontCartLineSchema),
    readiness: Schema.Struct({
      blockers: Schema.Array(StorefrontCartBlockerSchema),
      state: Schema.Literals(['NOT_READY', 'READY', 'UNVERIFIABLE']),
    }),
    revision,
    state: Schema.Literal('OPEN_CART'),
  }).check(
    Schema.makeFilter(({ amounts, choices }) => {
      const voucher = amounts?.voucher;
      if (voucher !== undefined && choices?.vouchers?.cartVoucherId === undefined) {
        return 'A Cart Voucher outcome requires a held Cart Voucher';
      }
      return voucher?.kind === 'APPLIED' && voucher.discount.currencyCode !== amounts?.currencyCode
        ? 'The Cart Voucher benefit must use the Cart currency'
        : undefined;
    }),
  ),
]);
export type StorefrontCartReadResponse = typeof StorefrontCartReadResponseSchema.Type;

/**
 * The Cart's readiness for Checkout, stated for the revision the owners verified now (#1956, #1995). `ALLOWED` only when
 * the Cart is ready on verified evidence; anything else, an unverifiable Cart included, is `NOT_ALLOWED` with what blocks
 * it. Entering Checkout leaves the Cart open and changes nothing.
 */
export const StorefrontCartCheckoutEntrySchema = Schema.Struct({
  blockers: Schema.Array(StorefrontCartBlockerSchema),
  cartId: StorefrontSelectorSchema,
  entry: Schema.Literals(['ALLOWED', 'NOT_ALLOWED']),
  revision,
  termsRef: Schema.optionalKey(text),
});
export type StorefrontCartCheckoutEntry = typeof StorefrontCartCheckoutEntrySchema.Type;

/**
 * Moves the Guest Cart a visitor holds into the signed-in customer's Cart of the same Market (#1934). The request names no
 * Cart: the Guest session the caller presents and the customer session are the two authorities. `choice` is needed only
 * when both Carts hold content, and nothing is ever merged.
 */
export const StorefrontCartTransferRequestSchema = Schema.Struct({
  choice: Schema.optionalKey(Schema.Literals(['KEEP_RETAIL', 'USE_GUEST'])),
});
export type StorefrontCartTransferRequest = typeof StorefrontCartTransferRequestSchema.Type;

/**
 * What the transfer did. `TRANSFERRED` moved the Guest content and closed the Guest Cart; `CHOICE_REQUIRED` means both
 * Carts hold content and nothing happened; `KEPT_TARGET` kept the customer's Cart; `NOTHING_TO_TRANSFER` found no Guest
 * content. The answer names the customer's Cart and its revision whenever one exists, never the Guest Cart.
 */
export const StorefrontCartTransferResponseSchema = Schema.Struct({
  cartId: Schema.optionalKey(StorefrontSelectorSchema),
  outcome: Schema.Literals(['CHOICE_REQUIRED', 'KEPT_TARGET', 'NOTHING_TO_TRANSFER', 'TRANSFERRED']),
  revision: Schema.optionalKey(revision),
});
export type StorefrontCartTransferResponse = typeof StorefrontCartTransferResponseSchema.Type;

/**
 * Repeats one of the customer's own Orders as a new purchase (#1976, #295). The request names the Order and the
 * purchasing profile it belongs to (a Counterparty Buyer names the Counterparty too), and, where an open Cart exists in
 * the Market, the exact Cart and revision the customer confirmed replacing, empty or not. It carries no price,
 * discount, tax, address, permission or approval: every one of those is judged today.
 */
const StorefrontOrderIdSchema = Schema.toEncoded(text.pipe(Schema.brand('StorefrontOrderId')));
const StorefrontSourceLineIdSchema = Schema.toEncoded(text.pipe(Schema.brand('StorefrontSourceLineId')));

export const StorefrontCartRepeatOrderRequestSchema = Schema.Struct({
  counterpartyId: Schema.optionalKey(StorefrontSelectorSchema),
  orderId: StorefrontOrderIdSchema,
  profileId: StorefrontSelectorSchema,
  replaceOpenCart: Schema.optionalKey(Schema.Struct({ cartId: StorefrontSelectorSchema, revision })),
});
export type StorefrontCartRepeatOrderRequest = typeof StorefrontCartRepeatOrderRequestSchema.Type;

/** The result of one source line of the Order: exactly one per line, with a closed reason when it was not repeated. */
export const StorefrontCartRepeatLineSchema = Schema.Union([
  Schema.Struct({
    lineId: StorefrontSelectorSchema,
    outcome: Schema.Literal('ADDED'),
    sourceLineId: StorefrontSourceLineIdSchema,
  }),
  Schema.Struct({
    lineId: StorefrontSelectorSchema,
    outcome: Schema.Literal('CHANGED'),
    /** Both quantities of the Catalog Quantity Normalization; nothing else ever changes a repeated line. */
    requestedQuantity: StorefrontCartQuantitySchema,
    resultingQuantity: StorefrontCartQuantitySchema,
    sourceLineId: StorefrontSourceLineIdSchema,
  }),
  Schema.Struct({
    outcome: Schema.Literal('SKIPPED'),
    reason: Schema.Literals([
      'CONFIGURATION_CHANGED',
      'CURRENT_RULE_UNAVAILABLE',
      'CURRENT_SELECTION_REQUIRED',
      'NOT_PURCHASABLE',
      'QUANTITY_RULE_CONFLICT',
      'SELECTION_NOT_EQUIVALENT',
      'SOURCE_NOT_REPEATABLE',
    ]),
    sourceLineId: StorefrontSourceLineIdSchema,
  }),
]);

/**
 * What the repeat did. `CREATED` made a new Cart (and closed the one the customer confirmed replacing);
 * `ALREADY_CREATED` is the same repeat answered again; `NOTHING_REPEATED` inserted nothing, created no Cart and closed
 * none, and `reason` tells a proven absence of repeatable lines from a Current rule that could not be read.
 */
export const StorefrontCartRepeatOrderResponseSchema = Schema.Struct({
  cartId: Schema.optionalKey(StorefrontSelectorSchema),
  closedCartId: Schema.optionalKey(StorefrontSelectorSchema),
  lines: Schema.Array(StorefrontCartRepeatLineSchema),
  outcome: Schema.Literals(['ALREADY_CREATED', 'CREATED', 'NOTHING_REPEATED']),
  reason: Schema.optionalKey(Schema.Literals(['CURRENT_RULE_UNAVAILABLE', 'NO_REPEATABLE_LINES'])),
  revision: Schema.optionalKey(revision),
});
export type StorefrontCartRepeatOrderResponse = typeof StorefrontCartRepeatOrderResponseSchema.Type;

/** The minimal answer of a Cart change: what happened and which revision, never the Cart. */
export const StorefrontCartChangeResponseSchema = Schema.Struct({
  cartId: StorefrontSelectorSchema,
  /** Present exactly when the caller is a Guest: the continuity the first change issued or verified. */
  guest: Schema.optionalKey(StorefrontGuestContinuitySchema),
  outcome: Schema.Literals(['CONFIRMED', 'CREATED', 'EMPTIED', 'REMOVED', 'UPDATED']),
  revision,
});
export type StorefrontCartChangeResponse = typeof StorefrontCartChangeResponseSchema.Type;

/** The Cart read states its revision as `ETag` when a Cart is open; no Cart has none. */
const StorefrontCartReadResponseHeadersSchema = Schema.Struct({ etag: Schema.optionalKey(StorefrontEntityTagSchema) });

/**
 * A change answers its owner's acknowledgement and the revision it produced as `ETag`. The Cart Action answers a repeat of
 * a change itself, and nothing tells the edge that an answer is a repeat, so none declares `Idempotent-Replayed`.
 */
export const cartChangedSuccess = <Body extends Schema.Top>(body: Body) =>
  HttpApiSchema.WithHeaders(body, StorefrontCartReadResponseHeadersSchema);

/** A removal answers `204` and the revision it produced as `ETag`. */
export const StorefrontCartRemovedSuccessSchema = HttpApiSchema.WithHeaders(
  HttpApiSchema.NoContent,
  StorefrontCartReadResponseHeadersSchema,
);

/** The owners a Cart read asks; a change asks the same, and issues the Guest continuity of a visitor before its context. */
export const CART_REQUEST_OPERATIONS = [
  STOREFRONT_PURCHASING_CONTEXT,
  `${CUSTOMER_CONTEXT}.api.portal-access-subjects`,
  `${CUSTOMER_CONTEXT}.api.portal-counterparty-subjects`,
  CUSTOMER_PURCHASING_CONTEXT,
  `${CUSTOMER_CONTEXT}.api.issue-purchase-purpose-context`,
  // A signed-in customer's own entry at each owner that decides for the customer, before that owner's first hop (E29 Q2).
  ...PURCHASE_ADMISSIONS,
  // A signed-in candidate that holds a Voucher choice is also entered at Promotion by the customer's own credential, and the
  // storefront workload then confirms exactly those choices of that holder before Pricing is asked (E29, #1957).
  VOUCHER_CHOICE_ADMISSION,
  VOUCHER_CHOICE_CONFIRMATION,
  // The first hop of every owner for the exact candidate, each in its own call with its own credential, then the Cart
  // verifies them as the storefront workload and answers the receipt the customer's own Action opens (ADR-0041).
  QUANTITY_PREPARATION,
  `${CUSTOMER_CONTEXT}.api.commerce-quantity-resolution`,
  ASSORTMENT_ISSUE_PURCHASE,
  CURRENT_AVAILABILITY,
  `${CUSTOMER_CONTEXT}.api.purchase-currency-resolution`,
  `${CUSTOMER_CONTEXT}.api.payment-terms-resolution`,
  `${CUSTOMER_CONTEXT}.api.guest-payment-terms-resolution`,
  // A candidate that holds a Voucher choice is priced twice (PO decision H4): for its goods, then, with TAX's GROSS basis of
  // those terms, with the choice. The second Pricing hop is the same operation again, counted in the route's attempts.
  PRICING_PURCHASE,
  TAX_GROSS_BASIS,
  CART_VERIFY_CANDIDATE,
  `${COMMERCE_CART}.api.current-cart`,
  `${COMMERCE_CART}.api.checkout-entry`,
] as const;

const cartEndpoints = [
  HttpApiEndpoint.get('read', '/storefront/v1/carts/current', {
    error: storefrontProblemSchemas,
    query: StorefrontCartQuerySchema,
    success: HttpApiSchema.WithHeaders(StorefrontCartReadResponseSchema, StorefrontCartReadResponseHeadersSchema),
  }),
  HttpApiEndpoint.get('checkout-entry', '/storefront/v1/carts/current/checkout-entry', {
    error: storefrontProblemSchemas,
    query: StorefrontCartQuerySchema,
    success: HttpApiSchema.WithHeaders(StorefrontCartCheckoutEntrySchema, StorefrontCartReadResponseHeadersSchema),
  }),
] as const;

export const cartsGroupDefinition = HttpApiGroup.make('carts')
  .add(...cartEndpoints)
  .middleware(StorefrontChannelBoundary)
  .annotateMerge(
    storefrontEndpoints(cartEndpoints, {
      'checkout-entry': cartRead({
        ownerIssues: CART_CHECKOUT_ENTRY_ISSUES,
        ownerOperations: CART_REQUEST_OPERATIONS,
        purpose:
          'Whether the caller may enter Checkout with the Cart as it is now: the Cart is read with the amounts its owners verified, and entry is allowed only when it is ready on that evidence. A Cart that cannot be verified is not ready, never assumed ready; entering changes nothing and leaves the Cart open.',
      }),
      read: cartRead({
        ownerIssues: CART_READ_ISSUES,
        ownerOperations: CART_REQUEST_OPERATIONS,
        purpose:
          'The caller’s own Cart of the Market with its lines, the verified amounts and what blocks it. No Cart is an answer, never a Cart created by reading; a Cart the caller cannot hold is the same answer. A Guest presents its Guest session; a signed-in customer its session.',
      }),
    }),
  );

/**
 * Named, so that declaration emit prints the group by this name where the edge's manifest and API merge every group:
 * an anonymous group type pushes the composed contract past the compiler's serialization limit (TS7056).
 */
export type CartsChannelGroupContract = HttpApiGroup.HttpApiGroup<
  'carts',
  HttpApiGroup.Endpoints<typeof cartsGroupDefinition>
>;

const cartsGroupDefinitionNamed: CartsChannelGroupContract = cartsGroupDefinition;

export const CartsChannelApi = HttpApi.make('CartsChannelApi').add(cartsGroupDefinitionNamed);

/** The owners a Cart change asks, in call order: the holder (a Guest's continuity issued here), the context, the Cart. */
export const CART_CHANGE_OPERATIONS = [
  ...CART_REQUEST_OPERATIONS.slice(0, 4),
  `${CUSTOMER_CONTEXT}.issue-guest-session`,
  ...CART_REQUEST_OPERATIONS.slice(4),
] as const;

/**
 * The most occurrences of one candidate the edge composes owner evidence for. Each is asked of Catalog, Assortment and
 * Availability in its own call, so the route's owner-attempt budget is bounded by it; a Cart beyond it is not verified,
 * never partly verified.
 */
export const CART_COMPOSITION_OCCURRENCES = 20;
