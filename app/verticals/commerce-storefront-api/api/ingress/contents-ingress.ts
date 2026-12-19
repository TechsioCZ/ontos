import { isEditorialKind } from '@app/content-contracts/content';
import { StorefrontProductListingRequestSchema } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { executeStorefrontProductListingWithAuthorization } from '@app/assortment-storefront-contracts/storefront-product-listing/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { STOREFRONT_CONTENT_PAGE_MAXIMUM } from '@app/commerce-storefront-api-contracts/contents';
import type {
  StorefrontContentChangesQuery,
  StorefrontContentListQuery,
  StorefrontContentReadQuery,
  ArticleImageQuery,
} from '@app/commerce-storefront-api-contracts/contents';
import type {
  StorefrontContentChange,
  StorefrontContentChangesPage,
  StorefrontContentEntry,
  StorefrontContentPage,
  StorefrontContent,
} from '@app/commerce-storefront-api-contracts/product-content';
import { executeArticleImageWithAuthorization } from '@app/content-contracts/article-image/client';
import { ContentChangesRequestSchema } from '@app/content-contracts/content-changes';
import type { ContentChangeEntry } from '@app/content-contracts/content-changes';
import { executeContentChangesWithAuthorization } from '@app/content-contracts/content-changes/client';
import { PublishedContentRequestSchema } from '@app/content-contracts/published-content';
import type { PublishedContentRequest } from '@app/content-contracts/published-content';
import { executePublishedContentWithAuthorization } from '@app/content-contracts/published-content/client';
import { PublishedContentSetRequestSchema } from '@app/content-contracts/published-content-set';
import type { PublishedContentSetEntry } from '@app/content-contracts/published-content-set';
import { executePublishedContentSetWithAuthorization } from '@app/content-contracts/published-content-set/client';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import { Aead } from 'effect/crypto';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callStorefrontOwner, publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { CONTENT_VISIBILITY_BATCH_BUDGET, CONTENT_VISIBILITY_BATCH_SIZE } from './channel-routes.ts';
import { openContentCursor, sealContentCursor } from './content-cursor.ts';
import type { ContentCursorBinding } from './content-cursor.ts';
import { contentOutcomeRefusals, mapContentReadFailure } from './content-outcome-mapping.ts';
import {
  namedCatalog,
  projectContent,
  publicSubject,
  subjectShown,
  shownLinkedTargets,
  withField,
} from './content-withholding.ts';
import type { ShownCatalog } from './content-withholding.ts';
import { mapAssortmentReadFailure, productVisibilityRefusals } from './owner-outcome-mapping.ts';
import { productCursorKey } from './product-cursor.ts';
import { assortmentCredential, ownerCall, ownerRequest, readVisibleProduct } from './visible-product.ts';

export const contentsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.contents',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/**
 * Content reads of a storefront client are answered for the Tenant context only (D23-G16), and Content's machine read
 * forbids a Legal Entity, so the credential is Tenant-scoped and the context is always `{}`.
 */
const contentCredential = (channel: StorefrontChannelRequestContext) => channel.delegate('content', 'tenant');
const TENANT_CONTEXT = {} as const;

/** A Content request this edge cannot state is Content being unavailable, never an empty answer. */
const contentRequest = <A, I>(channel: StorefrontChannelRequestContext, schema: Schema.Codec<A, I>, input: I) =>
  Schema.decodeEffect(schema)(input).pipe(
    Effect.catchTag('SchemaError', () => channel.refuse({ code: 'CONTENT_UNAVAILABLE' })),
  );

const isProductId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));

const decideBatch = Effect.fnUntraced(function* decideBatch(
  channel: StorefrontChannelRequestContext,
  marketId: string | undefined,
  batch: readonly string[],
) {
  const payload = yield* ownerRequest(
    channel,
    StorefrontProductListingRequestSchema,
    marketId === undefined ? { productIds: batch } : { marketId, productIds: batch },
  );
  const [credential, options] = ownerCall(yield* assortmentCredential(channel));
  const answer = yield* callStorefrontOwner(
    channel,
    executeStorefrontProductListingWithAuthorization(payload, credential, channel.correlationId, options),
    mapAssortmentReadFailure,
  );
  if (answer.outcome !== 'EVALUATED') {
    return yield* channel.refuse(productVisibilityRefusals[answer.outcome]);
  }
  return answer.disclosableProductIds;
});

/**
 * Which of the named Products the storefront's public visibility shows, asked of Assortment in batches within a fixed
 * budget. A Product Assortment omits, or one beyond the budget, is not shown.
 */
