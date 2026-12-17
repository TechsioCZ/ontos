import { readProductDetail, ResourceServices } from '../application/read-page.ts';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Aead } from 'effect/crypto';
import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { answerList, answerDetail, answerPrice, answerAvailability } from '../application/read-products.ts';

export const productsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.products',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

export const productsChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'products', (handlers) =>
  handlers
    .handle('localized', publicRead({ channels: ['B2C'], routeKey: 'products.localized' }, readProductDetail))
    .handle('list', publicRead({ channels: ['B2C'], routeKey: 'products.list' }, answerList))
    .handle('detail', publicRead({ channels: ['B2C'], routeKey: 'products.detail' }, answerDetail))
    .handle('price', publicRead({ channels: ['B2C'], routeKey: 'products.price' }, answerPrice))
    .handle('availability', publicRead({ channels: ['B2C'], routeKey: 'products.availability' }, answerAvailability)),
).pipe(
  Layer.provide(ResourceServices.live),
  Layer.provide(storefrontChannelBoundaryLive(productsChannelEntrypoint)),
  Layer.provide(Aead.layerWebCrypto),
);
