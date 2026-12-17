import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Aead, Mac } from 'effect/crypto';
import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import {
  answerChanges,
  answerList,
  readLinkedContent,
  readLinkedProductContent,
  readLinkedVariantContent,
} from '../application/read-content.ts';
import { readHomepage, readArticle, ResourceServices } from '../application/read-page.ts';

export const contentsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.contents',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

export const contentsChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'contents', (handlers) =>
  handlers
    .handle('localized', publicRead({ channels: ['B2C'], routeKey: 'contents.localized' }, readArticle))
    .handle('homepage', publicRead({ channels: ['B2C'], routeKey: 'contents.homepage' }, readHomepage))
    .handle('read', publicRead({ channels: ['B2C'], routeKey: 'contents.read' }, readLinkedContent))
    .handle(
      'product-read',
      publicRead({ channels: ['B2C'], routeKey: 'contents.product-read' }, readLinkedProductContent),
    )
    .handle(
      'variant-read',
      publicRead({ channels: ['B2C'], routeKey: 'contents.variant-read' }, readLinkedVariantContent),
    )
    .handle('list', publicRead({ channels: ['B2C'], routeKey: 'contents.list' }, answerList))
    .handle('changes', publicRead({ channels: ['B2C'], routeKey: 'contents.changes' }, answerChanges)),
).pipe(
  Layer.provide(ResourceServices.live),
  Layer.provide(storefrontChannelBoundaryLive(contentsChannelEntrypoint)),
  Layer.provide(Aead.layerWebCrypto),
  Layer.provide(Mac.layerWebCrypto),
);