const decideProducts = Effect.fnUntraced(function* decideProducts(
  channel: StorefrontChannelRequestContext,
  marketId: string | undefined,
  productIds: Iterable<string>,
) {
  const candidates = [...new Set(productIds)]
    .filter(isProductId)
    .slice(0, CONTENT_VISIBILITY_BATCH_SIZE * CONTENT_VISIBILITY_BATCH_BUDGET);
  // One batch after another: each counts against the route's owner budget, and the first refusal ends the route.
  const decided = yield* Effect.forEach(
    EffectArray.chunksOf(candidates, CONTENT_VISIBILITY_BATCH_SIZE),
    (batch) => decideBatch(channel, marketId, batch),
    { concurrency: 1 },
  );
  return new Set<string>(decided.flat());
});

/** A list or a feed names no Product of a route, so it shows a Variant never and a Product as Assortment decides. */
const shownProducts = (decided: ReadonlySet<string>): ShownCatalog => ({
  product: (productId) => decided.has(productId),
  variant: () => false,
});

const catalogRef = (channel: StorefrontChannelRequestContext, resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId: channel.tenantId,
});

/** The Product a route names, and its Variants as Catalog answered them. */
interface RouteProduct {
  readonly marketId: string;
  readonly productId: string;
  readonly variantIds: ReadonlySet<string>;
}

/** One published text of one use, with every unit about a Product or Variant the storefront does not show withheld. */
const readText = Effect.fnUntraced(function* readText(
  channel: StorefrontChannelRequestContext,
  query: StorefrontContentReadQuery,
  use: PublishedContentRequest['use'] | { readonly subject?: object; readonly useKey: string },
  product?: RouteProduct,
) {
  const { contentId } = query;
  const expectedContentRef =
    contentId === undefined
      ? undefined
      : {
          moduleId: 'commerce.content',
          resourceId: contentId,
          resourceType: 'commerce.content.content',
          tenantId: channel.tenantId,
        };
  const payload = yield* contentRequest(
    channel,
    PublishedContentRequestSchema,
    withField({ context: TENANT_CONTEXT, language: query.language, use }, 'expectedContentRef', expectedContentRef),
  );
  const [credential, options] = ownerCall(yield* contentCredential(channel));
  const answer = yield* callStorefrontOwner(
    channel,
    executePublishedContentWithAuthorization(payload, credential, channel.correlationId, options),
    mapContentReadFailure('published'),
  );
  if (answer.outcome !== 'PUBLISHED') {
    return yield* channel.refuse(contentOutcomeRefusals[answer.outcome]);
  }
  const { productIds } = namedCatalog(answer);
  const decided = yield* decideProducts(
    channel,
    product?.marketId ?? query.marketId,
    [...productIds].filter((productId) => productId !== product?.productId),
  );
  const shown: ShownCatalog = {
    product: (productId) => productId === product?.productId || decided.has(productId),
    variant: (variantId) => product?.variantIds.has(variantId) ?? false,
  };
  return yield* Option.match(projectContent(answer, shown), {
    onNone: () => channel.refuse(contentOutcomeRefusals.NOT_FOUND),
    onSome: (content): Effect.Effect<StorefrontContent> => Effect.succeed(content),
  });
});

/** The Product of the path, only when the storefront's public visibility shows it. */
const routeProduct = Effect.fnUntraced(function* routeProduct(
  channel: StorefrontChannelRequestContext,
  query: StorefrontContentReadQuery,
  productId: string,
) {
  const visible = yield* readVisibleProduct(
    channel,
    withField({ locale: query.language, productId }, 'marketId', query.marketId),
  );
  return {
    marketId: visible.marketId,
    productId,
    variantIds: new Set(visible.product.variants.map(({ variantId }) => String(variantId))),
  } satisfies RouteProduct;
});

export const answerRead = Effect.fn('ContentsIngress.read')(function* read(
  { params, query }: { readonly params: { readonly useKey: string }; readonly query: StorefrontContentReadQuery },
  channel: StorefrontChannelRequestContext,
) {
  return yield* readText(channel, query, { useKey: params.useKey });
});

export const answerProductRead = Effect.fn('ContentsIngress.productRead')(function* productRead(
  {
    params,
    query,
  }: {
    readonly params: { readonly productId: string; readonly useKey: string };
    readonly query: StorefrontContentReadQuery;
  },
  channel: StorefrontChannelRequestContext,
) {
  const product = yield* routeProduct(channel, query, params.productId);
  const subject = catalogRef(channel, 'commerce.catalog.product', params.productId);
  return yield* readText(channel, query, { subject, useKey: params.useKey }, product);
});

