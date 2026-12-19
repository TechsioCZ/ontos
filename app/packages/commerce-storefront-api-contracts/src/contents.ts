import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  localizedSelectors,
  StorefrontResourceUrlFields,
  LocalizedArticleResponseSchema,
  StorefrontPublicPathSchema,
  HomepageResponseSchema,
} from './host-bindings.ts';
import { storefrontEndpoints } from './annotations.ts';
import type { StorefrontEndpointFacts } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  STOREFRONT_APPLICATION_HOSTS,
  CATALOG_PRODUCT_PAGE,
  anonymousVisitor,
  edgeTest,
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
const marketId = selector.pipe(Schema.brand('MarketId'), Schema.toEncoded, Schema.optionalKey);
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
 * Whose Content a read answers (ADR-0037, amendment of 2026-12-11; #2231). Only the kind is stated: the Channel is the
 * request's `Ontos-Channel` and the Storefront is the application of the verified token, so a client names neither.
 * `TENANT` is the Tenant's own Content and what an absent `contentScope` means, unchanged since v1. `CHANNEL` is the
 * Content selected for the request's Channel and `STOREFRONT` the Content selected for this storefront application in
 * it. Each reads only its own exact target and never falls back to another.
 */
export const StorefrontContentScopeSchema = Schema.Literals(['TENANT', 'CHANNEL', 'STOREFRONT']);
export type StorefrontContentScope = typeof StorefrontContentScopeSchema.Type;
const contentScope = Schema.optionalKey(StorefrontContentScopeSchema);

/**
 * The language asked for, the Market Product visibility is decided in where the storefront has several, and the
 * Content the storefront expects, which lets a missing language be told apart from no selection.
 */
export const StorefrontContentReadQuerySchema = Schema.Struct({
  contentId: Schema.optionalKey(contentId),
  contentScope,
  language: StorefrontContentLanguageSchema,
  marketId,
});
export type StorefrontContentReadQuery = typeof StorefrontContentReadQuerySchema.Type;

export const StorefrontContentListQuerySchema = Schema.Struct({
  contentScope,
  cursor: Schema.optionalKey(StorefrontContentCursorSchema),
  language: Schema.optionalKey(StorefrontContentLanguageSchema),
  limit: pageLimit,
  marketId,
  useKey: Schema.optionalKey(StorefrontContentUseKeySchema),
});
export type StorefrontContentListQuery = typeof StorefrontContentListQuerySchema.Type;

export const StorefrontContentChangesQuerySchema = Schema.Struct({
  after: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  contentScope,
  limit: pageLimit,
  marketId,
});
export type StorefrontContentChangesQuery = typeof StorefrontContentChangesQuerySchema.Type;

export const StorefrontContentReadParamsSchema = Schema.Struct({
  useKey: Schema.Union([StorefrontContentUseKeySchema, StorefrontPublicPathSchema]),
});
export type StorefrontContentReadParams = typeof StorefrontContentReadParamsSchema.Type;
export const StorefrontContentReadInputSchema = Schema.Struct({
  ...StorefrontContentReadQuerySchema.fields,
  ...localizedSelectors,
  language: Schema.optionalKey(StorefrontContentLanguageSchema),
}).check(
  Schema.makeFilter((input) => {
    if (input.host === undefined) {
      return (
        input.language !== undefined &&
        input.sellingLegalEntityId === undefined &&
        input.homepageUses === undefined &&
        input.includeHomepage === undefined
      );
    }
    return input.language === undefined
      ? input.contentScope === undefined && input.contentId === undefined
      : input.contentId !== undefined && input.contentScope !== undefined;
  }),
);
export type StorefrontContentReadInput = typeof StorefrontContentReadInputSchema.Type;
export const StorefrontAddressableContentSchema = Schema.Struct({
  ...StorefrontContentSchema.fields,
  ...StorefrontResourceUrlFields,
}).annotate({ identifier: 'StorefrontAddressableContent' });
export const StorefrontContentReadResultSchema = Schema.Union([
  StorefrontAddressableContentSchema,
  LocalizedArticleResponseSchema,
]);
export type StorefrontContentReadResult = typeof StorefrontContentReadResultSchema.Type;

export const StorefrontContentListInputSchema = Schema.Struct({
  ...StorefrontContentListQuerySchema.fields,
  host: localizedSelectors.host,
  path: Schema.optionalKey(StorefrontPublicPathSchema),
  sellingLegalEntityId: localizedSelectors.sellingLegalEntityId,
  uses: localizedSelectors.homepageUses,
}).check(
  Schema.makeFilter((input) =>
    input.host === undefined
      ? input.path === undefined && input.uses === undefined && input.sellingLegalEntityId === undefined
      : (input.path === undefined) !== (input.language === undefined) &&
        input.useKey === undefined &&
        input.cursor === undefined &&
        input.limit === undefined &&
        input.contentScope === undefined,
  ),
);
export type StorefrontContentListInput = typeof StorefrontContentListInputSchema.Type;
export const StorefrontContentListResultSchema = Schema.Union([StorefrontContentPageSchema, HomepageResponseSchema]);
export type StorefrontContentListResult = typeof StorefrontContentListResultSchema.Type;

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
export const subjectTextCodes = [...textCodes, 'PRODUCT_DATA_UNAVAILABLE', 'PRODUCT_NOT_FOUND_OR_VISIBLE'] as const;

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

export const subjectOperations = [PRODUCT_VISIBILITY, CATALOG_PRODUCT_DETAIL, PUBLISHED_CONTENT] as const;

export const localizedRead = (
  purpose: string,
  test: typeof contentTest,
  additionalOperations: readonly string[] = [],
) =>
  publicRead({
    audience: anonymousVisitor,
    errorCodes: subjectTextCodes,
    ownerOperations: [
      'commerce.customer-context.api.market-bootstrap-resolution',
      STOREFRONT_APPLICATION_HOSTS,
      ...subjectOperations,
      PRODUCT_LISTING,
      CATALOG_PRODUCT_PAGE,
      ...additionalOperations,
    ],
    positive: [test, edgeTest('localized-resources', 'RD-07'), composed('localized-resources', 'ID-02', 'ID-03')],
    purpose,
  });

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
    params: StorefrontContentReadParamsSchema,
    query: StorefrontContentReadInputSchema,
    success: StorefrontContentReadResultSchema,
  }),
  HttpApiEndpoint.get('product-read', '/storefront/v1/products/:productId/contents/:useKey', {
    error: storefrontProblemSchemas,
    params: productUseParams,
    query: StorefrontContentReadQuerySchema,
    success: StorefrontAddressableContentSchema,
  }),
  HttpApiEndpoint.get('variant-read', '/storefront/v1/products/:productId/variants/:variantId/contents/:useKey', {
    error: storefrontProblemSchemas,
    params: variantUseParams,
    query: StorefrontContentReadQuerySchema,
    success: StorefrontContentSchema,
  }),
  HttpApiEndpoint.get('list', '/storefront/v1/contents', {
    error: storefrontProblemSchemas,
    query: StorefrontContentListInputSchema,
    success: StorefrontContentListResultSchema,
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
          'The Content changes after a change position, to refresh held Content. A position ahead of every change answers CONTENT_CHANGES_RESTART_REQUIRED: discard what is held and start again from the first page. Without `contentScope` the feed is the Tenant’s and a position is the Tenant’s own number. With `CHANNEL` or `STOREFRONT` the feed is that scope’s and a position is bound to it: keep one position for each scope, and a position of another scope or Storefront is REQUEST_INVALID.',
      }),
      list: localizedRead(
        'Read one page of published uses for contentScope (default TENANT). Uses about hidden Products are omitted. Each cursor and change position belongs to one scope. A cursor for another scope is REQUEST_INVALID. For a localized homepage supply host and either path or language instead of collection filters. Supply up to 14 required scoped texts in uses (comma-separated TENANT:key, CHANNEL:key or STOREFRONT:key). Missing required texts hide the homepage. Supply marketId and sellingLegalEntityId together when needed. Returns canonical and verified alternate URLs or a routing outcome.',
        contentTest,
        [PUBLISHED_CONTENT_SET],
      ),
      'product-read': contentRead({
        errorCodes: subjectTextCodes,
        ownerOperations: [...subjectOperations, STOREFRONT_APPLICATION_HOSTS, CATALOG_PRODUCT_PAGE],
        purpose:
          'The published Content of one use about a Product the storefront shows, in exactly the asked language and for the asked `contentScope` (the Tenant when it is absent). A hidden and an absent Product are the same answer.',
      }),
      read: localizedRead(
        'Read one published shop-wide use in the requested language and contentScope (default TENANT). Scopes never fall back to another. Units about hidden Products are omitted. For a localized article supply host with either a percent-encoded public path in useKey or a use key with language, contentId and contentScope. Supply marketId and sellingLegalEntityId together when needed. Returns the published text with its authorized destinations, canonical and verified alternate URLs or a routing outcome. Set includeHomepage=true for an optional homepage breadcrumb verified against homepageUses at the same routing revision.',
        contentTest,
      ),
      'variant-read': contentRead({
        errorCodes: subjectTextCodes,
        ownerOperations: [...subjectOperations, STOREFRONT_APPLICATION_HOSTS, CATALOG_PRODUCT_PAGE],
        purpose:
          'The published Content of one use about a Variant of a Product the storefront shows, in exactly the asked language and for the asked `contentScope` (the Tenant when it is absent).',
      }),
    }),
  );

export type ContentsChannelGroup = HttpApiGroup.HttpApiGroup<
  'contents',
  HttpApiGroup.Endpoints<typeof contentsGroupDefinition>
>;

const contentsGroup: ContentsChannelGroup = contentsGroupDefinition;

export const ContentsChannelApi = HttpApi.make('ContentsChannelApi').add(contentsGroup);
