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
import { Effect, Option } from 'effect';

import { channelOutboundTransport } from './channel-gateway.ts';
import type { IssuedPriceContext } from './product-price.ts';

export const storefrontContextCall = (
  channel: StorefrontChannelRequestContext,
  marketId: string,
  delegation: StorefrontOwnerDelegation,
) => {
  const { guestSessionRef } = channel;
  return executeStorefrontPurchasingContextViewWithAuthorization(
    guestSessionRef === undefined
      ? { channel: channel.channel, marketId }
      : { channel: channel.channel, guestSessionRef, marketId },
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
) {
  const delegation = yield* channel.delegate('commerce-customer-context');
  return yield* storefrontContextCall(channel, marketId, delegation);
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
