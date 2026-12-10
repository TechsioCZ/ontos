import { executeMarketBootstrapContextWithAuthorization } from '@app/commerce-customer-context-contracts/market-bootstrap-context/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontContextQuery } from '@app/commerce-storefront-api-contracts/context';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Result } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callStorefrontOwner, publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { marketBootstrapRequest, projectMarketContext } from './context-projection.ts';

export const contextChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.context',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/**
 * The Current Market bootstrap of the admitted storefront, decided entirely by Customer Context and the Market
 * Catalog it asks; the edge builds the request from the token and projects the allowlisted answer.
 */
const loadContext = Effect.fn('ContextIngress.load')(function* loadStorefrontContext(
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

export const contextChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'context', (handlers) =>
  handlers.handle('read', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'context.read' }, loadContext)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(contextChannelEntrypoint)));
