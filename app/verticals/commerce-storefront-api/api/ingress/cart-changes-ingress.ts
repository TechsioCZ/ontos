import { executeAddCartItemWithAuthorization } from '@app/commerce-cart-contracts/add-cart-item/client';
import { executeChangeCartItemWithAuthorization } from '@app/commerce-cart-contracts/change-cart-item/client';
import { executeChangeCartChoiceWithAuthorization } from '@app/commerce-cart-contracts/change-cart-choice/client';
import { executeConfirmCartPriceTermsWithAuthorization } from '@app/commerce-cart-contracts/confirm-cart-price-terms/client';
import { executeRemoveCartItemWithAuthorization } from '@app/commerce-cart-contracts/remove-cart-item/client';
import { executeTransferGuestCartWithAuthorization } from '@app/commerce-cart-contracts/transfer-guest-cart/client';
import { TransferGuestCartPayloadSchema } from '@app/commerce-cart-contracts/transfer-guest-cart';
import { cartTransferCandidateDigestOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import { cartTransferSideMaterialOf } from '@app/commerce-cart-contracts/domain/cart-transfer';
import type { CartTransferResult } from '@app/commerce-cart-contracts/domain/cart-transfer';
import { CartChoiceChangeSchema } from '@app/commerce-cart-contracts/domain/cart-choices';
import {
  AddCartItemPayloadSchema,
  ChangeCartChoicePayloadSchema,
  ChangeCartItemPayloadSchema,
  ConfirmCartPriceTermsPayloadSchema,
  RemoveCartItemPayloadSchema,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type {
  StorefrontCartAddRequest,
  StorefrontCartChoiceRequest,
  StorefrontCartLineChangeRequest,
  StorefrontCartPriceConfirmationRequest,
  StorefrontCartQuery,
  StorefrontCartTransferRequest,
  StorefrontCartTransferResponse,
} from '@app/commerce-storefront-api-contracts/carts';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpApiSchema } from 'effect/http-api';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import {
  CART,
  changeBody,
  refuseInvalidChange,
  ownerOptions,
  prepareChange,
  prepareOpened,
  quantityOf,
  refuseCandidate,
  refuseContext,
  selectionOf,
} from './cart-operations.ts';
import type { ChangeChannel, StatedCandidate } from './cart-operations.ts';
import {
  baseOf,
  callerDelegation,
  displayContextOf,
  issueContextForDigest,
  presentedGuestHolder,
  resolveHolder,
  scopeOf,
} from './cart-composition.ts';
import { answerRepeatOrder } from './cart-repeat-order.ts';
import { enterVoucherCode } from './cart-voucher-code.ts';
import { readCurrentCart, receiptForTransfer } from './cart-verification.ts';
import { answerChanged, forwardOwnerIdempotentChange, requireExpectedRevision } from './change-semantics.ts';
import { guestOrCustomerAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';

export const cartChangesChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.cart-changes',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

type QuantityClaim = ReturnType<typeof quantityOf>;
type SelectionClaim = ReturnType<typeof selectionOf>;

/** The members of a line change the caller stated: an absent member is never an empty one. */
const changedMembersOf = (quantity: QuantityClaim | undefined, selection: SelectionClaim | undefined) => {
  if (quantity !== undefined && selection !== undefined) {
    return { quantity, selection };
  }
  if (quantity !== undefined) {
    return { quantity };
  }
  return selection === undefined ? {} : { selection };
};

const answerAdd = Effect.fn('CartsIngress.add')(function* addToCart(
  { payload, query }: { readonly payload: StorefrontCartAddRequest; readonly query: StorefrontCartQuery },
  channel: ChangeChannel,
) {
  const { tenantId } = channel;
  const additions = payload.additions.map(({ intent, productId, quantity, variantId }) => {
    const addition = {
      quantity: quantityOf(tenantId, quantity),
      selection: selectionOf(tenantId, productId, variantId),
    };
    return intent === undefined ? addition : { ...addition, intent };
  });
  const prepared = yield* prepareChange(channel, {
    change: { additions, kind: 'ADD' },
    marketId: query.marketId,
    needsOpenCart: false,
    subject: query.subject,
  });
  const action = yield* Schema.decodeUnknownEffect(AddCartItemPayloadSchema)({
    additions,
    base: prepared.base,
    candidateReceipt: prepared.candidateReceipt,
    contextRef: prepared.contextRef,
    scope: prepared.scope,
  }).pipe(Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)));
  const delegation = yield* callerDelegation(channel, CART);
  const ack = yield* forwardOwnerIdempotentChange(
    channel,
    executeAddCartItemWithAuthorization(
      action,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation, channel.change.idempotencyKey),
    ),
  );
  return answerChanged(changeBody(ack, prepared.guest), ack.revision);
});

