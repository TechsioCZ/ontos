/**
 * Demo divergence (demo/sales-crm only): the storefront views of Merchandise's records read and their answers, the
 * only views a storefront may ask for (`storefront: true`): a catalog page, the checkout options, a guest order's
 * receipt or status, and a signed-in customer's own orders. Merchandise answers them in its records read; the
 * Storefront API edge's demo records route admits only these views and answers only the storefront fields below.
 */
import { AkrosParcelSettingsSchema, AkrosPickupLocationsSchema } from './domain/akros-shipping.ts';
import { MAX_STOREFRONT_CART_LINES } from './domain/order-quantity.ts';
import { EffectiveFeedsSchema, FeedMarketLookupSchema } from './feed-settings.ts';
import { CartLookupSchema, CartSnapshotSchema } from './storefront-order.ts';
import { Schema, Struct } from 'effect';

import { LocalizedVariantNamesSchema } from './domain/localized-names.ts';
import { MarketCurrencySchema, MarketIdSchema, StorefrontMarketSchema } from './domain/market-offers.ts';
import {
  CategoryNodeSchema,
  ClientRequestIdSchema,
  CustomerAccountIdSchema,
  AvailabilitySchema,
  MinorAmountSchema,
  OrderIdReferenceSchema,
  OrderErpDocumentFileSchema,
  OrderErpDocumentReportSchema,
  OrderErpStateSchema,
  OrderIdSchema,
  OrderPaymentStatusSchema,
  OrderQuantityModeSchema,
  OrderSchema,
  OrderStatusSchema,
  ProductIdReferenceSchema,
  ProductRecordSchema,
  ShippingMethodSchema,
  FeedNameSchema,
  FeedAccessSchema,
  WarehouseDisplayReadSchema,
  StorefrontAppIdSchema,
  StorefrontPaymentMethodSchema,
  StorefrontPaymentProviderSchema,
  VariantIdReferenceSchema,
} from './domain/merchandise-model.ts';

/**
 * Storefront catalog page (only with `storefront: true`). Filters combine with AND; `featured` lists the homepage
 * products (`homepageFeaturedProductIds` order, then `isRecommended`). Defaults: page 1, pageSize 24, fields `full`,
 * includeCategories true, source order unless `sort`. `availability` in-stock = IN_STOCK|LOW_STOCK,
 * out-of-stock = OUT_OF_STOCK|UNKNOWN. `minMinor`/`maxMinor` compare the gross `grossPriceMinor`.
 * `fields: 'card'` omits variantRecords, description, descriptionParagraphs and parameters (listing pages); every
 * product carries `variantSummary`. A `full` page holds up to `pageSize` products while their variants fit the variant
 * budget (the first product always fits); `productsNextOffset` is the `offset` of the next page when products remain,
 * so a walk reads on from it. `offset` (a product row, instead of `page`) starts the page and marks a walk, whose
 * pages have a larger variant budget and also end by their size in bytes.
 * With `variantIds` a `full` page is limited to 50 products unless the cart also specifies the product IDs.
 * Cards also carry `storefrontVariantPreview`: at most three active sellable variant names in owner order,
 * plus their total count; an empty preview means no active sellable variants. Raw variant records stay omitted.
 * `mode: 'categories'` skips product reads/counts and returns `products: []` without product paging/featured metadata;
 * category selection, publication visibility and ordering are unchanged. Default mode: `products`.
 * `mode: 'suggestions'` answers `suggestions` instead of `products`: every product a listing of `storefrontAppId` shows
 * in `marketId`, in name order, for a storefront that answers its header search from memory. Every filter, `sort` and
 * page size is ignored; a page ends at a fixed number of products and variants, and `offset` reads on from
 * `productsNextOffset`.
 * `marketId` (commerce market): every mode returns only the products offered in that market (unknown market: none),
 * every price field is in the market currency, `minMinor`/`maxMinor` are market-currency bounds, and the response
 * carries `market`. With `storefrontCheckout` it also converts the shipping prices.
 */
