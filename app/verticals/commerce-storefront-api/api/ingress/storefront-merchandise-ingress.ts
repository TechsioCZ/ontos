import { CartLookupSchema } from '@app/merchandise-storefront-contracts/storefront-order';
import { V1RecordsSchema } from '@app/commerce-storefront-api-contracts/storefront-merchandise';
import type {
  StorefrontCustomerOrdersQuery,
  StorefrontHomepageSectionsQuery,
} from '@app/commerce-storefront-api-contracts/storefront-merchandise';
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { RESOLVED_HOMEPAGE_SECTIONS_READ } from '@app/merchandise-storefront-contracts/homepage-sections/management';
import {
  ResolvedHomepageSectionsRequestSchema,
  ResolvedHomepageSectionsResponseSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import {
  StorefrontOrderDocumentSchema,
  StorefrontProductMediaSchema,
} from '@app/merchandise-storefront-contracts/storefront-media';
import type {
  StorefrontOrderDocumentRequest,
  StorefrontProductMediaRequest,
} from '@app/merchandise-storefront-contracts/storefront-media';
import {
  CartRecordsAnswerSchema,
  StorefrontCustomerOrdersLookupSchema,
  StorefrontRecordsAnswerSchema,
} from '@app/merchandise-storefront-contracts/storefront-records';
import type {
  StorefrontPublicRecordsRequest,
  StorefrontRecordsRequest,
} from '@app/merchandise-storefront-contracts/storefront-records';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callStorefrontOwner, publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { ownerJson, ownerReadCause } from './owner-json.ts';
import { shopperAccount } from './storefront-shopper.ts';

/*
 * Demo divergence (demo/sales-crm only), see the contract `storefront-merchandise.ts`: each route asks Merchandise one
 * read the route states, as this edge relaying the Storefront client, and answers only the storefront fields.
 */

export const storefrontMerchandiseChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.storefront-merchandise',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const MERCHANDISE = 'merchandise';
const unavailable = { code: 'PRODUCT_DATA_UNAVAILABLE' } as const;

/** Merchandise's refusal of a read as the public problem: a hidden record stays hidden, anything else is unavailable. */
const readCause = (hidden: StorefrontProblemCause) => ownerReadCause(hidden, unavailable);

const decodeLookup = Schema.decodeUnknownEffect(StorefrontCustomerOrdersLookupSchema);

export const readStorefrontRecords = (channel: StorefrontChannelRequestContext, request: StorefrontRecordsRequest) =>
  callStorefrontOwner(
    channel,
    ownerJson(channel, {
      answer: StorefrontRecordsAnswerSchema,
      body: request,
      method: 'POST',
      owner: MERCHANDISE,
      path: '/reads/records',
    }),
    readCause({ code: 'STOREFRONT_NOT_PERMITTED' }),
  );

const isV1Records = Schema.is(V1RecordsSchema);

const records = (
  { payload }: { readonly payload: StorefrontPublicRecordsRequest },
  channel: StorefrontChannelRequestContext,
) =>
  readStorefrontRecords(channel, payload).pipe(
    Effect.flatMap((answer) => (isV1Records(answer) ? Effect.succeed(answer) : channel.refuse(unavailable))),
  );

const media = (
  { payload }: { readonly payload: StorefrontProductMediaRequest },
  channel: StorefrontChannelRequestContext,
) =>
  callStorefrontOwner(
    channel,
    ownerJson(channel, {
      answer: StorefrontProductMediaSchema,
      body: payload,
      method: 'POST',
      owner: MERCHANDISE,
      path: '/reads/media',
    }),
    readCause({ code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' }),
  );

/** One ERP document's PDF of an order, which Merchandise answers only for the order's own secret submission id. */
const orderDocument = (
  { payload }: { readonly payload: StorefrontOrderDocumentRequest },
  channel: StorefrontChannelRequestContext,
) =>
  callStorefrontOwner(
    channel,
    ownerJson(channel, {
      answer: StorefrontOrderDocumentSchema,
      body: { orderDocument: payload },
      method: 'POST',
      owner: MERCHANDISE,
      path: '/reads/media',
    }),
    readCause({ code: 'CONTENT_NOT_FOUND' }),
  );

/** The signed-in shopper's own orders: the account is the one the portal realm proves, never one the storefront names. */
const customerOrders = Effect.fn('StorefrontMerchandiseIngress.customerOrders')(function* customerOrders(
  {
    query,
    request,
  }: { readonly query: StorefrontCustomerOrdersQuery; readonly request: HttpServerRequest.HttpServerRequest },
  channel: StorefrontChannelRequestContext,
) {
  const { account, delegateNext } = yield* shopperAccount(channel, request, MERCHANDISE);
  const lookup = yield* decodeLookup({ ...query, customerAccountId: account.id }).pipe(
    Effect.catchTag('SchemaError', () => channel.refuse(unavailable)),
  );
  const answer = yield* readStorefrontRecords(
    { ...channel, delegate: delegateNext },
    { view: { storefront: true, storefrontCustomerOrders: lookup } },
  );
  // Only orders of the proven account are answered.
  if (answer.orders.some((order) => order.customerAccountId !== account.id)) {
    return yield* channel.refuse(unavailable);
  }
  return answer;
}, Effect.scoped);

const customerCarts = Effect.fn('StorefrontMerchandiseIngress.customerCarts')(function* customerCarts(
  {
    query,
    request,
  }: {
    readonly query: Pick<typeof CartLookupSchema.Type, 'marketId'>;
    readonly request: HttpServerRequest.HttpServerRequest;
  },
  channel: StorefrontChannelRequestContext,
) {
  const { account, delegateNext } = yield* shopperAccount(channel, request, MERCHANDISE);
  const lookup = yield* Schema.decodeUnknownEffect(CartLookupSchema)({
    customerAccountId: account.id,
    marketId: query.marketId,
  }).pipe(Effect.catchTag('SchemaError', () => channel.refuse(unavailable)));
  const { customerCarts: carts } = yield* callStorefrontOwner(
    channel,
    ownerJson(
      { ...channel, delegate: delegateNext },
      {
        answer: CartRecordsAnswerSchema,
        body: { view: { storefront: true, storefrontCustomerCarts: lookup } },
        method: 'POST',
        owner: MERCHANDISE,
        path: '/reads/records',
      },
    ),
    readCause({ code: 'STOREFRONT_NOT_PERMITTED' }),
  );
  if (carts.customerAccountId !== lookup.customerAccountId || carts.marketId !== lookup.marketId) {
    return yield* channel.refuse(unavailable);
  }
  return carts;
}, Effect.scoped);

const decodeSectionsRequest = Schema.decodeUnknownEffect(ResolvedHomepageSectionsRequestSchema);

/**
 * The homepage sections of this storefront application for a guest, or for the account the presented portal session
 * proves: a presented session is never downgraded to a guest. Nothing is held between requests.
 */
const homepageSections = Effect.fn('StorefrontMerchandiseIngress.homepageSections')(function* homepageSections(
  {
    query,
    request,
  }: { readonly query: StorefrontHomepageSectionsQuery; readonly request: HttpServerRequest.HttpServerRequest },
  channel: StorefrontChannelRequestContext,
) {
  const shopper =
    request.headers['ontos-customer-session'] === undefined
      ? undefined
      : yield* shopperAccount(channel, request, MERCHANDISE);
  const body = yield* decodeSectionsRequest({
    customer: shopper === undefined ? { kind: 'guest' } : { customerAccountId: shopper.account.id, kind: 'account' },
    domain: channel.storefrontAppId,
    marketId: query.marketId,
  }).pipe(Effect.catchTag('SchemaError', () => channel.refuse(unavailable)));
  return yield* callStorefrontOwner(
    channel,
    ownerJson(shopper === undefined ? channel : { ...channel, delegate: shopper.delegateNext }, {
      answer: ResolvedHomepageSectionsResponseSchema,
      body,
      method: 'POST',
      owner: MERCHANDISE,
      path: RESOLVED_HOMEPAGE_SECTIONS_READ.path,
    }),
    readCause({ code: 'STOREFRONT_NOT_PERMITTED' }),
  );
}, Effect.scoped);

export const storefrontMerchandiseChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'storefront-merchandise',
  (handlers) =>
    handlers
      .handle(
        'customer-orders-currency',
        publicRead(
          { channels: ['B2C', 'B2B'], routeKey: 'storefront-merchandise.customer-orders-currency' },
          customerOrders,
        ),
      )
      .handle(
        'records-currency',
        publicRead(
          { channels: ['B2C', 'B2B'], routeKey: 'storefront-merchandise.records-currency' },
          ({ payload }: Parameters<typeof records>[0], channel) => readStorefrontRecords(channel, payload),
        ),
      )
      .handle(
        'customer-carts',
        publicRead({ channels: ['B2C', 'B2B'], routeKey: 'storefront-merchandise.customer-carts' }, customerCarts),
      )
      .handle(
        'homepage-sections',
        publicRead(
          { channels: ['B2C', 'B2B'], routeKey: 'storefront-merchandise.homepage-sections' },
          homepageSections,
        ),
      )
      .handle('records', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'storefront-merchandise.records' }, records))
      .handle('media', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'storefront-merchandise.media' }, media))
      .handle(
        'order-document',
        publicRead({ channels: ['B2C', 'B2B'], routeKey: 'storefront-merchandise.order-document' }, orderDocument),
      )
      .handle(
        'customer-orders',
        publicRead(
          { channels: ['B2C', 'B2B'], routeKey: 'storefront-merchandise.customer-orders' },
          (input: Parameters<typeof customerOrders>[0], channel) =>
            customerOrders(input, channel).pipe(
              Effect.flatMap((answer) => (isV1Records(answer) ? Effect.succeed(answer) : channel.refuse(unavailable))),
            ),
        ),
      ),
).pipe(
  Layer.provide(storefrontChannelBoundaryLive(storefrontMerchandiseChannelEntrypoint)),
  Layer.provide(FetchHttpClient.layer),
);
