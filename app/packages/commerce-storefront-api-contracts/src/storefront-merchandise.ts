/**
 * Demo divergence (demo/sales-crm only): the Merchandise reads of the demo storefronts (AKROS, N1). Merchandise exists
 * only on demo, so main's Storefront API cannot name it. A storefront asks for one of the storefront views of
 * Merchandise's records read (a catalog page, the checkout options, a guest order's status or receipt), a product image,
 * the PDF of an order's ERP document for the order's own shopper, or a signed-in customer's own orders; the edge answers only the storefront fields `@app/merchandise-storefront-contracts`
 * states. A customer's orders are read for the account the presented portal session proves, never for an account the
 * storefront names.
 */
import { CartSnapshotSchema } from '@app/merchandise-storefront-contracts/storefront-order';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  HomepageSectionContextSchema,
  ResolvedHomepageSectionsResponseSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import { OrderMarketSchema, StorefrontMarketSchema } from '@app/merchandise-storefront-contracts/market-offers';
import {
  OrderIdSchema,
  SearchMatchSchema,
  SearchVariantOfferSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  StorefrontOrderDocumentRequestSchema,
  StorefrontOrderDocumentSchema,
  StorefrontProductMediaRequestSchema,
  StorefrontProductMediaSchema,
} from '@app/merchandise-storefront-contracts/storefront-media';
import {
  StorefrontPaymentOrderSchema,
  StorefrontPublicRecordsRequestSchema,
  StorefrontRecordsAnswerSchema,
} from '@app/merchandise-storefront-contracts/storefront-records';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { CUSTOMER_CONTEXT, edgeTest, publicRead, STOREFRONT_PURCHASING_CONTEXT } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';

/** Merchandise's governed records read, which answers each storefront view. */
export const MERCHANDISE_RECORDS = 'demo.merchandise.api.records';
/** Merchandise's governed delivery of one product image. */
export const MERCHANDISE_MEDIA = 'demo.merchandise.api.media';
/** The portal realm's account of a signed-in customer, which proves whose orders are read. */
export const PORTAL_CUSTOMER_ACCOUNT = `${CUSTOMER_CONTEXT}.api.portal-auth-customer-account`;

const TEST_FILE = 'storefront-merchandise';
const audience = { actors: ['guest'], channels: ['B2C', 'B2B'] } as const;

const readCodes = [
  'AUTHORIZATION_UNAVAILABLE',
  'INTERNAL_ERROR',
  'ORIGIN_NOT_ALLOWED',
  'OWNER_SERVICE_TIMEOUT',
  'PRODUCT_DATA_UNAVAILABLE',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

const customerOrdersCodes = [
  ...readCodes,
  'CUSTOMER_SESSION_INVALID',
  'CUSTOMER_SESSION_REQUIRED',
] as const satisfies readonly StorefrontProblemCode[];

// The v1 response enum is frozen independently of the currencies Merchandise can price.
export const v1Currencies = ['CZK', 'EUR', 'PLN'] as const;
const currency = Schema.Literals(v1Currencies);
export const V1MarketSchema = Schema.Struct({ ...StorefrontMarketSchema.fields, currency });
const variant = Schema.Struct({ ...SearchVariantOfferSchema.fields, currency });
const [single, multiple, product] = SearchMatchSchema.members;
const searchMatch = Schema.Union([
  Schema.Struct({ ...single.fields, variant }),
  multiple,
  Schema.Struct({ ...product.fields, onlyVariant: Schema.optionalKey(variant) }),
]);
const { fields } = StorefrontRecordsAnswerSchema;
export const V1RecordsSchema = Schema.Struct({
  ...fields,
  market: Schema.optionalKey(V1MarketSchema),
  orders: Schema.Array(
    Schema.Struct({
      ...fields.orders.value.fields,
      market: Schema.optionalKey(Schema.Struct({ ...OrderMarketSchema.fields, currency })),
    }),
  ),
  paymentOrder: Schema.Struct({ ...StorefrontPaymentOrderSchema.fields, currency }).pipe(
    Schema.OptionFromNullOr,
    Schema.optionalKey,
  ),
  products: Schema.Array(
    Schema.Struct({ ...fields.products.value.fields, searchMatch: Schema.optionalKey(searchMatch) }),
  ),
});

const offset = Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))));

