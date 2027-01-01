/**
 * Demo divergence (demo/sales-crm only): a storefront order as Merchandise places it, the one Merchandise command a
 * storefront may send: its request (lines with the prices the customer saw, contact, addresses, market) and its
 * result (placed, replayed, rejected with issues, or valid on a dry run). Merchandise runs it as
 * `PlaceStorefrontOrder`; the Storefront API edge's demo order route and the demo storefronts state it from here.
 */
import { DealerDiscountSchema } from '@app/shared-contracts/order-line-amounts';
import { AkrosPickupBranchSchema } from './domain/akros-shipping.ts';
import { Schema } from 'effect';

import { MarketIdSchema, StorefrontMarketSchema } from './domain/market-offers.ts';
import {
  AvailabilitySchema,
  ClientRequestIdSchema,
  CustomerAccountIdSchema,
  CustomerGroupPriceSchema,
  MinorAmountSchema,
  OrderAddressSchema,
  OrderBillingCompanySchema,
  OrderContactSchema,
  OrderCutRequestSchema,
  OrderCutSnapshotSchema,
  OrderDeliveryRecipientSchema,
  OrderIdReferenceSchema,
  OrderIdSchema,
  OrderPaymentSchema,
  OrderPaymentStatusSchema,
  OrderStatusSchema,
  PartyIdSchema,
  ProductIdReferenceSchema,
  ProductIdSchema,
  ProfileCuttingSchema,
  ShippingMethodSchema,
  StorefrontPaymentMethodSchema,
  StorefrontPaymentProviderSchema,
  VariantIdReferenceSchema,
  VariantIdSchema,
} from './domain/merchandise-model.ts';
import { MAX_QUANTITY, MAX_STOREFRONT_CART_LINES, hasQuantityPrecision } from './domain/order-quantity.ts';
import { SubmitStorefrontWithdrawalCommandSchema } from './withdrawal.ts';

export const QuantitySchema = Schema.Finite.check(
  Schema.isBetween({ maximum: MAX_QUANTITY, minimum: 0.001 }),
  Schema.makeFilter(hasQuantityPrecision),
);

/** One storefront cart line: the net unit price the customer saw is re-validated on the server (net first). */
export const StorefrontOrderLineRequestSchema = Schema.Struct({
  /**
   * Storefront server only: the signed-in customer's Price Group price of the unit, read by the storefront from
   * Pricing through Commerce's portal (never a browser value). Used only when it names the unit's own Catalog variant.
   */
  customerGroupPrice: Schema.optionalKey(CustomerGroupPriceSchema),
  cut: Schema.optionalKey(OrderCutRequestSchema),
  /** Like the group claim: server-only, obtained through the admitted portal session. */
  dealerDiscountBps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 1 }))),
  expectedCutGrossMinor: Schema.optionalKey(MinorAmountSchema),
  expectedCutMaterialNetMinor: Schema.optionalKey(MinorAmountSchema),
  expectedCutProfile: Schema.optionalKey(ProfileCuttingSchema),
  /** The net unit price the shopper was shown (the gross one is information only). */
  expectedUnitPriceMinor: MinorAmountSchema,
  productId: ProductIdSchema,
  quantity: QuantitySchema,
  variantId: Schema.optionalKey(VariantIdSchema),
});
export const ApplyPlaceStorefrontOrderCommandSchema = Schema.TaggedStruct('PlaceStorefrontOrder', {
  billingAddress: Schema.optionalKey(OrderAddressSchema),
  billingCompany: Schema.optionalKey(OrderBillingCompanySchema),
  clientRequestId: Schema.Trim.pipe(
    Schema.decodeTo(ClientRequestIdSchema.check(Schema.isMinLength(8), Schema.isMaxLength(120))),
  ),
  contact: Schema.optionalKey(OrderContactSchema),
  customerAccountId: Schema.optionalKey(CustomerAccountIdSchema.check(Schema.isMinLength(1), Schema.isMaxLength(300))),
  deliveryAddress: Schema.optionalKey(OrderAddressSchema),
  deliveryRecipient: Schema.optionalKey(OrderDeliveryRecipientSchema),
  dryRun: Schema.optionalKey(Schema.Boolean),
  /** The payment fee the shopper was shown; the order is refused (PAYMENT_PRICE_CHANGED) at another fee. */
  expectedPaymentPriceMinor: Schema.optionalKey(MinorAmountSchema),
  /** Acknowledge the separately displayed estimate, not a shipping charge. */
  expectedShippingFromMinor: Schema.optionalKey(MinorAmountSchema.check(Schema.isGreaterThan(0))),
  expectedShippingPriceMinor: Schema.optionalKey(MinorAmountSchema),
  /** The gross total the shopper's recap showed; the order is refused (TOTAL_CHANGED) at another total. */
  expectedTotalMinor: Schema.optionalKey(MinorAmountSchema),
  lines: Schema.Array(StorefrontOrderLineRequestSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_STOREFRONT_CART_LINES),
  ),
  /**
   * The language the shopper bought in (the storefront path locale, e.g. `en`): the order lines keep the product and
   * variant names that language showed (Czech where the product has no name in it). Absent means Czech.
   */
  locale: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z]{2,3}$/u))),
  /**
   * Storefront market: only products offered there are accepted, every expected price (lines, shipping) is in the
   * market currency and the order is repriced and stored in it (see `market` on the order).
   */
  marketId: Schema.optionalKey(MarketIdSchema),
  /** ABRA stores at most 160 characters; a longer note rejects the whole order there. */
  note: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(160))),
  partyId: Schema.optionalKey(PartyIdSchema),
  paymentMethod: Schema.optionalKey(StorefrontPaymentMethodSchema),
  pickupBranch: Schema.optionalKey(AkrosPickupBranchSchema),
  shippingMethod: ShippingMethodSchema,
  shipTogether: Schema.optionalKey(Schema.Boolean),
});

