import { executeStorefrontPurchasingContextViewWithAuthorization } from '@app/commerce-customer-context-contracts/purchasing-context/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect } from 'effect';

import { channelOutboundTransport } from './channel-gateway.ts';

/**
 * Customer Context's display purchasing context of this storefront request, before any Cart (ADR-0035). One request
 * asks once: whatever needs a context for the same answer shares this result. Its reference is short-lived and bound
 * to this storefront, company and Principal.
 */
export const askStorefrontPurchasingContext = Effect.fn('ProductsIngress.purchasingContext')(function* askContext(
  channel: StorefrontChannelRequestContext,
  marketId: string,
) {
  const delegation = yield* channel.delegate('commerce-customer-context');
  return yield* executeStorefrontPurchasingContextViewWithAuthorization(
    { channel: 'B2C', marketId },
    delegation.authorization,
    channel.correlationId,
    { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
  ).pipe(Effect.provideContext(channelOutboundTransport));
});