export const answerVariantRead = Effect.fn('ContentsIngress.variantRead')(function* variantRead(
  {
    params,
    query,
  }: {
    readonly params: { readonly productId: string; readonly useKey: string; readonly variantId: string };
    readonly query: StorefrontContentReadQuery;
  },
  channel: StorefrontChannelRequestContext,
) {
  const product = yield* routeProduct(channel, query, params.productId);
  // A Variant Catalog did not name for this Product is not confirmed or denied.
  if (!product.variantIds.has(params.variantId)) {
    return yield* channel.refuse(productVisibilityRefusals.NOT_DISCLOSABLE);
  }
  const subject = catalogRef(channel, 'commerce.catalog.variant', params.variantId);
  return yield* readText(channel, query, { subject, useKey: params.useKey }, product);
});

const projectEntry = (entry: PublishedContentSetEntry, shown: ShownCatalog): readonly StorefrontContentEntry[] => {
  const { subject } = entry.use;
  if (!subjectShown(subject, shown)) {
    return [];
  }
  const key = withField(
    { language: entry.language, useKey: entry.use.useKey },
    'subject',
    subject === undefined ? undefined : publicSubject(subject),
  );
  if (entry.outcome === 'PUBLISHED') {
    return [
      {
        ...key,
        contentId: entry.contentId,
        dependencies: {
          ...entry.dependencies,
          linkedTargets: shownLinkedTargets(entry.dependencies.linkedTargets, shown),
        },
        outcome: entry.outcome,
        revisionId: entry.revisionId,
        variantId: entry.variantId,
      },
    ];
  }
  if (entry.outcome === 'SELECTED_NOT_PUBLISHED' || entry.outcome === 'SELECTED_WITHDRAWN') {
    return [{ ...key, contentId: entry.contentId, outcome: entry.outcome, variantId: entry.variantId }];
  }
  return [{ ...key, outcome: entry.outcome }];
};

export const answerList = Effect.fn('ContentsIngress.list')(function* list(
  { query }: { readonly query: StorefrontContentListQuery },
  channel: StorefrontChannelRequestContext,
) {
  // Without the key no page could be continued without exposing its position, so the route answers nothing.
  const key = yield* productCursorKey.pipe(
    Effect.catch((error) =>
      Effect.logError('The storefront cursor key is unusable', { failure: error._tag }).pipe(
        Effect.andThen(channel.refuse({ code: 'CONTENT_UNAVAILABLE' })),
      ),
    ),
  );
  const binding: ContentCursorBinding = {
    language: query.language ?? null,
    marketSelector: query.marketId ?? null,
    sellingLegalEntityId: channel.sellingLegalEntityId,
    storefrontAppId: channel.storefrontAppId,
    tenantId: channel.tenantId,
    useKey: query.useKey ?? null,
  };
  const position =
    query.cursor === undefined
      ? undefined
      : yield* openContentCursor(key, binding, query.cursor).pipe(
          Effect.catchTag('ContentCursorRefused', () => channel.refuse({ code: 'REQUEST_INVALID' })),
        );
  const page = { context: TENANT_CONTEXT, limit: query.limit ?? STOREFRONT_CONTENT_PAGE_MAXIMUM };
  const filtered = withField(withField(page, 'language', query.language), 'useKey', query.useKey);
  const payload = yield* contentRequest(
    channel,
    PublishedContentSetRequestSchema,
    withField(filtered, 'cursor', position),
  );
  const [credential, options] = ownerCall(yield* contentCredential(channel));
  const answer = yield* callStorefrontOwner(
    channel,
    executePublishedContentSetWithAuthorization(payload, credential, channel.correlationId, options),
    mapContentReadFailure('set'),
  );
  const decided = yield* decideProducts(
    channel,
    query.marketId,
    answer.entries.flatMap((entry) => [...namedCatalog(entry).productIds]),
  );
  const shown = shownProducts(decided);
  const nextCursor =
    answer.nextCursor === undefined ? undefined : yield* sealContentCursor(key, binding, answer.nextCursor);
  const contentPage: StorefrontContentPage = withField(
    {
      changePosition: answer.changePosition,
      complete: answer.completeness !== undefined,
      entries: answer.entries.flatMap((entry) => projectEntry(entry, shown)),
    },
    'nextCursor',
    nextCursor,
  );
  return contentPage;
});