export const StorefrontIssueCodeSchema = Schema.Literals([
  'NOT_FOUND',
  'NOT_AVAILABLE',
  'VARIANT_REQUIRED',
  'OUT_OF_STOCK',
  'INSUFFICIENT_STOCK',
  'AVAILABILITY_UNKNOWN',
  'MINIMUM_QUANTITY',
  'PACKAGE_QUANTITY',
  'PRICE_CHANGED',
  'PRICE_UNAVAILABLE',
  'SHIPPING_PRICE_CHANGED',
  /** The chosen payment method's fee differs from `expectedPaymentPriceMinor`. */
  'PAYMENT_PRICE_CHANGED',
  /** The chosen payment method is not offered by this deployment (the demo card gateway is switched off). */
  'PAYMENT_UNAVAILABLE',
  /** The chosen payment does not go with the chosen shipping (cash at the store without pickup, cash on delivery with it). */
  'PAYMENT_SHIPPING_MISMATCH',
  /** The chosen shipping method is not offered by this e-shop (its carriers and pickup, `offeredShippingMethodsOf`). */
  'SHIPPING_UNAVAILABLE',
  /** A payment outcome or a new payment for an order that no longer waits for payment (cancelled): nothing is recorded. */
  'ORDER_NOT_PAYABLE',
  /** A new online payment of an order whose payment is already paid: no gateway session is opened. */
  'ORDER_ALREADY_PAID',
  /** The order's gross total (net first) differs from `expectedTotalMinor`. */
  'TOTAL_CHANGED',
  /** The order names a market that has no offer/price list configured (no product is offered there). */
  'MARKET_UNAVAILABLE',
  /** The product (or variant) is not offered in the order's market. */
  'NOT_OFFERED_IN_MARKET',
]);
export type StorefrontIssueCode = typeof StorefrontIssueCodeSchema.Type;

export const StorefrontIssueSchema = Schema.Struct({
  availability: Schema.optionalKey(AvailabilitySchema),
  availableQuantity: Schema.optionalKey(Schema.Finite),
  code: StorefrontIssueCodeSchema,
  /** NOT_FOUND for a VAT registration rather than a cart line. */
  currentUnitPriceMinor: Schema.optionalKey(MinorAmountSchema),
  expectedUnitPriceMinor: Schema.optionalKey(MinorAmountSchema),
  field: Schema.optionalKey(Schema.Literal('billingCompany.dic')),
  message: Schema.String,
  productId: Schema.optionalKey(ProductIdReferenceSchema),
  variantId: Schema.optionalKey(VariantIdReferenceSchema),
});
export type StorefrontIssue = typeof StorefrontIssueSchema.Type;

export const StorefrontOrderLineResultSchema = Schema.Struct({
  cut: Schema.optionalKey(OrderCutSnapshotSchema),
  lineTotalMinor: MinorAmountSchema,
  name: Schema.String,
  productId: ProductIdReferenceSchema,
  quantity: Schema.Finite,
  sku: Schema.String,
  unitPriceMinor: MinorAmountSchema,
  variantId: Schema.optionalKey(VariantIdReferenceSchema),
  variantName: Schema.optionalKey(Schema.String),
});

export const StorefrontPaymentOutcomeSchema = Schema.Literals(['PAID', 'FAILED', 'CANCELLED', 'PENDING']);
export type StorefrontPaymentOutcome = typeof StorefrontPaymentOutcomeSchema.Type;

