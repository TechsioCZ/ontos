import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';
import { Aead, Mac } from 'effect/crypto';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import {
  answerChanges,
  answerList,
  answerRead,
  answerProductRead,
  answerVariantRead,
  withProductLinks,
} from '../application/read-content.ts';
import { readHomepage, readArticle, ResourceServices } from '../application/read-page.ts';

export { answerChanges, answerList, answerRead, answerVariantRead } from '../application/read-content.ts';

export const contentsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.contents',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const linked =
  <Input, Failure, Services>(
    read: (
      input: Input,
      channel: StorefrontChannelRequestContext,
    ) => Effect.Effect<StorefrontContent, Failure, Services>,
  ) =>
  (input: Input, channel: StorefrontChannelRequestContext) =>
    read(input, channel).pipe(Effect.flatMap((content) => withProductLinks(content, channel)));

export const contentsChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'contents', (handlers) =>
  handlers
    .handle('localized', publicRead({ channels: ['B2C'], routeKey: 'contents.localized' }, readArticle))
    .handle('homepage', publicRead({ channels: ['B2C'], routeKey: 'contents.homepage' }, readHomepage))
    .handle('read', publicRead({ channels: ['B2C'], routeKey: 'contents.read' }, linked(answerRead)))
    .handle(
      'product-read',
      publicRead({ channels: ['B2C'], routeKey: 'contents.product-read' }, linked(answerProductRead)),
    )
    .handle(
      'variant-read',
      publicRead({ channels: ['B2C'], routeKey: 'contents.variant-read' }, linked(answerVariantRead)),
    )
    .handle('list', publicRead({ channels: ['B2C'], routeKey: 'contents.list' }, answerList))
    .handle('changes', publicRead({ channels: ['B2C'], routeKey: 'contents.changes' }, answerChanges)),
).pipe(
  Layer.provide(ResourceServices.live),
  Layer.provide(storefrontChannelBoundaryLive(contentsChannelEntrypoint)),
  Layer.provide(Aead.layerWebCrypto),
  Layer.provide(Mac.layerWebCrypto),
);