const answerChange = Effect.fn('CartsIngress.change')(function* changeLine(
  {
    params,
    payload,
    query,
  }: {
    readonly params: { readonly lineId: string };
    readonly payload: StorefrontCartLineChangeRequest;
    readonly query: StorefrontCartQuery;
  },
  channel: ChangeChannel,
) {
  yield* requireExpectedRevision(channel);
  const { tenantId } = channel;
  const quantity = payload.quantity === undefined ? undefined : quantityOf(tenantId, payload.quantity);
  const selection =
    payload.variant === undefined
      ? undefined
      : selectionOf(tenantId, payload.variant.productId, payload.variant.variantId);
  const members = changedMembersOf(quantity, selection);
  const change = { kind: 'CHANGE' as const, occurrenceId: params.lineId, ...members };
  const prepared = yield* prepareChange(channel, {
    change,
    marketId: query.marketId,
    needsOpenCart: true,
    recorded: (stated) => ({
      action: 'change-cart-item',
      payload: { ...stated, occurrenceId: params.lineId, ...members },
    }),
    subject: query.subject,
  });
  const action = yield* Schema.decodeUnknownEffect(ChangeCartItemPayloadSchema)({
    base: prepared.base,
    candidateReceipt: prepared.candidateReceipt,
    contextRef: prepared.contextRef,
    occurrenceId: params.lineId,
    ...members,
    scope: prepared.scope,
  }).pipe(Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)));
  const delegation = yield* callerDelegation(channel, CART);
  const ack = yield* forwardOwnerIdempotentChange(
    channel,
    executeChangeCartItemWithAuthorization(
      action,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation, channel.change.idempotencyKey),
    ),
    'other',
    prepared.record,
  );
  return answerChanged(changeBody(ack, prepared.guest), ack.revision);
});

const answerRemove = Effect.fn('CartsIngress.remove')(function* removeLine(
  { params, query }: { readonly params: { readonly lineId: string }; readonly query: StorefrontCartQuery },
  channel: ChangeChannel,
) {
  yield* requireExpectedRevision(channel);
  const prepared = yield* prepareChange(channel, {
    change: { kind: 'REMOVE', occurrenceId: params.lineId },
    marketId: query.marketId,
    needsDisplay: false,
    needsOpenCart: true,
    recorded: (stated) => ({ action: 'remove-cart-item', payload: { ...stated, occurrenceId: params.lineId } }),
    subject: query.subject,
  });
  const action = yield* Schema.decodeUnknownEffect(RemoveCartItemPayloadSchema)({
    base: prepared.base,
    candidateReceipt: prepared.candidateReceipt,
    contextRef: prepared.contextRef,
    occurrenceId: params.lineId,
    scope: prepared.scope,
  }).pipe(Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)));
  const delegation = yield* callerDelegation(channel, CART);
  const ack = yield* forwardOwnerIdempotentChange(
    channel,
    executeRemoveCartItemWithAuthorization(
      action,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation, channel.change.idempotencyKey),
    ),
    'other',
    prepared.record,
  );
  return yield* Effect.void.pipe(
    Effect.map((body) => HttpApiSchema.withHeaders({ body, headers: { etag: ack.revision } })),
  );
});

