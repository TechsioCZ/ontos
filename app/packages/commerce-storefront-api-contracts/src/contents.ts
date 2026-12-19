import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import type { StorefrontEndpointFacts } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  anonymousVisitor,
  CATALOG_PRODUCT_DETAIL,
  composed,
  PRODUCT_LISTING,
  PRODUCT_VISIBILITY,
  publicRead,
} from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import {
  StorefrontContentChangesPageSchema,
  StorefrontContentCursorSchema,
  StorefrontContentLanguageSchema,
  StorefrontContentPageSchema,
  StorefrontContentSchema,
  StorefrontContentUseKeySchema,
} from './product-content.ts';
import { storefrontProblemSchemas } from './problems.ts';

/** The most entries one discovery or change feed page answers, and how many it answers when no `limit` is stated. */
export const STOREFRONT_CONTENT_PAGE_MAXIMUM = 100;

const PUBLISHED_CONTENT = 'commerce.content.api.published-content';
const PUBLISHED_CONTENT_SET = 'commerce.content.api.published-content-set';
const CONTENT_CHANGES = 'commerce.content.api.content-changes';

const selector = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const marketId = Schema.optionalKey(Schema.toEncoded(selector.pipe(Schema.brand('MarketId'))));
const contentId = Schema.toEncoded(selector.pipe(Schema.brand('ContentId')));
const productId = Schema.toEncoded(selector.pipe(Schema.brand('ProductId')));
const variantId = Schema.toEncoded(selector.pipe(Schema.brand('VariantId')));
const pageLimit = Schema.optionalKey(
  Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ maximum: STOREFRONT_CONTENT_PAGE_MAXIMUM, minimum: 1 }),
  ),
);

/**
 * The language asked for, the Market Product visibility is decided in where the storefront has several, and the
 * Content the storefront expects, which lets a missing language be told apart from no selection.
 */
export const StorefrontContentReadQuerySchema = Schema.Struct({
  contentId: Schema.optionalKey(contentId),
  language: StorefrontContentLanguageSchema,
  marketId,
});
export type StorefrontContentReadQuery = typeof StorefrontContentReadQuerySchema.Type;

export const StorefrontContentListQuerySchema = Schema.Struct({
  cursor: Schema.optionalKey(StorefrontContentCursorSchema),
  language: Schema.optionalKey(StorefrontContentLanguageSchema),
  limit: pageLimit,
  marketId,
  useKey: Schema.optionalKey(StorefrontContentUseKeySchema),
});
export type StorefrontContentListQuery = typeof StorefrontContentListQuerySchema.Type;

export const StorefrontContentChangesQuerySchema = Schema.Struct({
  after: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  limit: pageLimit,
  marketId,
});
export type StorefrontContentChangesQuery = typeof StorefrontContentChangesQuerySchema.Type;

const useParams = Schema.Struct({ useKey: StorefrontContentUseKeySchema });
const productUseParams = Schema.Struct({ productId, useKey: StorefrontContentUseKeySchema });
const variantUseParams = Schema.Struct({ productId, useKey: StorefrontContentUseKeySchema, variantId });

/** The refusals of every Content route of an anonymous visitor, and of the visibility of the Products it names. */
const contentCodes = [
  'ASSORTMENT_VERIFICATION_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'CONTENT_UNAVAILABLE',
  'INTERNAL_ERROR',
  'MARKET_SELECTION_REQUIRED',
  'MARKET_UNAVAILABLE_FOR_SELECTION',
  'ORIGIN_NOT_ALLOWED',
  'OWNER_SERVICE_TIMEOUT',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];
const textCodes = [...contentCodes, 'CONTENT_LANGUAGE_MISSING', 'CONTENT_NOT_FOUND'] as const;
const subjectTextCodes = [...textCodes, 'PRODUCT_DATA_UNAVAILABLE', 'PRODUCT_NOT_FOUND_OR_VISIBLE'] as const;

const contentTest = composed('detail-components', 'RD-07');

const contentRead = (entry: {
  readonly errorCodes: readonly StorefrontProblemCode[];
  readonly ownerOperations: readonly string[];
  readonly purpose: string;
}): StorefrontEndpointFacts =>
  publicRead({
    ...entry,
    audience: anonymousVisitor,
    ownerOperations: [...entry.ownerOperations, PRODUCT_LISTING],
    positive: [contentTest],
  });

const subjectOperations = [PRODUCT_VISIBILITY, CATALOG_PRODUCT_DETAIL, PUBLISHED_CONTENT] as const;