const projectChange = (change: ContentChangeEntry, shown: ShownCatalog): readonly StorefrontContentChange[] => {
  if (change.kind === 'EXTERNAL_DOMAIN_CHANGED') {
    return [{ changePosition: change.changePosition, hostKey: change.hostKey, kind: change.kind }];
  }
  if (change.kind !== 'SELECTION_CHANGED') {
    const { changePosition, contentId, kind, revisionId, variantId } = change;
    return [{ changePosition, contentId, kind, revisionId, variantId }];
  }
  const { subject } = change.use;
  if (!subjectShown(subject, shown)) {
    return [];
  }
  const selection = {
    changePosition: change.changePosition,
    kind: change.kind,
    language: change.language,
    useKey: change.use.useKey,
  };
  const withContent = withField(selection, 'contentId', change.contentId);
  const withPrevious = withField(withContent, 'previousVariantId', change.previousVariantId);
  const withSubject = withField(withPrevious, 'subject', subject === undefined ? undefined : publicSubject(subject));
  const projected: StorefrontContentChange = withField(withSubject, 'variantId', change.variantId);
  return [projected];
};

export const answerChanges = Effect.fn('ContentsIngress.changes')(function* changes(
  { query }: { readonly query: StorefrontContentChangesQuery },
  channel: StorefrontChannelRequestContext,
) {
  const payload = yield* contentRequest(channel, ContentChangesRequestSchema, {
    after: query.after,
    context: TENANT_CONTEXT,
    limit: query.limit ?? STOREFRONT_CONTENT_PAGE_MAXIMUM,
  });
  const [credential, options] = ownerCall(yield* contentCredential(channel));
  const answer = yield* callStorefrontOwner(
    channel,
    executeContentChangesWithAuthorization(payload, credential, channel.correlationId, options),
    mapContentReadFailure('changes'),
  );
  const decided = yield* decideProducts(
    channel,
    query.marketId,
    answer.changes.flatMap((change) =>
      change.kind === 'SELECTION_CHANGED' ? [...namedCatalog(change.use).productIds] : [],
    ),
  );
  const shown = shownProducts(decided);
  return {
    changes: answer.changes.flatMap((change) => projectChange(change, shown)),
    complete: answer.complete,
    nextPosition: answer.nextPosition,
  } satisfies StorefrontContentChangesPage;
});

// Recheck the actual storefront projection: an image in a withheld product unit is not public.
const answerArticleImage = Effect.fn('ContentsIngress.articleImage')(function* image(
  { query }: { query: ArticleImageQuery },
  channel: StorefrontChannelRequestContext,
) {
  const { assetId, language, rendition, revisionId, useKey, variantId } = query;
  const article = yield* readText(channel, { language }, { useKey });
  const path = `/obrazky/clanky/${useKey}/${language}/${variantId}/${revisionId}/${assetId}/full`;
  const visible =
    article.coverImage?.path === path ||
    article.ogImage?.path === path ||
    article.blocks.some((block) => block.type === 'mediaPlacement' && block.image?.path === path);
  if (
    !isEditorialKind(article.kind) ||
    article.variantId !== variantId ||
    article.revisionId !== revisionId ||
    !visible
  ) {
    return yield* channel.refuse(contentOutcomeRefusals.NOT_FOUND);
  }
  const [credential, options] = ownerCall(yield* contentCredential(channel));
  return yield* callStorefrontOwner(
    channel,
    executeArticleImageWithAuthorization(
      { assetId, rendition, revisionId, useKey, variantId },
      credential,
      channel.correlationId,
      options,
    ),
    mapContentReadFailure('published'),
  );
});

export const contentsChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'contents', (handlers) =>
  handlers
    .handle('article-image', publicRead({ channels: ['B2C'], routeKey: 'contents.article-image' }, answerArticleImage))
    .handle('read', publicRead({ channels: ['B2C'], routeKey: 'contents.read' }, answerRead))
    .handle('product-read', publicRead({ channels: ['B2C'], routeKey: 'contents.product-read' }, answerProductRead))
    .handle('variant-read', publicRead({ channels: ['B2C'], routeKey: 'contents.variant-read' }, answerVariantRead))
    .handle('list', publicRead({ channels: ['B2C'], routeKey: 'contents.list' }, answerList))
    .handle('changes', publicRead({ channels: ['B2C'], routeKey: 'contents.changes' }, answerChanges)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(contentsChannelEntrypoint)), Layer.provide(Aead.layerWebCrypto));