/** A public choice change as the Cart states it: the line is the occurrence, the payment term the Payment owner's reference. */
const choiceOf = (tenantId: string, request: StorefrontCartChoiceRequest) =>
  Match.value(request).pipe(
    Match.discriminator('kind')('SET_PRODUCT_VOUCHER', ({ kind, lineId, voucherId }) => ({
      kind,
      occurrenceId: lineId,
      voucherId,
    })),
    Match.discriminator('kind')('CLEAR_PRODUCT_VOUCHER', ({ kind, lineId }) => ({ kind, occurrenceId: lineId })),
    Match.discriminator('kind')('SET_PAYMENT_TERM', ({ kind, paymentTermId }) => ({
      kind,
      paymentTermRef: {
        moduleId: 'payment.term-catalog',
        resourceId: paymentTermId,
        resourceType: 'payment.term-catalog.payment-term',
        tenantId,
      },
    })),
    Match.orElse((unchanged) => unchanged),
  );

const answerSetChoice = Effect.fn('CartsIngress.setChoice')(function* setChoice(
  { payload, query }: { readonly payload: StorefrontCartChoiceRequest; readonly query: StorefrontCartQuery },
  channel: ChangeChannel,
) {
  yield* requireExpectedRevision(channel);
  // A typed code is first identified by Promotion for its target; what the Cart then holds is the identity, never the code.
  const entered = payload.kind === 'ENTER_VOUCHER_CODE' ? yield* enterVoucherCode(channel, query, payload) : undefined;
  const stated = entered === undefined ? payload : entered.choice;
  const choice = yield* Schema.decodeUnknownEffect(CartChoiceChangeSchema)(choiceOf(channel.tenantId, stated)).pipe(
    Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)),
  );
  const change = { choice, kind: 'CHOICE' } as const;
  const recorded = (candidate: StatedCandidate) => ({
    action: 'change-cart-choice' as const,
    payload: { ...candidate, choice },
  });
  const prepared =
    entered === undefined
      ? yield* prepareChange(channel, {
          change,
          marketId: query.marketId,
          needsOpenCart: true,
          recorded,
          subject: query.subject,
        })
      : yield* prepareOpened(channel, entered.opened, { change, recorded });
  const action = yield* Schema.decodeUnknownEffect(ChangeCartChoicePayloadSchema)({
    base: prepared.base,
    candidateReceipt: prepared.candidateReceipt,
    choice,
    contextRef: prepared.contextRef,
    scope: prepared.scope,
  }).pipe(Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)));
  const delegation = yield* callerDelegation(channel, CART);
  const ack = yield* forwardOwnerIdempotentChange(
    channel,
    executeChangeCartChoiceWithAuthorization(
      action,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation, channel.change.idempotencyKey),
    ),
    'other',
    prepared.record,
  );
  return answerChanged(changeBody(ack, prepared.guest), ack.revision);
});

/** What the transfer did, in the customer's Cart and its revision when one exists; never the Guest Cart. */
const transferBody = (result: CartTransferResult): StorefrontCartTransferResponse =>
  Match.value(result).pipe(
    Match.discriminator('outcome')('NOTHING_TO_TRANSFER', ({ outcome }) => ({ outcome })),
    Match.discriminator('outcome')('TRANSFERRED', ({ outcome, target }) => ({
      cartId: target.cartRef.resourceId,
      outcome,
      revision: target.revision,
    })),
    Match.discriminator('outcome')('KEPT_TARGET', ({ outcome, target }) => ({
      cartId: target.cartRef.resourceId,
      outcome,
      revision: target.revision,
    })),
    Match.discriminator('outcome')('CHOICE_REQUIRED', ({ outcome, target }) => ({
      cartId: target.cartRef.resourceId,
      outcome,
      revision: target.revision,
    })),
    Match.exhaustive,
  );