/** A page of the signed-in customer's own orders (newest first), or one of them. */
export const StorefrontCustomerOrdersQuerySchema = Schema.Struct({
  offset: Schema.optionalKey(offset),
  orderId: Schema.optionalKey(OrderIdSchema),
});
export type StorefrontCustomerOrdersQuery = typeof StorefrontCustomerOrdersQuerySchema.Type;

/** The market the homepage is shown in. The domain and the customer are never named by the storefront. */
export const StorefrontHomepageSectionsQuerySchema = Schema.Struct({
  marketId: HomepageSectionContextSchema.fields.marketId,
});
export type StorefrontHomepageSectionsQuery = typeof StorefrontHomepageSectionsQuerySchema.Type;

const recordsFacts = publicRead({
  audience,
  errorCodes: readCodes,
  negative: [edgeTest(TEST_FILE, 'ID-03', 'RD-08')],
  ownerOperations: [MERCHANDISE_RECORDS],
  positive: [edgeTest(TEST_FILE, 'RD-01')],
  purpose:
    'A storefront view of Merchandise’s records (`storefront: true`): a catalog page, the checkout options, a guest order’s status (its id and secret submission id) or receipt (its secret submission id). Any staff field of the view is refused, and the answer holds only the storefront fields: products, orders of the asked order, categories, the market every price is in, checkout options and the records revision.',
});

const customerOrdersFacts = publicRead({
  audience,
  errorCodes: customerOrdersCodes,
  negative: [edgeTest(TEST_FILE, 'ID-03', 'ID-04', 'RD-08')],
  ownerOperations: [PORTAL_CUSTOMER_ACCOUNT, MERCHANDISE_RECORDS],
  positive: [edgeTest(TEST_FILE, 'RD-06')],
  purpose:
    'The signed-in customer’s own orders, newest first by `offset`, or one of them by `orderId`. The storefront presents the shopper’s portal session in `Ontos-Customer-Session`; the edge asks the Commerce Portal realm which account it proves and reads Merchandise’s orders of that account only (`401` `CUSTOMER_SESSION_REQUIRED` without a session, `CUSTOMER_SESSION_INVALID` for one the realm does not admit).',
});

const storefrontMerchandiseEndpoints = [
  HttpApiEndpoint.post('records', '/storefront/v1/merchandise/records', {
    error: storefrontProblemSchemas,
    payload: StorefrontPublicRecordsRequestSchema,
    success: V1RecordsSchema,
  }),
  HttpApiEndpoint.post('records-currency', '/storefront/v1/currency-aware/merchandise/records', {
    error: storefrontProblemSchemas,
    payload: StorefrontPublicRecordsRequestSchema,
    success: StorefrontRecordsAnswerSchema,
  }),
  HttpApiEndpoint.post('media', '/storefront/v1/merchandise/media', {
    error: storefrontProblemSchemas,
    payload: StorefrontProductMediaRequestSchema,
    success: StorefrontProductMediaSchema,
  }),
  HttpApiEndpoint.post('order-document', '/storefront/v1/merchandise/order-document', {
    error: storefrontProblemSchemas,
    payload: StorefrontOrderDocumentRequestSchema,
    success: StorefrontOrderDocumentSchema,
  }),
  HttpApiEndpoint.get('customer-carts', '/storefront/v1/merchandise/customer-carts', {
    error: storefrontProblemSchemas,
    query: Schema.Struct({ marketId: CartSnapshotSchema.fields.marketId }),
    success: CartSnapshotSchema,
  }),
  HttpApiEndpoint.get('homepage-sections', '/storefront/v1/merchandise/homepage-sections', {
    error: storefrontProblemSchemas,
    query: StorefrontHomepageSectionsQuerySchema,
    success: ResolvedHomepageSectionsResponseSchema,
  }),
  HttpApiEndpoint.get('customer-orders', '/storefront/v1/merchandise/customer-orders', {
    error: storefrontProblemSchemas,
    query: StorefrontCustomerOrdersQuerySchema,
    success: V1RecordsSchema,
  }),
  HttpApiEndpoint.get('customer-orders-currency', '/storefront/v1/currency-aware/merchandise/customer-orders', {
    error: storefrontProblemSchemas,
    query: StorefrontCustomerOrdersQuerySchema,
    success: StorefrontRecordsAnswerSchema,
  }),
] as const;

