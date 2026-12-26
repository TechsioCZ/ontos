import type {
  CustomerPurchasingContextView,
  StorefrontPurchasingContextView,
} from '@app/commerce-customer-context-contracts/purchasing-context';
import {
  executeCustomerPurchasingContextViewWithAuthorization,
  executeStorefrontPurchasingContextViewWithAuthorization,
} from '@app/commerce-customer-context-contracts/purchasing-context/client';
import type {
  StorefrontChannelRequestContext,
  StorefrontOwnerDelegation,
} from '@app/commerce-storefront-api-contracts/channel-request';
import { Clock, Duration, Effect, Option, Result } from 'effect';

import { channelOutboundTransport } from './channel-gateway.ts';
import type { IssuedPriceContext } from './product-price.ts';

export const storefrontContextCall = (
  channel: StorefrontChannelRequestContext,
  marketId: string,
  delegation: StorefrontOwnerDelegation,
  pricing?: 'NOT_NEEDED',
) => {
  const { guestSessionRef } = channel;
  const asked =
    guestSessionRef === undefined
      ? { channel: channel.channel, marketId }
      : { channel: channel.channel, guestSessionRef, marketId };
  return executeStorefrontPurchasingContextViewWithAuthorization(
    // Only the removal of a Cart line states that nothing is priced on the answer (#2002); every other ask omits it.
    pricing === undefined ? asked : { ...asked, pricing },
    delegation.authorization,
    channel.correlationId,
    { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
  ).pipe(Effect.provideContext(channelOutboundTransport));
};

/**
 * Customer Context's display purchasing context of this storefront request, before any Cart (ADR-0036). Every run asks
 * the owner again, so an answer that needs it twice caches the run. Its reference is short-lived and bound to this
 * storefront, company and Principal.
 */
export const askStorefrontPurchasingContext = Effect.fn('ProductsIngress.purchasingContext')(function* askContext(
  channel: StorefrontChannelRequestContext,
  marketId: string,
  pricing?: 'NOT_NEEDED',
) {
  const delegation = yield* channel.delegate('commerce-customer-context');
  return yield* storefrontContextCall(channel, marketId, delegation, pricing);
});

export const retailContextCall = (
  channel: StorefrontChannelRequestContext,
  marketContextRef: string,
  profileId: string,
  delegation: StorefrontOwnerDelegation,
) =>
  executeCustomerPurchasingContextViewWithAuthorization(
    { marketContextRef, subject: { kind: 'RETAIL', profileId } },
    delegation.authorization,
    channel.correlationId,
    { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
  );

/** What Pricing is asked with, from either owner answer; `none` when no context was issued. */
export const issuedPriceContext = (
  view: CustomerPurchasingContextView | StorefrontPurchasingContextView,
): Option.Option<IssuedPriceContext> =>
  view.outcome === 'ISSUED' && view.purchasingContext !== undefined
    ? Option.some({ ...view, purchasingContext: view.purchasingContext })
    : Option.none();

/**
 * The context of a presented Guest session, asked before the price or availability it belongs to. A session the owner
 * does not hold as Current refuses the request: it is never answered as an anonymous one. Anything else the owner did
 * not answer is kept as it is, so an unavailable owner leaves the answer unverified as without a session.
 */
const guestPurchasingContext = Effect.fnUntraced(function* guestPurchasingContext(
  channel: StorefrontChannelRequestContext,
  asked: ReturnType<typeof askStorefrontPurchasingContext>,
  finishBy: number,
) {
  const remaining = Math.max(0, finishBy - (yield* Clock.currentTimeMillis));
  const answered = yield* asked.pipe(Effect.timeout(Duration.millis(remaining)), Effect.result);
  if (Result.isSuccess(answered) && answered.success.outcome === 'GUEST_SESSION_NOT_CURRENT') {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  return answered;
});

export const purchaseContextFor = Effect.fn('Storefront.purchaseContextFor')(function* purchaseContextFor(
  channel: StorefrontChannelRequestContext,
  marketId: string,
  finishBy: number,
) {
  const asked = askStorefrontPurchasingContext(channel, marketId);
  const purchasingContext =
    channel.guestSessionRef === undefined
      ? asked
      : Effect.fromResult(yield* guestPurchasingContext(channel, asked, finishBy));
  return { purchasingContext };
});