/**
 * Moves the Guest Cart the visitor presents into the signed-in customer's Cart, in one request with both authorities
 * (#1934). The customer's session proves the Retail side and the Guest session the other; the edge reads both Carts, asks
 * every owner about the content the customer's Cart would hold, and the Cart verifies both contexts and every reference
 * before its own Action, run as the customer, moves anything. Without a Guest session there is nothing to move.
 */
const answerTransfer = Effect.fn('CartsIngress.transfer')(function* transferGuestCart(
  { payload, query }: { readonly payload: StorefrontCartTransferRequest; readonly query: StorefrontCartQuery },
  channel: ChangeChannel,
) {
  const { customer, guestSessionRef } = channel;
  if (customer === undefined) {
    return yield* channel.refuse({ code: 'ACTION_AUTHENTICATION_REQUIRED' });
  }
  if (channel.channel !== 'B2C') {
    return yield* channel.refuse({ code: 'STOREFRONT_CHANNEL_FORBIDDEN' });
  }
  if (guestSessionRef === undefined) {
    return answerChanged<StorefrontCartTransferResponse>({ outcome: 'NOTHING_TO_TRANSFER' });
  }
  const intent = { change: { choice: payload.choice, kind: 'TRANSFER' }, marketId: query.marketId };
  const resolved = yield* resolveHolder(channel, query, 'WRITE', intent);
  if (resolved.kind !== 'HOLDER') {
    return yield* channel.refuse({ code: 'INTERNAL_ERROR' });
  }
  // The Guest side is the visitor's own workload and session, never the customer's credential.
  const { customer: _customer, ...visitor } = channel;
  const sourceScope = scopeOf(channel, query.marketId, presentedGuestHolder(guestSessionRef));
  const targetScope = scopeOf(channel, query.marketId, resolved.holder);
  const [guestRead, targetRead] = [
    yield* readCurrentCart(visitor, sourceScope),
    yield* readCurrentCart(
      channel,
      targetScope,
      'marketContextRef' in resolved ? resolved.marketContextRef : undefined,
    ),
  ];
  if (targetRead.kind === 'REFUSED') {
    return yield* refuseContext(channel, targetRead, 'change');
  }
  // A Guest session that is no longer Current, or a Guest Cart that holds nothing, has nothing to move.
  if (guestRead.kind === 'REFUSED' || guestRead.view.state !== 'OPEN_CART' || guestRead.view.occurrences.length === 0) {
    return answerChanged<StorefrontCartTransferResponse>({ outcome: 'NOTHING_TO_TRANSFER' });
  }
  const sourceBase = baseOf(guestRead.view);
  const targetBase = baseOf(targetRead.view);
  const sides = {
    choice: payload.choice,
    source: { base: sourceBase, scope: sourceScope },
    target: { base: targetBase, scope: targetScope },
  };
  const [sourceDigest, targetDigest] = yield* Effect.all(
    [
      cartTransferCandidateDigestOf(cartTransferSideMaterialOf(sides, 'SOURCE')),
      cartTransferCandidateDigestOf(cartTransferSideMaterialOf(sides, 'TARGET')),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.catchTags({
      PlatformError: () => channel.refuse({ code: 'AUTHORIZATION_UNAVAILABLE' }),
      SchemaError: () => channel.refuse({ code: 'INTERNAL_ERROR' }),
    }),
  );
  const sourceContext = yield* issueContextForDigest(visitor, {
    candidateDigest: sourceDigest,
    operation: 'PREPARE',
    scope: sourceScope,
  });
  if (sourceContext.kind === 'REFUSED') {
    return yield* refuseContext(channel, sourceContext, 'change');
  }
  const targetContext = yield* issueContextForDigest(channel, {
    candidateDigest: targetDigest,
    marketContextRef: 'marketContextRef' in resolved ? resolved.marketContextRef : undefined,
    operation: 'PREPARE',
    scope: targetScope,
  });
  if (targetContext.kind === 'REFUSED') {
    return yield* refuseContext(channel, targetContext, 'change');
  }
  const display = yield* displayContextOf(
    channel,
    { display: 'display' in resolved ? resolved.display : undefined },
    query.marketId,
  );
  const receipt = yield* receiptForTransfer(channel, {
    choice: payload.choice,
    display,
    source: {
      base: sourceBase,
      contextRef: sourceContext.contextRef,
      held: guestRead.view.occurrences,
      scope: sourceScope,
    },
    target: {
      base: targetBase,
      contextRef: targetContext.contextRef,
      held: targetRead.view.state === 'OPEN_CART' ? targetRead.view.occurrences : [],
      scope: targetScope,
    },
    targetDigest,
  });
  if (receipt.kind !== 'RECEIPT') {
    return yield* refuseCandidate(channel, receipt, false);
  }
  const sent = {
    source: { base: sourceBase, contextRef: sourceContext.contextRef, scope: sourceScope },
    target: {
      base: targetBase,
      candidateReceipt: receipt.candidateReceipt,
      contextRef: targetContext.contextRef,
      scope: targetScope,
    },
  };
  const action = yield* Schema.decodeUnknownEffect(TransferGuestCartPayloadSchema)(
    payload.choice === undefined ? sent : { ...sent, choice: payload.choice },
  ).pipe(Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)));
  const delegation = yield* customer.delegate(CART);
  const result = yield* forwardOwnerIdempotentChange(
    channel,
    executeTransferGuestCartWithAuthorization(
      action,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation, channel.change.idempotencyKey),
    ),
  );
  const body = transferBody(result);
  return answerChanged(body, body.revision);
});

