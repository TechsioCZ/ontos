import { readContent, listContent, readProductContent } from '../application/read-resources.ts';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Predicate } from 'effect';
import { Aead, Mac } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { answerArticleImage, answerChanges, readLinkedVariantContent } from '../application/read-content.ts';
import { ResourceServices } from '../application/read-page.ts';

export const contentsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.contents',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

export const contentsChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'contents', (handlers) =>
  handlers
    .handle(
      'article-image',
      publicRead(
        { channels: ['B2C'], routeKey: 'contents.article-image' },
        (request: Parameters<typeof answerArticleImage>[0], channel) =>
          answerArticleImage(request, channel).pipe(
            Effect.mapError((failure) =>
              Predicate.isTagged(failure, 'ContentContextRefused') ? failure.problem : failure,
            ),
          ),
      ),
    )
    .handle('read', publicRead({ channels: ['B2C'], routeKey: 'contents.read' }, readContent))
    .handle('product-read', publicRead({ channels: ['B2C'], routeKey: 'contents.product-read' }, readProductContent))
    .handle(
      'variant-read',
      publicRead({ channels: ['B2C'], routeKey: 'contents.variant-read' }, readLinkedVariantContent),
    )
    .handle('list', publicRead({ channels: ['B2C'], routeKey: 'contents.list' }, listContent))
    .handle('changes', publicRead({ channels: ['B2C'], routeKey: 'contents.changes' }, answerChanges)),
).pipe(
  Layer.provide(ResourceServices.live),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(storefrontChannelBoundaryLive(contentsChannelEntrypoint)),
  Layer.provide(Aead.layerWebCrypto),
  Layer.provide(Mac.layerWebCrypto),
);
