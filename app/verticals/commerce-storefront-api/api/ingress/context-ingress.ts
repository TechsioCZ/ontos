import { executeMarketBootstrapContextWithAuthorization } from '@app/commerce-customer-context-contracts/market-bootstrap-context/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontContextQuery } from '@app/commerce-storefront-api-contracts/context';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { StorefrontAddressQuerySchema } from '@app/commerce-storefront-api-contracts/host-bindings';
import type { HttpServerRequest } from 'effect/http';
import { readHostBindings, resolveAddress } from './host-bindings-ingress.ts';
import { Effect, Result, Schema } from 'effect';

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
  {
    query,
    request: incoming,
  }: { readonly query: StorefrontContextQuery; readonly request: HttpServerRequest.HttpServerRequest },
  channel: StorefrontChannelRequestContext,
) {
  if (query.view === 'routing') {
    if (query.language === undefined) {
      return yield* readHostBindings({ request: incoming }, channel);
    }
    if (channel.channel !== 'B2C') {
      return yield* channel.refuse({ code: 'STOREFRONT_CHANNEL_FORBIDDEN' });
    }
    const address = yield* Schema.decodeUnknownEffect(StorefrontAddressQuerySchema)(query).pipe(
      Effect.catchTag('SchemaError', () => channel.refuse({ code: 'REQUEST_INVALID' })),
    );
    return yield* resolveAddress({ query: address, request: incoming }, channel);
  }
  if (Object.keys(query).some((key) => key !== 'marketId' && key !== 'sellingLegalEntityId')) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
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