export const StorefrontCatalogQuerySchema = Schema.Struct({
  availability: Schema.optionalKey(Schema.Literals(['in-stock', 'out-of-stock'])),
  categorySlug: Schema.optionalKey(Schema.String),
  featured: Schema.optionalKey(Schema.Boolean),
  feed: Schema.optionalKey(FeedNameSchema),
  fields: Schema.optionalKey(Schema.Literals(['card', 'full'])),
  label: Schema.optionalKey(Schema.Literals(['action', 'recommended', 'sale', 'new'])),
  marketId: Schema.optionalKey(MarketIdSchema),
  maxMinor: Schema.optionalKey(MinorAmountSchema),
  minMinor: Schema.optionalKey(MinorAmountSchema),
  mode: Schema.optionalKey(Schema.Literals(['products', 'categories', 'suggestions'])),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  page: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  pageSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 250, minimum: 1 }))),
  productIds: Schema.optionalKey(
    Schema.Array(ProductIdReferenceSchema).check(Schema.isMaxLength(MAX_STOREFRONT_CART_LINES)),
  ),
  q: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  slug: Schema.optionalKey(Schema.String),
  sort: Schema.optionalKey(Schema.Literals(['name', 'price-asc', 'price-desc'])),
  /** Selects this company's saved listing policy for this storefront; omitted lists every published product. */
  storefrontAppId: Schema.optionalKey(StorefrontAppIdSchema),
  /**
   * Cart/checkout: with `fields: 'full'`, each product's `variantRecords` hold only these variants. A cart
   * specifying both product and variant IDs can read one complete selection of up to 200 lines. Without it a `full` page is bounded by the variant budget (see above).
   */
  includeCategories: Schema.optionalKey(Schema.Boolean),
  variantIds: Schema.optionalKey(
    Schema.Array(VariantIdReferenceSchema).check(Schema.isMaxLength(MAX_STOREFRONT_CART_LINES)),
  ),
  /** With includeCategories false: only the active category and its children, not the navigation tree. */
  includeCategoryContent: Schema.optionalKey(Schema.Boolean),
});
export type StorefrontCatalogQuery = typeof StorefrontCatalogQuerySchema.Type;

/** Customer-safe order status: no contact, address, lines or totals. `statusLabel` is Czech. */
/** An ERP document's PDF as a shopper sees it: its name and size, never where Core Media stores it. */
export const StorefrontOrderDocumentFileSchema = Schema.Struct(
  Struct.omit(OrderErpDocumentFileSchema.fields, ['contentSha256', 'mediaAssetId']),
);

/** An ERP document of the order whose PDF the shopper can download (`storefront-merchandise.order-document`). */
export const StorefrontOrderStatusDocumentSchema = Schema.Struct({
  file: StorefrontOrderDocumentFileSchema,
  kind: OrderErpDocumentReportSchema.fields.kind,
  number: OrderErpDocumentReportSchema.fields.number,
});

export const StorefrontOrderStatusSchema = Schema.Struct({
  /** The ERP documents of the order with a PDF to download; absent while there is none. */
  documents: StorefrontOrderStatusDocumentSchema.pipe(Schema.Array, Schema.optionalKey),
  id: OrderIdReferenceSchema,
  number: Schema.String,
  payment: Schema.optionalKey(
    Schema.Struct({
      label: Schema.String,
      method: StorefrontPaymentMethodSchema,
      status: OrderPaymentStatusSchema,
    }),
  ),
  status: OrderStatusSchema,
  statusLabel: Schema.String,
  /** One freight amount: either an indicative minimum or the confirmed charge, never a sum. */
  toptrans: Schema.optionalKey(
    Schema.Struct({
      amountMinor: MinorAmountSchema.check(Schema.isGreaterThan(0)),
      currency: MarketCurrencySchema,
      pending: Schema.Boolean,
    }),
  ),
  updatedAt: Schema.DateTimeUtcFromString,
});
export type StorefrontOrderStatus = typeof StorefrontOrderStatusSchema.Type;

/** Storefront status lookup: both the order id and the secret clientRequestId the storefront generated must match. */
export const StorefrontOrderStatusLookupSchema = Schema.Struct({
  clientRequestId: ClientRequestIdSchema.check(Schema.isMinLength(8), Schema.isMaxLength(120)),
  orderId: OrderIdSchema,
});

