import { executeMarketBootstrapContextWithAuthorization } from '@app/commerce-customer-context-contracts/market-bootstrap-context/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontContextQuery } from '@app/commerce-storefront-api-contracts/context';
import { Effect, Result } from 'effect';
import { callStorefrontOwner } from './channel-gateway.ts';
import { marketBootstrapRequest, projectMarketContext } from './context-projection.ts';

export const loadContext = Effect.fn('Storefront.loadContext')(function* loadStorefrontContext(
  { query }: { readonly query: StorefrontContextQuery },
  channel: StorefrontChannelRequestContext,
) {
  const request = marketBootstrapRequest(query, channel);
  if (Result.isFailure(request)) {
    return yield* channel.refuse(request.failure);
  }
  const delegation = yield* channel.delegate('commerce-customer-context');
  const view = yield* callStorefrontOwner(
    channel,
    executeMarketBootstrapContextWithAuthorization(request.success, delegation.authorization, channel.correlationId, {
      baseUrl: delegation.apiBaseUrl,
      compositionRevision: delegation.compositionRevision,
    }),
  );
  const answer = projectMarketContext(channel.channel, view);
  return Result.isFailure(answer) ? yield* channel.refuse(answer.failure) : answer.success;
});