/** Records a hosted-provider payment attempt (PENDING names the transId) or a confirmed outcome; no card data crosses. */
export const RecordStorefrontPaymentCommandSchema = Schema.TaggedStruct('RecordStorefrontPayment', {
  orderId: OrderIdSchema,
  outcome: StorefrontPaymentOutcomeSchema,
  provider: StorefrontPaymentProviderSchema,
  providerRef: Schema.String.check(Schema.isPattern(/^(?:mock-[a-f0-9-]{36}|[A-Za-z0-9._~-]{1,64})$/u)),
});
export type RecordStorefrontPaymentCommand = typeof RecordStorefrontPaymentCommandSchema.Type;

/**
 * Opens the online payment of one placed order again (after the shopper left, cancelled or failed it at the gateway):
 * Merchandise answers the order's number, total and market (outcome PAYMENT_STARTED) only to its own shopper, proven by
 * the order's secret submission id (a guest) or by the customer account the edge proves from the portal session. It
 * writes nothing. Another shopper's order is NOT_FOUND; a cancelled order or one not paid online is ORDER_NOT_PAYABLE;
 * a paid one is ORDER_ALREADY_PAID. The owning storefront decides whether card payment is offered.
 */
export const StartStorefrontPaymentCommandSchema = Schema.TaggedStruct('StartStorefrontPayment', {
  clientRequestId: Schema.optionalKey(ClientRequestIdSchema.check(Schema.isMinLength(8), Schema.isMaxLength(120))),
  customerAccountId: ApplyPlaceStorefrontOrderCommandSchema.fields.customerAccountId,
  orderId: OrderIdSchema,
});
export type StartStorefrontPaymentCommand = typeof StartStorefrontPaymentCommandSchema.Type;

export const StorefrontPaymentAlternativeSchema = Schema.Struct({
  expectedPaymentPriceMinor: MinorAmountSchema,
  expectedTotalMinor: MinorAmountSchema,
  paymentMethod: Schema.Literals(['BANK_TRANSFER_ADVANCE', 'CASH_ON_DELIVERY', 'CASH_AT_STORE']),
});
export type StorefrontPaymentAlternative = typeof StorefrontPaymentAlternativeSchema.Type;

/** Without confirmation this is a read-only quotation. A write must repeat the selected method and both amounts. */
export const ChangeStorefrontPaymentCommandSchema = Schema.TaggedStruct('ChangeStorefrontPayment', {
  clientRequestId: StartStorefrontPaymentCommandSchema.fields.clientRequestId,
  confirmation: Schema.optionalKey(StorefrontPaymentAlternativeSchema),
  customerAccountId: ApplyPlaceStorefrontOrderCommandSchema.fields.customerAccountId,
  marketId: Schema.optionalKey(MarketIdSchema),
  orderId: OrderIdSchema,
});
export type ChangeStorefrontPaymentCommand = typeof ChangeStorefrontPaymentCommandSchema.Type;

/**
 * Settles a submission whose answer the storefront lost: under the same company write lock that places orders, it answers
 * the order placed for this `clientRequestId` (outcome REPLAYED) or, when there is none, records the submission as
 * abandoned (outcome ABANDONED), so a later PlaceStorefrontOrder with that id is refused instead of placing a second
 * order. An order of a customer account is answered only for that account.
 */
export const AbandonStorefrontSubmissionCommandSchema = Schema.TaggedStruct('AbandonStorefrontSubmission', {
  clientRequestId: ApplyPlaceStorefrontOrderCommandSchema.fields.clientRequestId,
  customerAccountId: ApplyPlaceStorefrontOrderCommandSchema.fields.customerAccountId,
});
export type AbandonStorefrontSubmissionCommand = typeof AbandonStorefrontSubmissionCommandSchema.Type;

export const StorefrontOrderCommandSchema = Schema.Union([
  ApplyPlaceStorefrontOrderCommandSchema,
  RecordStorefrontPaymentCommandSchema,
  StartStorefrontPaymentCommandSchema,
  ChangeStorefrontPaymentCommandSchema,
  AbandonStorefrontSubmissionCommandSchema,
  SubmitStorefrontWithdrawalCommandSchema,
]);
export type StorefrontOrderCommand = typeof StorefrontOrderCommandSchema.Type;
export type SubmitStorefrontWithdrawalCommand = typeof SubmitStorefrontWithdrawalCommandSchema.Type;

export {
  StorefrontWithdrawalDeadlineStateSchema,
  StorefrontWithdrawalRecordSchema,
  StorefrontWithdrawalRequestSchema,
  StorefrontWithdrawalResultSchema,
  SubmitStorefrontWithdrawalCommandSchema,
} from './withdrawal.ts';
export type {
  StorefrontWithdrawalDeadlineState,
  StorefrontWithdrawalRecord,
  StorefrontWithdrawalRequest,
  StorefrontWithdrawalResult,
} from './withdrawal.ts';