export const ArticleImageQuerySchema = Schema.Struct({
  assetId: Schema.toEncoded(selector.pipe(Schema.brand('MediaAssetId'))),
  language: StorefrontContentLanguageSchema,
  rendition: Schema.Literals(['full', 'thumbnail']),
  revisionId: Schema.toEncoded(selector.pipe(Schema.brand('RevisionId'))),
  useKey: StorefrontContentUseKeySchema,
  variantId,
});
export type ArticleImageQuery = typeof ArticleImageQuerySchema.Type;
const contentsEndpoints = [
  HttpApiEndpoint.get('article-image', '/storefront/v1/article-image', {
    error: storefrontProblemSchemas,
    query: ArticleImageQuerySchema,
    success: Schema.Struct({
      contentBase64: Schema.String,
      mimeType: Schema.Literals(['image/jpeg', 'image/png', 'image/webp']),
    }),
  }),
  HttpApiEndpoint.get('read', '/storefront/v1/contents/:useKey', {
    error: storefrontProblemSchemas,
    params: useParams,
    query: StorefrontContentReadQuerySchema,
    success: StorefrontContentSchema,
  }),
  HttpApiEndpoint.get('product-read', '/storefront/v1/products/:productId/contents/:useKey', {
    error: storefrontProblemSchemas,
    params: productUseParams,
    query: StorefrontContentReadQuerySchema,
    success: StorefrontContentSchema,
  }),
  HttpApiEndpoint.get('variant-read', '/storefront/v1/products/:productId/variants/:variantId/contents/:useKey', {
    error: storefrontProblemSchemas,
    params: variantUseParams,
    query: StorefrontContentReadQuerySchema,
    success: StorefrontContentSchema,
  }),
  HttpApiEndpoint.get('list', '/storefront/v1/contents', {
    error: storefrontProblemSchemas,
    query: StorefrontContentListQuerySchema,
    success: StorefrontContentPageSchema,
  }),
  HttpApiEndpoint.get('changes', '/storefront/v1/content-changes', {
    error: storefrontProblemSchemas,
    query: StorefrontContentChangesQuerySchema,
    success: StorefrontContentChangesPageSchema,
  }),
] as const;

/**
 * The group is named by a type alias, so the merged Storefront API definition prints it by name: the Content document
 * schema inlined into that definition's type would pass the compiler's serialization limit (TS7056).
 *
 * @public
 */
export const contentsGroupDefinition = HttpApiGroup.make('contents')
  .add(...contentsEndpoints)
  .middleware(StorefrontChannelBoundary)
  .annotateMerge(
    storefrontEndpoints(contentsEndpoints, {
      'article-image': contentRead({
        errorCodes: textCodes,
        ownerOperations: [PUBLISHED_CONTENT, 'commerce.content.api.article-image'],
        purpose: 'One linked image shown in the current publication of an article, after product visibility checks.',
      }),
      changes: contentRead({
        errorCodes: [...contentCodes, 'CONTENT_CHANGES_RESTART_REQUIRED'],
        ownerOperations: [CONTENT_CHANGES],
        purpose:
          'The Content changes after a change position, to refresh held Content. A position ahead of every change answers CONTENT_CHANGES_RESTART_REQUIRED: discard what is held and start again from the first page.',
      }),
      list: contentRead({
        errorCodes: contentCodes,
        ownerOperations: [PUBLISHED_CONTENT_SET],
        purpose:
          'One page of the uses the Tenant determined, for a storefront that holds nothing yet or knows no Content id. Uses about a Product the storefront does not show are left out.',
      }),
      'product-read': contentRead({
        errorCodes: subjectTextCodes,
        ownerOperations: subjectOperations,
        purpose:
          'The published Content of one use about a Product the storefront shows, in exactly the asked language. A hidden and an absent Product are the same answer.',
      }),
      read: contentRead({
        errorCodes: textCodes,
        ownerOperations: [PUBLISHED_CONTENT],
        purpose:
          'The Tenant’s published Content of one shop-wide use (for example `about-us`) in exactly the asked language. Units about a Product the storefront does not show are left out.',
      }),
      'variant-read': contentRead({
        errorCodes: subjectTextCodes,
        ownerOperations: subjectOperations,
        purpose:
          'The published Content of one use about a Variant of a Product the storefront shows, in exactly the asked language.',
      }),
    }),
  );

export type ContentsChannelGroup = HttpApiGroup.HttpApiGroup<
  'contents',
  HttpApiGroup.Endpoints<typeof contentsGroupDefinition>
>;

const contentsGroup: ContentsChannelGroup = contentsGroupDefinition;

export const ContentsChannelApi = HttpApi.make('ContentsChannelApi').add(contentsGroup);