/** The payment lookup of one storefront order by its order number, for the verified gateway notify. */
export const StorefrontPaymentOrderLookupSchema = Schema.Struct({
  orderNumber: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  /** Select the registered transaction behind this notification, not a more recent retry. */
  providerRef: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._~-]{1,64}$/u))),
});
export type StorefrontPaymentOrderLookup = typeof StorefrontPaymentOrderLookupSchema.Type;

/** What a verified gateway notify needs of one order: its amount, currency and requested payment attempt. */
export const StorefrontPaymentOrderSchema = Schema.Struct({
  currency: MarketCurrencySchema,
  id: OrderIdReferenceSchema,
  number: Schema.String,
  payment: Schema.Struct({
    provider: Schema.optionalKey(StorefrontPaymentProviderSchema),
    providerRef: Schema.optionalKey(Schema.String),
    status: OrderPaymentStatusSchema,
  }),
  totalMinor: MinorAmountSchema,
});
export type StorefrontPaymentOrder = typeof StorefrontPaymentOrderSchema.Type;

/** A signed-in customer's own orders: the account the portal session admits, newest first, or one of them. */
export const StorefrontCustomerOrdersLookupSchema = Schema.Struct({
  customerAccountId: CustomerAccountIdSchema,
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  orderId: Schema.optionalKey(OrderIdSchema),
});
export type StorefrontCustomerOrdersLookup = typeof StorefrontCustomerOrdersLookupSchema.Type;

/** A guest order's receipt by the secret submission id the storefront generated: at most that one order. */
const StorefrontGuestReceiptViewSchema = Schema.Struct({
  includeCategories: Schema.Literal(false),
  limit: Schema.Literal(0),
  orderClientRequestId: ClientRequestIdSchema.check(Schema.isMinLength(8), Schema.isMaxLength(120)),
  ordersLimit: Schema.Literal(1),
  storefront: Schema.Literal(true),
});

/** A catalog page, the checkout options (with a catalog `categories` page for the market) or an order status. */
const StorefrontCatalogViewSchema = Schema.Struct({
  storefront: Schema.Literal(true),
  storefrontCatalog: Schema.optionalKey(StorefrontCatalogQuerySchema),
  storefrontCheckout: Schema.optionalKey(Schema.Literal(true)),
  storefrontOrderStatus: Schema.optionalKey(StorefrontOrderStatusLookupSchema),
  storefrontPaymentOrder: Schema.optionalKey(StorefrontPaymentOrderLookupSchema),
});

/** The customer's own orders; the edge admits it only for the account the presented portal session proves. */
const StorefrontCustomerOrdersViewSchema = Schema.Struct({
  storefront: Schema.Literal(true),
  storefrontCustomerOrders: StorefrontCustomerOrdersLookupSchema,
});

/** The settings in force of every product feed of one market (`storefrontFeeds` of the answer), and nothing else. */
const StorefrontFeedsViewSchema = Schema.Struct({
  storefront: Schema.Literal(true),
  storefrontFeeds: FeedMarketLookupSchema,
});

/** The storefront views of the records read; any other field of the staff view is refused. */
export const StorefrontRecordsViewSchema = Schema.Union([
  Schema.Struct({ storefront: Schema.Literal(true), storefrontCustomerCarts: CartLookupSchema }),
  StorefrontFeedsViewSchema,
  StorefrontCustomerOrdersViewSchema,
  StorefrontGuestReceiptViewSchema,
  StorefrontCatalogViewSchema,
]);
export type StorefrontRecordsView = typeof StorefrontRecordsViewSchema.Type;

export const StorefrontRecordsRequestSchema = Schema.Struct({ view: StorefrontRecordsViewSchema });
export type StorefrontRecordsRequest = typeof StorefrontRecordsRequestSchema.Type;

/**
 * The views a storefront asks for without naming a customer: a catalog page, the checkout options, a guest order's
 * receipt or status, or the settings of the product feeds. A customer's own orders are asked for separately, for the account a portal session proves.
 */
export const StorefrontPublicRecordsRequestSchema = Schema.Struct({
  view: Schema.Union([StorefrontFeedsViewSchema, StorefrontGuestReceiptViewSchema, StorefrontCatalogViewSchema]),
});
export type StorefrontPublicRecordsRequest = typeof StorefrontPublicRecordsRequestSchema.Type;