export const StorefrontOrderResultSchema = Schema.Struct({
  issues: Schema.Array(StorefrontIssueSchema),
  lines: Schema.Array(StorefrontOrderLineResultSchema),
  /** With `marketId`: the market every amount of this result is in. */
  market: Schema.optionalKey(StorefrontMarketSchema),
  orderId: Schema.optionalKey(OrderIdReferenceSchema),
  orderNumber: Schema.optionalKey(Schema.String),
  outcome: Schema.Literals([
    'PLACED',
    'REPLAYED',
    'REJECTED',
    'VALID',
    'PAYMENT_RECORDED',
    'PAYMENT_STARTED',
    'ABANDONED',
  ]),
  /** The proven shopper's contact for opening a hosted payment; never present in a placement answer. */
  payer: Schema.optionalKey(
    Schema.Struct({
      email: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(254)),
      name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    }),
  ),
  payment: Schema.optionalKey(OrderPaymentSchema),
  paymentAlternatives: StorefrontPaymentAlternativeSchema.pipe(Schema.Array, Schema.optionalKey),
  paymentMinor: Schema.optionalKey(MinorAmountSchema),
  paymentStatus: Schema.optionalKey(OrderPaymentStatusSchema),
  shippingFromMinor: Schema.optionalKey(MinorAmountSchema.check(Schema.isGreaterThan(0))),
  shippingPriceMinor: Schema.optionalKey(MinorAmountSchema),
  status: Schema.optionalKey(OrderStatusSchema),
  totalMinor: Schema.optionalKey(MinorAmountSchema),
  totalVatMinor: Schema.optionalKey(MinorAmountSchema),
});
export type StorefrontOrderResult = typeof StorefrontOrderResultSchema.Type;

export const PlaceStorefrontOrderPayloadSchema = Schema.Struct({
  command: StorefrontOrderCommandSchema,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

/** Editable presentation snapshots only. An order always revalidates the selections and prices. */
export const CartDraftLineSchema = Schema.Struct({
  cut: Schema.optionalKey(OrderCutRequestSchema),
  cutQuote: Schema.optionalKey(OrderCutSnapshotSchema),
  dealerDiscount: Schema.optionalKey(DealerDiscountSchema),
  imageAlt: Schema.String,
  imageSrc: Schema.String,
  lengthMm: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  minimumQuantity: Schema.Finite.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  parcelWeightGrams: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  priceExcludingVatMinor: Schema.optionalKey(MinorAmountSchema),
  priceGroupStamp: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
  priceMinor: MinorAmountSchema,
  productId: ProductIdSchema,
  quantity: QuantitySchema,
  quantityPriceFrom: Schema.optionalKey(Schema.Finite),
  quantityStep: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  sku: Schema.String,
  slug: Schema.String,
  stockCount: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  unit: Schema.String,
  unitWeightKg: Schema.optionalKey(Schema.Finite),
  variantId: Schema.optionalKey(VariantIdSchema),
  variantLabel: Schema.optionalKey(Schema.String),
  vatRate: Schema.optionalKey(Schema.Finite),
  yourPrice: Schema.optionalKey(Schema.Literal(true)),
});

const cartId = Schema.NonEmptyString.check(Schema.isMaxLength(80)).pipe(Schema.brand('StorefrontCartId'));
export const CartCollectionSchema = Schema.Struct({
  activeCartId: cartId,
  carts: Schema.NonEmptyArray(
    Schema.Struct({
      cart: Schema.Struct({
        lines: Schema.Array(CartDraftLineSchema).check(Schema.isMaxLength(MAX_STOREFRONT_CART_LINES)),
        version: Schema.Literal(3),
      }),
      id: cartId,
      name: Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(80)),
    }),
  ).check(Schema.isMaxLength(30)),
  lastGuestMerge: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
}).check(
  Schema.makeFilter(({ activeCartId, carts }) => {
    const ids = new Set(carts.map(({ id }) => id));
    return (
      ids.has(activeCartId) &&
      ids.size === carts.length &&
      new Set(carts.map(({ name }) => name.toLocaleLowerCase('cs-CZ'))).size === carts.length
    );
  }),
);
export const CartLookupSchema = Schema.Struct({ customerAccountId: CustomerAccountIdSchema, marketId: MarketIdSchema });
export const CartSnapshotSchema = Schema.Struct({
  ...CartLookupSchema.fields,
  collection: Schema.optionalKey(CartCollectionSchema),
  revision: PlaceStorefrontOrderPayloadSchema.fields.expectedRevision,
});
export const SaveCustomerCartsSchema = Schema.TaggedStruct('SaveCustomerCarts', {
  ...CartLookupSchema.fields,
  collection: CartCollectionSchema,
});
export const SaveCustomerCartsPayloadSchema = Schema.Struct({
  command: SaveCustomerCartsSchema,
  expectedRevision: PlaceStorefrontOrderPayloadSchema.fields.expectedRevision,
});