export const StorefrontMerchandiseChannelApi = HttpApi.make('StorefrontMerchandiseChannelApi').add(
  HttpApiGroup.make('storefront-merchandise')
    .add(...storefrontMerchandiseEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(storefrontMerchandiseEndpoints, {
        'customer-carts': publicRead({
          audience,
          errorCodes: customerOrdersCodes,
          negative: [edgeTest(TEST_FILE, 'ID-03', 'ID-04')],
          ownerOperations: [PORTAL_CUSTOMER_ACCOUNT, MERCHANDISE_RECORDS],
          positive: [edgeTest(TEST_FILE, 'RD-10')],
          purpose:
            'Reads only the portal session’s own named carts and active cart for this market. A new account has revision zero and no collection.',
        }),
        'customer-orders': customerOrdersFacts,
        'customer-orders-currency': customerOrdersFacts,
        'homepage-sections': publicRead({
          audience,
          errorCodes: [...readCodes, 'CUSTOMER_SESSION_INVALID'],
          negative: [edgeTest(TEST_FILE, 'ID-03', 'ID-04', 'RD-08')],
          ownerOperations: [
            PORTAL_CUSTOMER_ACCOUNT,
            STOREFRONT_PURCHASING_CONTEXT,
            'demo.merchandise.api.resolved-homepage-sections',
          ],
          positive: [edgeTest(TEST_FILE, 'RD-11')],
          purpose:
            'The homepage sections of stock-variant cards this storefront application shows now in the market, in order, each with at least one card. Without `Ontos-Customer-Session` they are a guest’s; with one they are those of the account the Commerce Portal realm proves, a company’s buyer included, and a session it does not admit is refused (`401` `CUSTOMER_SESSION_INVALID`), never answered as a guest. The cards, their order and the stated price are the shop’s public ones for everybody; a signed-in customer’s own price is read from `/storefront/v1/portal-account/catalog-page-prices`. Resolved for each request: an answer is not shared between customers or reused.',
        }),
        media: publicRead({
          audience,
          errorCodes: [...readCodes, 'PRODUCT_NOT_FOUND_OR_VISIBLE'],
          negative: [edgeTest(TEST_FILE, 'ID-03', 'RD-08')],
          ownerOperations: [MERCHANDISE_MEDIA],
          positive: [edgeTest(TEST_FILE, 'RD-02')],
          purpose:
            'One rendition of one product image, exactly as the product lists it, as base64 with its SHA-256 and media type. Merchandise records every delivery as access evidence of the exact asset.',
        }),
        'order-document': publicRead({
          audience,
          errorCodes: [...readCodes, 'CONTENT_NOT_FOUND'],
          negative: [edgeTest(TEST_FILE, 'ID-03', 'RD-08')],
          ownerOperations: [MERCHANDISE_MEDIA],
          positive: [edgeTest(TEST_FILE, 'RD-09')],
          purpose:
            'The PDF of one ERP document (invoice, deposit invoice, credit note, delivery note) of a storefront order, as base64 with its SHA-256, file name and media type, for the order’s own shopper only: the storefront names the order, its secret `clientRequestId` and the document by `kind` and `number`. Another order, a wrong `clientRequestId` or a document without a delivered PDF is `CONTENT_NOT_FOUND`. Merchandise records every delivery as access evidence of the exact asset.',
        }),
        records: recordsFacts,
        'records-currency': recordsFacts,
      }),
    ),
);
