import { readProduct } from '../application/read-resources.ts';
import { ResourceServices } from '../application/read-page.ts';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Aead } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import {
  answerList,
  answerPrice,
  answerAvailability,
  answerPublicB2bDetail,
  answerPublicB2bPrice,
  answerPublicB2bAvailability,
} from '../application/read-products.ts';

export const productsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.products',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

export const productsChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'products', (handlers) =>
  handlers
    .handle('list', publicRead({ channels: ['B2C'], routeKey: 'products.list' }, answerList))
    .handle('detail', publicRead({ channels: ['B2C'], routeKey: 'products.detail' }, readProduct))
    .handle('price', publicRead({ channels: ['B2C'], routeKey: 'products.price' }, answerPrice))
    .handle('availability', publicRead({ channels: ['B2C'], routeKey: 'products.availability' }, answerAvailability))
    .handle('b2b-detail', publicRead({ channels: ['B2B'], routeKey: 'products.b2b-detail' }, answerPublicB2bDetail))
    .handle('b2b-price', publicRead({ channels: ['B2B'], routeKey: 'products.b2b-price' }, answerPublicB2bPrice))
    .handle(
      'b2b-availability',
      publicRead({ channels: ['B2B'], routeKey: 'products.b2b-availability' }, answerPublicB2bAvailability),
    ),
).pipe(
  Layer.provide(ResourceServices.live),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(storefrontChannelBoundaryLive(productsChannelEntrypoint)),
  Layer.provide(Aead.layerWebCrypto),
);