export const StorefrontPaymentMethodOptionSchema = Schema.Struct({
  id: StorefrontPaymentMethodSchema,
  priceMinor: MinorAmountSchema,
  /** The offered shipping methods this payment goes with (`paymentFitsShipping`); an order pairing others is refused. */
  shippingMethodIds: Schema.Array(ShippingMethodSchema),
  title: Schema.String,
});

/** The checkout options of the storefront's company: shipping methods and prices, payment and tracking. */
export const StorefrontCheckoutOptionsSchema = Schema.Struct({
  carrierTrackingAvailable: Schema.Boolean,
  parcelTariffs: Schema.optionalKey(AkrosParcelSettingsSchema),
  paymentAvailable: Schema.Boolean,
  paymentMethods: StorefrontPaymentMethodOptionSchema.pipe(Schema.Array, Schema.optionalKey),
  shippingMethods: Schema.Array(
    Schema.Struct({
      fromMinor: Schema.optionalKey(MinorAmountSchema.check(Schema.isGreaterThan(0))),
      id: ShippingMethodSchema,
      pickupBranches: Schema.optionalKey(AkrosPickupLocationsSchema),
      priceMinor: MinorAmountSchema,
      title: Schema.String,
    }),
  ),
});

/** An ERP document as the customer sees it: its PDF by name and size, never where Core Media stores it. */
const StorefrontOrderErpDocumentSchema = Schema.Struct({
  ...OrderErpDocumentReportSchema.fields,
  file: Schema.optionalKey(StorefrontOrderDocumentFileSchema),
});

/** What the customer sees of the ERP's report: shipments and document numbers, never the ERP's ids or raw state. */
const StorefrontOrderErpStateSchema = Schema.Struct({
  ...Struct.omit(OrderErpStateSchema.fields, ['abraStatus', 'documents', 'erpDocumentId', 'status']),
  documents: StorefrontOrderErpDocumentSchema.pipe(Schema.Array, Schema.optionalKey),
});

/**
 * The order a storefront answers: every field but `vies` and `erpImport`, which only staff and the ERP integrator see, and
 * `storefrontAppId`, which only decides the order's e-mails, and `placedByStaff`, with the customer's part of `erpState`.
 */
const StorefrontOrderSchema = Schema.Struct({
  ...Struct.omit(OrderSchema.fields, ['erpImport', 'erpState', 'placedByStaff', 'storefrontAppId', 'vies']),
  erpState: Schema.optionalKey(StorefrontOrderErpStateSchema),
});

/**
 * One active, priced variant of a suggestion: the search offer (`SearchVariantOfferSchema`) by position, because a
 * catalogue holds about 20,000 of them.
 */
/* oxlint-disable effect-native/no-nullable-schema-field -- null keeps a missing value's position in the compact row. */
export const StorefrontSuggestionVariantSchema = Schema.Tuple([
  /** id */
  VariantIdReferenceSchema,
  /** name */
  Schema.String,
  /** sku; a variant without its own answers to its product's */
  Schema.String,
  /** the folded text the search compares, name and SKU included */
  Schema.String,
  /** availability */
  AvailabilitySchema,
  /** stockOnHand */
  Schema.Finite,
  /** grossPriceMinor; 0 when no price can be shown */
  MinorAmountSchema,
  /** priceMinor */
  MinorAmountSchema,
  /** displayPriceExcludingVatMinor */
  Schema.NullOr(MinorAmountSchema),
  /** the unit to show: the source unit, else the sales unit */
  Schema.String,
  /** minimumQuantity */
  Schema.NullOr(Schema.Finite),
  /** packageQuantity */
  Schema.NullOr(Schema.Finite),
  /** orderQuantityMode */
  Schema.NullOr(OrderQuantityModeSchema),
  /** imageSrc; null without one and when it is the product's own image */
  Schema.NullOr(Schema.String),
  /** localized */
  Schema.NullOr(LocalizedVariantNamesSchema),
]);
/* oxlint-enable effect-native/no-nullable-schema-field */
export type StorefrontSuggestionVariant = typeof StorefrontSuggestionVariantSchema.Type;

