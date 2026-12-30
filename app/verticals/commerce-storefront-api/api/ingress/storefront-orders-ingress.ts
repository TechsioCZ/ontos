import { v1Currencies } from '@app/commerce-storefront-api-contracts/storefront-merchandise';
import { V1OrderResultSchema } from '@app/commerce-storefront-api-contracts/storefront-orders';
import type { StorefrontPublicChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  AbandonStorefrontSubmissionCommandSchema,
  ApplyPlaceStorefrontOrderCommandSchema,
  StartStorefrontPaymentCommandSchema,
  ChangeStorefrontPaymentCommandSchema,
  StorefrontOrderResultSchema,
  StorefrontWithdrawalResultSchema,
} from '@app/merchandise-storefront-contracts/storefront-order';
import type {
  PlaceStorefrontOrderPayloadSchema,
  SaveCustomerCartsPayloadSchema,
  StorefrontWithdrawalRequest,
} from '@app/merchandise-storefront-contracts/storefront-order';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import {
  forwardCustomerChange,
  markIdempotentReplay,
  publicAction,
  storefrontChannelBoundaryLive,
} from './channel-gateway.ts';
import { ownerChangeCause, ownerJson } from './owner-json.ts';
import { shopperAccount } from './storefront-shopper.ts';

/*
 * Demo divergence (demo/sales-crm only), see the contract `storefront-orders.ts`: the edge places the order once with
 * Merchandise's storefront order Action, as itself relaying the Storefront client. An order naming a customer is placed
 * only for the account the presented portal session proves.
 */

export const storefrontOrdersChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.storefront-orders',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

type PlaceStorefrontOrderPayload = typeof PlaceStorefrontOrderPayloadSchema.Type;
const PLACE_STOREFRONT_ORDER_PATH = '/merchandise/actions/place-storefront-order';

/** Merchandise's Action answer: the records it wrote and the storefront order result, which alone is answered. */
const PlacedOrderAnswerSchema = Schema.Struct({
  entityIds: Schema.Array(Schema.String.pipe(Schema.brand('MerchandiseEntityId'))),
  storefrontOrder: StorefrontOrderResultSchema,
});

/** Merchandise parked the order for approval: nothing is placed until someone approves it. */
const ProposalAnswerSchema = Schema.TaggedStruct('ActionProposalAccepted', {});

/** Merchandise's withdrawal answer: the records it named and the receipt it returns. */
const WithdrawalAnswerSchema = Schema.Struct({
  entityIds: Schema.Array(Schema.String.pipe(Schema.brand('MerchandiseEntityId'))),
  storefrontWithdrawal: StorefrontWithdrawalResultSchema,
});

/**
 * A placed order is one of the records the Action wrote; an opened payment names its order and wrote nothing; any other
 * outcome wrote nothing and names no order.
 */
const provesOutcome = ({ entityIds, storefrontOrder }: typeof PlacedOrderAnswerSchema.Type) => {
  const written: readonly string[] = entityIds;
  if (storefrontOrder.outcome === 'PAYMENT_STARTED') {
    return storefrontOrder.orderId !== undefined && written.length === 0;
  }
  return storefrontOrder.outcome === 'PLACED' ||
    storefrontOrder.outcome === 'REPLAYED' ||
    storefrontOrder.outcome === 'PAYMENT_RECORDED'
    ? storefrontOrder.orderId !== undefined && written.includes(storefrontOrder.orderId)
    : written.length === 0 && storefrontOrder.orderId === undefined;
};

/**
 * A guest order names no customer; one that does names exactly the proven account and, if any, its Party. Settling a
 * submission or opening a payment names the account its order may belong to: the same proof, so no client learns
 * another customer's order.
 */
const admitCustomer = (
  { command }: PlaceStorefrontOrderPayload,
  request: HttpServerRequest.HttpServerRequest,
  channel: StorefrontPublicChangeChannelContext,
) => {
  const named =
    Schema.is(ApplyPlaceStorefrontOrderCommandSchema)(command) ||
    Schema.is(AbandonStorefrontSubmissionCommandSchema)(command) ||
    Schema.is(ChangeStorefrontPaymentCommandSchema)(command) ||
    Schema.is(StartStorefrontPaymentCommandSchema)(command)
      ? command
      : undefined;
  if (named === undefined) {
    return Effect.void;
  }
  const namedAccount: string | undefined = named.customerAccountId;
  const namedParty: string | undefined = Schema.is(ApplyPlaceStorefrontOrderCommandSchema)(named)
    ? named.partyId
    : undefined;
  if (namedAccount === undefined && namedParty === undefined) {
    return Effect.void;
  }
  return shopperAccount(channel, request).pipe(
    Effect.flatMap((account) => {
      const provenAccount: string = account.id;
      const provenParty: string = account.partyId;
      return namedAccount === provenAccount && (namedParty === undefined || namedParty === provenParty)
        ? Effect.void
        : channel.refuse({ code: 'CUSTOMER_SESSION_INVALID' });
    }),
  );
};