const answerConfirmPrice = Effect.fn('CartsIngress.confirmPrice')(function* confirmPrice(
  { payload, query }: { readonly payload: StorefrontCartPriceConfirmationRequest; readonly query: StorefrontCartQuery },
  channel: ChangeChannel,
) {
  yield* requireExpectedRevision(channel);
  const prepared = yield* prepareChange(channel, {
    change: { kind: 'CONFIRM_PRICE', termsRef: payload.termsRef },
    marketId: query.marketId,
    needsOpenCart: true,
    recorded: (stated) => ({ action: 'confirm-cart-price-terms', payload: { ...stated, termsRef: payload.termsRef } }),
    subject: query.subject,
  });
  const action = yield* Schema.decodeUnknownEffect(ConfirmCartPriceTermsPayloadSchema)({
    base: prepared.base,
    candidateReceipt: prepared.candidateReceipt,
    contextRef: prepared.contextRef,
    scope: prepared.scope,
    termsRef: payload.termsRef,
  }).pipe(Effect.catchTag('SchemaError', () => refuseInvalidChange(channel)));
  const delegation = yield* callerDelegation(channel, CART);
  const ack = yield* forwardOwnerIdempotentChange(
    channel,
    executeConfirmCartPriceTermsWithAuthorization(
      action,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation, channel.change.idempotencyKey),
    ),
    'other',
    prepared.record,
  );
  return answerChanged(changeBody(ack, prepared.guest), ack.revision);
});

export const cartChangesChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'cart-changes',
  (handlers) =>
    handlers
      .handle('add', guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'cart-changes.add' }, answerAdd))
      .handle(
        'change',
        guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'cart-changes.change' }, answerChange),
      )
      .handle(
        'remove',
        guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'cart-changes.remove' }, answerRemove),
      )
      .handle(
        'set-choice',
        guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'cart-changes.set-choice' }, answerSetChoice),
      )
      .handle(
        'transfer',
        guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'cart-changes.transfer' }, answerTransfer),
      )
      .handle(
        'repeat-order',
        guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'cart-changes.repeat-order' }, answerRepeatOrder),
      )
      .handle(
        'confirm-price',
        guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'cart-changes.confirm-price' }, answerConfirmPrice),
      ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(cartChangesChannelEntrypoint)));
