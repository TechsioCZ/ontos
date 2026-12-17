import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontProductDetailParams,
  StorefrontProductDetailInput,
  StorefrontProductDetailResult,
} from '@app/commerce-storefront-api-contracts/products';
import type {
  StorefrontContentReadParams,
  StorefrontContentReadInput,
  StorefrontContentReadResult,
  StorefrontContentListInput,
  StorefrontContentListResult,
} from '@app/commerce-storefront-api-contracts/contents';
import { ConsumerTargetSchema, encodeTargetReference } from '@app/storefront-url-contracts/consumer';
import { Effect, Option, Schema } from 'effect';
import { contentTargetOf } from '../ingress/content-scope.ts';
import { answerRead, answerProductRead, answerList } from './read-content.ts';
import {
  readArticle,
  readHomepage,
  readProductDetail,
  readIdentifierProduct,
  withArticleMetadata,
} from './read-page.ts';

type Read<Input, Result, Work extends Effect.Effect<unknown, unknown, unknown>> = (
  input: Input,
  channel: StorefrontChannelRequestContext,
) => Effect.Effect<Result, Effect.Error<Work>, Effect.Services<Work>>;
interface ProductRequest {
  readonly params: StorefrontProductDetailParams;
  readonly query: StorefrontProductDetailInput;
}
interface ContentRequest {
  readonly params: StorefrontContentReadParams;
  readonly query: StorefrontContentReadInput;
}
interface CollectionRequest {
  readonly query: StorefrontContentListInput;
}
const decodeTarget = Schema.decodeUnknownOption(ConsumerTargetSchema);
const invalid = { code: 'REQUEST_INVALID' } as const;

/** A public path is an alternate resource key. It is decoded once by HttpApi, never used as an owner identifier. */
export const readProduct: Read<
  ProductRequest,
  StorefrontProductDetailResult,
  ReturnType<typeof readIdentifierProduct> | ReturnType<typeof readProductDetail>
> = Effect.fn('Storefront.readProduct')(function* readProduct(
  { params, query }: ProductRequest,
  channel: StorefrontChannelRequestContext,
) {
  const { productId } = params;
  const { host, locale, ...selectors } = query;
  const byPath = productId.startsWith('/');
  if (host === undefined) {
    if (byPath || locale === undefined) {
      return yield* channel.refuse(invalid);
    }
    return yield* readIdentifierProduct({ params, query: { ...selectors, locale } }, channel);
  }
  if (byPath) {
    if (query.language !== undefined) {
      return yield* channel.refuse(invalid);
    }
    return yield* readProductDetail({ query: { ...selectors, host, path: productId } }, channel);
  }
  const target = decodeTarget({ kind: 'PRODUCT', productId });
  if (Option.isNone(target) || query.language === undefined) {
    return yield* channel.refuse(invalid);
  }
  return yield* readProductDetail(
    { query: { ...selectors, host, resource: encodeTargetReference(target.value) } },
    channel,
  );
});

export const readContent: Read<
  ContentRequest,
  StorefrontContentReadResult,
  ReturnType<typeof answerRead> | ReturnType<typeof withArticleMetadata> | ReturnType<typeof readArticle>
> = Effect.fn('Storefront.readContent')(function* readContent(
  { params, query }: ContentRequest,
  channel: StorefrontChannelRequestContext,
) {
  const { useKey } = params;
  const { contentId, contentScope, host, ...selectors } = query;
  const byPath = useKey.startsWith('/');
  if (host === undefined) {
    if (byPath || query.language === undefined) {
      return yield* channel.refuse(invalid);
    }
    const selected = { ...query, language: query.language };
    const content = yield* answerRead({ params, query: selected }, channel);
    return yield* withArticleMetadata(content, selected, channel);
  }
  if (byPath) {
    if (query.language !== undefined) {
      return yield* channel.refuse(invalid);
    }
    return yield* readArticle({ query: { ...selectors, host, path: useKey } }, channel);
  }
  if (contentScope === undefined || query.language === undefined) {
    return yield* channel.refuse(invalid);
  }
  const scope = { kind: contentScope, ...contentTargetOf(channel, contentScope).context };
  const target = decodeTarget({ contentId, kind: 'CONTENT', scope, useKey });
  if (Option.isNone(target)) {
    return yield* channel.refuse(invalid);
  }
  return yield* readArticle({ query: { ...selectors, host, resource: encodeTargetReference(target.value) } }, channel);
});

export const listContent: Read<
  CollectionRequest,
  StorefrontContentListResult,
  ReturnType<typeof answerList> | ReturnType<typeof readHomepage>
> = Effect.fn('Storefront.listContent')(function* listContent(
  { query }: CollectionRequest,
  channel: StorefrontChannelRequestContext,
) {
  const { host, uses, ...selectors } = query;
  if (host === undefined) {
    return yield* answerList({ query: selectors }, channel);
  }
  const selected = uses === undefined ? { ...selectors, host } : { ...selectors, homepageUses: uses, host };
  return yield* readHomepage(
    { query: query.path === undefined ? { ...selected, resource: 'homepage' } : selected },
    channel,
  );
});

export const readProductContent = Effect.fn('Storefront.readProductContent')(function* readProductContent(
  request: Parameters<typeof answerProductRead>[0],
  channel: StorefrontChannelRequestContext,
) {
  const content = yield* answerProductRead(request, channel);
  return yield* withArticleMetadata(content, request.query, channel);
});
