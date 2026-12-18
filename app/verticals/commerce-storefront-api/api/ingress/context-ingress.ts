import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { loadContext } from './market-context.ts';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';

export const contextChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.context',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

export const contextChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'context', (handlers) =>
  handlers.handle('read', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'context.read' }, loadContext)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(contextChannelEntrypoint)));
