import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { PageServices, readPage } from '../application/read-page.ts';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';

export const pagesChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.pages',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

export const pagesChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'pages', (handlers) =>
  handlers.handle('read', publicRead({ channels: ['B2C'], routeKey: 'pages.read' }, readPage)),
).pipe(Layer.provide(PageServices.live), Layer.provide(storefrontChannelBoundaryLive(pagesChannelEntrypoint)));