/** One product of `mode: 'suggestions'`: what a header search matches, ranks and shows, and nothing else. */
export const StorefrontSuggestionSchema = Schema.Struct({
  hasPhoto: Schema.Boolean,
  /** The folded Czech name and SKU the search ranks by. */
  // oxlint-disable-next-line effect-native/no-unbranded-identifier-schema -- A folded search text, not an identifier.
  nameKey: Schema.String,
  /** The product's listing card without its content; `gallery` holds at most the first image. */
  product: Schema.Struct({
    availability: ProductRecordSchema.fields.availability,
    catalogProductId: ProductRecordSchema.fields.catalogProductId,
    catalogVariantId: ProductRecordSchema.fields.catalogVariantId,
    currentPriceMinor: ProductRecordSchema.fields.currentPriceMinor,
    discountsExcluded: ProductRecordSchema.fields.discountsExcluded,
    gallery: ProductRecordSchema.fields.gallery,
    grossPriceMinor: ProductRecordSchema.fields.grossPriceMinor,
    id: ProductRecordSchema.fields.id,
    localized: ProductRecordSchema.fields.localized,
    minimumQuantity: ProductRecordSchema.fields.minimumQuantity,
    name: ProductRecordSchema.fields.name,
    orderQuantityMode: ProductRecordSchema.fields.orderQuantityMode,
    originalPriceMinor: ProductRecordSchema.fields.originalPriceMinor,
    packageQuantity: ProductRecordSchema.fields.packageQuantity,
    priceTiers: ProductRecordSchema.fields.priceTiers,
    sku: ProductRecordSchema.fields.sku,
    slug: ProductRecordSchema.fields.slug,
    sourceOrderMultiple: ProductRecordSchema.fields.sourceOrderMultiple,
    sourceUnit: ProductRecordSchema.fields.sourceUnit,
    stockOnHand: ProductRecordSchema.fields.stockOnHand,
    stockTracked: ProductRecordSchema.fields.stockTracked,
    unit: ProductRecordSchema.fields.unit,
    variantSummary: ProductRecordSchema.fields.variantSummary,
    vatRate: ProductRecordSchema.fields.vatRate,
  }),
  // oxlint-disable-next-line effect-native/no-unbranded-identifier-schema -- A folded search text, not an identifier.
  skuKey: Schema.String,
  /** The product's own folded text the search compares. */
  text: Schema.String,
  variants: Schema.Array(StorefrontSuggestionVariantSchema),
});
export type StorefrontSuggestion = typeof StorefrontSuggestionSchema.Type;

/** What a storefront view answers: the storefront fields of the records read, never a staff field. */
export const StorefrontRecordsAnswerSchema = Schema.Struct({
  categories: CategoryNodeSchema.pipe(Schema.Array, Schema.optionalKey),
  checkout: Schema.optionalKey(StorefrontCheckoutOptionsSchema),
  hasCategoryTree: Schema.optionalKey(Schema.Boolean),
  homepageFeaturedProductIds: ProductIdReferenceSchema.pipe(Schema.Array, Schema.optionalKey),
  /** Only an explicit public decision permits anonymous access. An absent decision must never authorize a feed request. */
  feedAccess: Schema.optionalKey(FeedAccessSchema),
  market: Schema.optionalKey(StorefrontMarketSchema),
  orders: Schema.Array(StorefrontOrderSchema),
  orderStatus: StorefrontOrderStatusSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  page: Schema.optionalKey(Schema.Int),
  pageSize: Schema.optionalKey(Schema.Int),
  paymentOrder: StorefrontPaymentOrderSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  products: Schema.Array(ProductRecordSchema),
  productsNextOffset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** `storefrontFeeds` view: every feed of the market, in the order of `FEED_NAMES`. */
  storefrontFeeds: Schema.optionalKey(EffectiveFeedsSchema),
  storefrontOrigin: Schema.optionalKey(Schema.String),
  /** `mode: 'suggestions'`: one page of them; `total` counts them all. */
  suggestions: StorefrontSuggestionSchema.pipe(Schema.Array, Schema.optionalKey),
  total: Schema.optionalKey(Schema.Int),
  totalOrders: Schema.optionalKey(Schema.Int),
  warehouseDisplay: Schema.optionalKey(WarehouseDisplayReadSchema),
});
export const CartRecordsAnswerSchema = Schema.Struct({ customerCarts: CartSnapshotSchema });
export type StorefrontRecordsAnswer = typeof StorefrontRecordsAnswerSchema.Type;