const placeOrder = Effect.fn('StorefrontOrdersIngress.place')(function* placeOrder(
  {
    payload,
    request,
  }: { readonly payload: PlaceStorefrontOrderPayload; readonly request: HttpServerRequest.HttpServerRequest },
  channel: StorefrontPublicChangeChannelContext,
  acceptedCurrencies?: readonly string[],
) {
  yield* admitCustomer(payload, request, channel);
  const answer = yield* forwardCustomerChange(
    channel,
    ownerJson(channel, {
      answer: Schema.Union([PlacedOrderAnswerSchema, ProposalAnswerSchema]),
      body:
        acceptedCurrencies !== undefined &&
        Schema.is(ApplyPlaceStorefrontOrderCommandSchema)(payload.command) &&
        payload.command.marketId !== undefined
          ? { ...payload, acceptedCurrencies }
          : payload,
      idempotencyKey: channel.change.idempotencyKey,
      method: 'POST',
      owner: 'merchandise',
      path: PLACE_STOREFRONT_ORDER_PATH,
    }),
    ownerChangeCause,
  );
  if (Schema.is(ProposalAnswerSchema)(answer)) {
    return yield* channel.refuse({ code: 'ACTION_APPROVAL_REQUIRED' });
  }
  if (!provesOutcome(answer)) {
    return yield* channel.refuse({ code: 'ACTION_COMMIT_UNCONFIRMED' });
  }
  if (answer.storefrontOrder.outcome === 'REPLAYED') {
    yield* markIdempotentReplay;
  }
  return answer.storefrontOrder;
});

const saveCarts = Effect.fn('StorefrontOrdersIngress.saveCarts')(function* saveCarts(
  {
    payload,
    request,
  }: {
    readonly payload: typeof SaveCustomerCartsPayloadSchema.Type;
    readonly request: HttpServerRequest.HttpServerRequest;
  },
  channel: StorefrontPublicChangeChannelContext,
) {
  const account = yield* shopperAccount(channel, request);
  const subject: string = account.id;
  if (subject !== payload.command.customerAccountId) {
    return yield* channel.refuse({ code: 'CUSTOMER_SESSION_INVALID' });
  }
  const answer = yield* forwardCustomerChange(
    channel,
    ownerJson(channel, {
      answer: Schema.Union([Schema.Struct({ revision: Schema.Int }), ProposalAnswerSchema]),
      body: payload,
      idempotencyKey: channel.change.idempotencyKey,
      method: 'POST',
      owner: 'merchandise',
      path: PLACE_STOREFRONT_ORDER_PATH,
    }),
    ownerChangeCause,
  );
  if (Schema.is(ProposalAnswerSchema)(answer)) {
    return yield* channel.refuse({ code: 'ACTION_APPROVAL_REQUIRED' });
  }
  if (answer.revision !== payload.expectedRevision + 1) {
    return yield* channel.refuse({ code: 'ACTION_COMMIT_UNCONFIRMED' });
  }
  return answer;
});

const withdraw = Effect.fn('StorefrontOrdersIngress.withdraw')(function* withdrawStatement(
  { payload }: { readonly payload: StorefrontWithdrawalRequest },
  channel: StorefrontPublicChangeChannelContext,
) {
  const answer = yield* forwardCustomerChange(
    channel,
    ownerJson(channel, {
      answer: WithdrawalAnswerSchema,
      body: {
        command: { _tag: 'SubmitStorefrontWithdrawal', ...payload },
        expectedRevision: 0,
      },
      idempotencyKey: channel.change.idempotencyKey,
      method: 'POST',
      owner: 'merchandise',
      path: PLACE_STOREFRONT_ORDER_PATH,
    }),
    ownerChangeCause,
  );
  return answer.storefrontWithdrawal;
});

export const storefrontOrdersChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'storefront-orders',
  (handlers) =>
    handlers
      .handle(
        'place-currency',
        publicAction({ channels: ['B2C', 'B2B'], routeKey: 'storefront-orders.place-currency' }, placeOrder),
      )
      .handle(
        'save-carts',
        publicAction({ channels: ['B2C', 'B2B'], routeKey: 'storefront-orders.save-carts' }, saveCarts),
      )
      .handle(
        'place',
        publicAction(
          { channels: ['B2C', 'B2B'], routeKey: 'storefront-orders.place' },
          (input: Parameters<typeof placeOrder>[0], channel) =>
            placeOrder(input, channel, v1Currencies).pipe(
              Effect.flatMap((result) =>
                Schema.is(V1OrderResultSchema)(result)
                  ? Effect.succeed(result)
                  : channel.refuse({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: false, status: 503 }),
              ),
            ),
        ),
      )
      .handle('withdraw', publicAction({ channels: ['B2C', 'B2B'], routeKey: 'storefront-orders.withdraw' }, withdraw)),
).pipe(
  Layer.provide(storefrontChannelBoundaryLive(storefrontOrdersChannelEntrypoint)),
  Layer.provide(FetchHttpClient.layer),
);
