import { StorefrontPublicRecordsRequestSchema } from '@app/merchandise-storefront-contracts/storefront-records';
import { readStorefrontRecords } from '../ingress/storefront-merchandise-ingress.ts';
import { StorefrontProductListingRequestSchema } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { executeStorefrontProductListingWithAuthorization } from '@app/assortment-storefront-contracts/storefront-product-listing/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { StorefrontProblemSchema } from '@app/commerce-storefront-api-contracts/problems';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts/problems';
import {
  STOREFRONT_CONTENT_PAGE_MAXIMUM,
  StorefrontContentScopeSchema,
} from '@app/commerce-storefront-api-contracts/contents';
import type {
  ArticleImageQuery,
  StorefrontContentChangesQuery,
  StorefrontContentScope,
  StorefrontContentListQuery,
  StorefrontContentReadQuery,
} from '@app/commerce-storefront-api-contracts/contents';
import type {
  StorefrontContentChange,
  StorefrontContentChangesPage,
  StorefrontContentEntry,
  StorefrontContentPage,
  StorefrontContent,
} from '@app/commerce-storefront-api-contracts/product-content';
import { executeArticleImageWithAuthorization } from '@app/content-contracts/article-image/client';
import { isEditorialKind } from '@app/content-contracts/content';
import { ContentChangesRequestSchema } from '@app/content-contracts/content-changes';
import type { ContentChangeEntry } from '@app/content-contracts/content-changes';
import { executeContentChangesWithAuthorization } from '@app/content-contracts/content-changes/client';
import { PublishedContentRequestSchema } from '@app/content-contracts/published-content';
import { namedCatalog } from '@app/content-contracts/published-projection';
import type { PublishedContent } from '@app/content-contracts/published-projection';
import { ContentScopeSchema, targetOfContext } from '@app/content-contracts/scope';
import { ProductSubjectSchema } from '@app/content-contracts/subject';
import type { PublishedContentRequest } from '@app/content-contracts/published-content';
import { executePublishedContentWithAuthorization } from '@app/content-contracts/published-content/client';
import { PublishedContentSetRequestSchema } from '@app/content-contracts/published-content-set';
import type { PublishedContentSetEntry } from '@app/content-contracts/published-content-set';
import { executePublishedContentSetWithAuthorization } from '@app/content-contracts/published-content-set/client';
import { Array as EffectArray, Effect, Option, Predicate, Schema } from 'effect';

import { callStorefrontOwner } from '../ingress/channel-gateway.ts';
import { CONTENT_VISIBILITY_BATCH_BUDGET, CONTENT_VISIBILITY_BATCH_SIZE } from '../ingress/channel-routes.ts';
import { openContentCursor, sealContentCursor } from '../ingress/content-cursor.ts';
import type { ContentCursorBinding, ContentScopeBinding } from '../ingress/content-cursor.ts';
import { contentOutcomeRefusals, mapContentReadFailure } from '../ingress/content-outcome-mapping.ts';
import { contentPositionKey, openContentPosition, sealContentPosition } from '../ingress/content-position.ts';
import { contentCredential, contentTargetOf } from '../ingress/content-scope.ts';
import {
  namesVariant,
  projectContent,
  publicSubject,
  subjectShown,
  shownLinkedTargets,
  withField,
} from '../ingress/content-withholding.ts';
import type { ShownCatalog } from '../ingress/content-withholding.ts';
import { mapAssortmentReadFailure, productVisibilityRefusals } from '../ingress/owner-outcome-mapping.ts';
import { productDestinations } from '../ingress/product-destinations.ts';
import { remainingUntil } from '../ingress/product-price.ts';
import { productCursorKey } from '../ingress/product-cursor.ts';
import { assortmentCredential, ownerCall, ownerRequest, readVisibleProduct } from '../ingress/visible-product.ts';

/*
 * A Content read is answered for one scope (#2231): the Tenant's, which is what a request without `contentScope` has
 * always been, or the Channel's or the Storefront's own. `content-scope.ts` derives Content's context and the
 * delegation it needs from the kind and the verified request, never from anything the client sent.
 */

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
  // These demo storefronts publish Merchandise records, not Assortment listings. Select the owner
  // from the authenticated application, never by retrying a refused visibility decision.
  const { storefrontAppId } = channel;
  if (storefrontAppId === 'akros-storefront' || storefrontAppId === 'sroubshop-storefront') {
    const storefrontCatalog = withField(
      {
        fields: 'card' as const,
        includeCategories: false,
        pageSize: batch.length,
        productIds: batch,
        storefrontAppId,
      },
      'marketId',
      marketId,
    );
    const request = yield* ownerRequest(channel, StorefrontPublicRecordsRequestSchema, {
      view: { storefront: true, storefrontCatalog },
    });
    const { products } = yield* readStorefrontRecords(channel, request);
    const published = new Set<string>(products.map(({ id }) => id));
    return batch.filter((id) => published.has(id));
  }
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
 * Which of the named Products the storefront's public visibility shows, asked of its owner in batches within a fixed
 * budget. A Product the owner omits, or one beyond the budget, is not shown.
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

/**
 * A list or a feed names no Product of a route, so it shows a Variant never (no owner states a Variant's Product) and a
 * Product as Assortment decides. A list that leaves a Variant use out therefore never answers complete.
 */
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

/** The key is unusable, so nothing could be continued without exposing its position: the route answers nothing. */
const keyUnusable = (channel: StorefrontChannelRequestContext) => (error: { readonly _tag: string }) =>
  Effect.logError('The storefront cursor key is unusable', { failure: error._tag }).pipe(
    Effect.andThen(channel.refuse({ code: 'CONTENT_UNAVAILABLE' })),
  );

/**
 * The change positions of one scope: a client's `after` opened into the owner's counter, and the owner's positions
 * sealed for the client. The Tenant scope passes them through untouched. A position of another scope, Channel or
 * Storefront, or one that was never handed out, is `REQUEST_INVALID` before the owner is asked (#2230, R8).
 */
const positionsOf = Effect.fnUntraced(function* positionsOf(
  channel: StorefrontChannelRequestContext,
  binding: ContentScopeBinding,
) {
  if (binding.scope === 'TENANT') {
    return {
      open: (position: number) => Effect.succeed(position),
      seal: (position: number) => Effect.succeed(position),
    };
  }
  const key = yield* contentPositionKey.pipe(Effect.catch(keyUnusable(channel)));
  return {
    open: (position: number) =>
      openContentPosition(key, binding, position).pipe(
        Effect.catchTag('ContentPositionRefused', () => channel.refuse({ code: 'REQUEST_INVALID' })),
      ),
    seal: (position: number) =>
      sealContentPosition(key, binding, position).pipe(
        Effect.catchTag('ContentPositionRefused', () => channel.refuse({ code: 'CONTENT_UNAVAILABLE' })),
      ),
  };
});

const scopeBinding = (
  channel: StorefrontChannelRequestContext,
  scope: StorefrontContentScope,
): ContentScopeBinding => ({
  channel: channel.channel,
  scope,
  sellingLegalEntityId: channel.sellingLegalEntityId,
  storefrontAppId: channel.storefrontAppId,
  tenantId: channel.tenantId,
});

const sameUse = Schema.toEquivalence(PublishedContentRequestSchema.fields.use);
const sameSubject = Schema.toEquivalence(ProductSubjectSchema);
const sameScope = Schema.toEquivalence(ContentScopeSchema);

/** Selection is exact. A Tenant or Channel publication can be selected explicitly at a narrower target. */
const answersUse = (request: PublishedContentRequest, answer: PublishedContent, tenantId: string) => {
  const target = targetOfContext(request.context);
  const { scope } = answer;
  return (
    sameUse(request.use, answer.use) &&
    (request.use.subject === undefined
      ? answer.subject === undefined
      : answer.subject !== undefined && sameSubject(request.use.subject, answer.subject)) &&
    answer.language === request.language &&
    sameScope(target, answer.matchedTarget) &&
    (scope.kind === 'TENANT' ||
      (scope.kind === 'CHANNEL' && scope.channel === request.context.channel) ||
      sameScope(scope, target)) &&
    answer.contentRef.tenantId === tenantId &&
    answer.variantRef.tenantId === tenantId &&
    answer.revisionRef.tenantId === tenantId &&
    (request.expectedContentRef === undefined || answer.contentRef.resourceId === request.expectedContentRef.resourceId)
  );
};

export type RefusedContentContexts = Map<StorefrontContentScope, true>;

/** A page must drop sibling notes in this context. A point read keeps its existing public refusal. */
class ContentContextRefused extends Schema.TaggedError<ContentContextRefused>()('ContentContextRefused', {
  problem: StorefrontProblemSchema,
  scopes: Schema.Array(StorefrontContentScopeSchema),
}) {
  recordIn(refused: RefusedContentContexts) {
    for (const scope of this.scopes) {
      refused.set(scope, true);
    }
  }
}

const permissionFailure =
  (...scopes: StorefrontContentScope[]) =>
  (problem: StorefrontProblem) =>
    problem.code === 'STOREFRONT_NOT_PERMITTED' ? new ContentContextRefused({ problem, scopes }) : problem;

const pointFailure = (refused?: RefusedContentContexts) => (failure: StorefrontProblem | ContentContextRefused) => {
  if (!Predicate.isTagged(failure, 'ContentContextRefused')) {
    return failure;
  }
  if (refused !== undefined) {
    failure.recordIn(refused);
  }
  return failure.problem;
};

/**
 * One published text of one use, with every unit about a Product or Variant the storefront does not show withheld.
 * Content is asked for the public ids of its media, as those of the application the Registry confirmed for this
 * request; no part of that question comes from the client.
 */
const readText = Effect.fnUntraced(function* readText(
  channel: StorefrontChannelRequestContext,
  query: StorefrontContentReadQuery,
  use: PublishedContentRequest['use'] | { readonly subject?: object; readonly useKey: string },
  product?: RouteProduct,
) {
  const { contentId } = query;
  const target = contentTargetOf(channel, query.contentScope);
  const positions = yield* positionsOf(channel, scopeBinding(channel, target.scope));
  const expectedContentRef =
    contentId === undefined
      ? undefined
      : {
          moduleId: 'commerce.content',
          resourceId: contentId,
          resourceType: 'commerce.content.content',
          tenantId: channel.tenantId,
        };
  // Without the application the Registry confirmed, nothing may ask for public ids: an unscoped question would be
  // answered with the Tenant-wide ones (ADR-0038), so the text goes out alone and no image is delivered.
  const base = withField(
    { context: target.context, language: query.language, use },
    'expectedContentRef',
    expectedContentRef,
  );
  const payload = yield* contentRequest(
    channel,
    PublishedContentRequestSchema,
    channel.storefrontApplicationId === undefined
      ? base
      : { ...base, mediaPublicUse: { storefrontApplicationId: channel.storefrontApplicationId } },
  );
  // Shell only sees the delegated identity. Content sees the exact selection context as well.
  const answer = yield* contentCredential(channel, target).pipe(
    Effect.mapError(
      target.delegation === 'tenant' ? permissionFailure('TENANT') : permissionFailure('CHANNEL', 'STOREFRONT'),
    ),
    Effect.flatMap((delegation) => {
      const [credential, options] = ownerCall(delegation);
      return callStorefrontOwner(
        channel,
        executePublishedContentWithAuthorization(payload, credential, channel.correlationId, options),
        mapContentReadFailure('published', target.scope),
      ).pipe(Effect.mapError(permissionFailure(target.scope)));
    }),
  );
  // Without a pin, NOT_FOUND on a registered context means the owner no longer confirms it.
  if (answer.outcome === 'NOT_FOUND' && target.scope !== 'TENANT' && contentId === undefined) {
    return yield* channel
      .refuse(contentOutcomeRefusals.NOT_FOUND)
      .pipe(Effect.mapError((problem) => new ContentContextRefused({ problem, scopes: [target.scope] })));
  }
  if (answer.outcome !== 'PUBLISHED') {
    return yield* channel.refuse(contentOutcomeRefusals[answer.outcome]);
  }
  if (!answersUse(payload, answer, channel.tenantId)) {
    return yield* channel.refuse({ code: 'CONTENT_UNAVAILABLE' });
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
    onSome: (content) =>
      // The position the text was read at is the scope's own, sealed exactly as a list and a feed state it (#2231).
      positions
        .seal(content.changePosition)
        .pipe(Effect.map((changePosition): StorefrontContent => ({ ...content, changePosition }))),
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
  refused?: RefusedContentContexts,
) {
  return yield* readText(channel, query, { useKey: params.useKey }).pipe(Effect.mapError(pointFailure(refused)));
});

/**
 * One linked image of the current publication of an article or page. The storefront's own projection of that
 * publication is read again first: an image in a withheld unit, another revision or another variant is not public.
 */
export const answerArticleImage = Effect.fn('ContentsIngress.articleImage')(function* articleImage(
  { query }: { readonly query: ArticleImageQuery },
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
  const target = contentTargetOf(channel);
  const [credential, options] = ownerCall(yield* contentCredential(channel, target));
  return yield* callStorefrontOwner(
    channel,
    executeArticleImageWithAuthorization(
      { assetId, rendition, revisionId, useKey, variantId },
      credential,
      channel.correlationId,
      options,
    ),
    mapContentReadFailure('published', target.scope),
  );
});

export const readVisibleProductText = Effect.fn('Storefront.visibleProductText')(function* productText(
  channel: StorefrontChannelRequestContext,
  query: StorefrontContentReadQuery,
  product: RouteProduct,
  useKey: string,
) {
  const subject = catalogRef(channel, 'commerce.catalog.product', product.productId);
  return yield* readText(channel, query, { subject, useKey }, product);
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
  refused?: RefusedContentContexts,
) {
  const product = yield* routeProduct(channel, query, params.productId);
  return yield* readVisibleProductText(channel, query, product, params.useKey).pipe(
    Effect.mapError(pointFailure(refused)),
  );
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
  return yield* readText(channel, query, { subject, useKey: params.useKey }, product).pipe(
    Effect.mapError(pointFailure()),
  );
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
        ...withField(key, 'publishedAt', entry.publishedAt),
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
  const target = contentTargetOf(channel, query.contentScope);
  // Without the key no page could be continued without exposing its position, so the route answers nothing.
  const key = yield* productCursorKey.pipe(Effect.catch(keyUnusable(channel)));
  const scoped = scopeBinding(channel, target.scope);
  const positions = yield* positionsOf(channel, scoped);
  const binding: ContentCursorBinding = {
    ...scoped,
    language: query.language ?? null,
    marketSelector: query.marketId ?? null,
    useKey: query.useKey ?? null,
  };
  const opened =
    query.cursor === undefined
      ? undefined
      : yield* openContentCursor(key, binding, query.cursor).pipe(
          Effect.catchTag('ContentCursorRefused', () => channel.refuse({ code: 'REQUEST_INVALID' })),
        );
  const position = opened?.position;
  const page = { context: target.context, limit: query.limit ?? STOREFRONT_CONTENT_PAGE_MAXIMUM };
  const filtered = withField(withField(page, 'language', query.language), 'useKey', query.useKey);
  const payload = yield* contentRequest(
    channel,
    PublishedContentSetRequestSchema,
    withField(filtered, 'cursor', position),
  );
  const [credential, options] = ownerCall(yield* contentCredential(channel, target));
  const answer = yield* callStorefrontOwner(
    channel,
    executePublishedContentSetWithAuthorization(payload, credential, channel.correlationId, options),
    mapContentReadFailure('set', target.scope),
  );
  if (answer.entries.length > page.limit) {
    return yield* channel.refuse({ code: 'CONTENT_UNAVAILABLE' });
  }
  // The subjects come first: only they decide whether an entry is dropped from a page that may claim completeness,
  // and a page has fewer of them than the visibility budget holds.
  const decided = yield* decideProducts(channel, query.marketId, [
    ...answer.entries.flatMap((entry) => [...namedCatalog(entry.use).productIds]),
    ...answer.entries.flatMap((entry) =>
      entry.outcome === 'PUBLISHED' ? [...namedCatalog(entry.dependencies).productIds] : [],
    ),
  ]);
  const shown = shownProducts(decided);
  // A Variant use is left out of every page, because no owner states the Product of a Variant. Such a set is not
  // listed whole, so no page of its traversal says it is: a consumer must not drop the Variant text it holds.
  const undecidedUseLeftOut =
    opened?.undecidedUseLeftOut === true || answer.entries.some((entry) => namesVariant(entry.use.subject));
  const nextCursor =
    answer.nextCursor === undefined
      ? undefined
      : yield* sealContentCursor(key, binding, { position: answer.nextCursor, undecidedUseLeftOut });
  const contentPage: StorefrontContentPage = withField(
    {
      changePosition: yield* positions.seal(answer.changePosition),
      complete: answer.completeness !== undefined && !undecidedUseLeftOut,
      entries: answer.entries.flatMap((entry) => projectEntry(entry, shown)),
    },
    'nextCursor',
    nextCursor,
  );
  return contentPage;
});

/** One change as ids and keys only, at the position the storefront may keep for its scope. */
const projectChange = (
  change: ContentChangeEntry,
  changePosition: number,
  shown: ShownCatalog,
): readonly StorefrontContentChange[] => {
  if (change.kind === 'EXTERNAL_DOMAIN_CHANGED') {
    return [{ changePosition, hostKey: change.hostKey, kind: change.kind }];
  }
  if (change.kind !== 'SELECTION_CHANGED') {
    const { contentId, kind, revisionId, variantId } = change;
    return [{ changePosition, contentId, kind, revisionId, variantId }];
  }
  const { subject } = change.use;
  if (!subjectShown(subject, shown)) {
    return [];
  }
  const selection = {
    changePosition,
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
  const target = contentTargetOf(channel, query.contentScope);
  const positions = yield* positionsOf(channel, scopeBinding(channel, target.scope));
  const limit = query.limit ?? STOREFRONT_CONTENT_PAGE_MAXIMUM;
  const payload = yield* contentRequest(channel, ContentChangesRequestSchema, {
    after: yield* positions.open(query.after),
    context: target.context,
    limit,
  });
  const [credential, options] = ownerCall(yield* contentCredential(channel, target));
  const answer = yield* callStorefrontOwner(
    channel,
    executeContentChangesWithAuthorization(payload, credential, channel.correlationId, options),
    mapContentReadFailure('changes', target.scope),
  );
  if (answer.changes.length > limit) {
    return yield* channel.refuse({ code: 'CONTENT_UNAVAILABLE' });
  }
  const decided = yield* decideProducts(
    channel,
    query.marketId,
    answer.changes.flatMap((change) =>
      change.kind === 'SELECTION_CHANGED' ? [...namedCatalog(change.use).productIds] : [],
    ),
  );
  const shown = shownProducts(decided);
  const positioned = yield* Effect.forEach(
    answer.changes,
    (change) => positions.seal(change.changePosition).pipe(Effect.map((position) => [change, position] as const)),
    { concurrency: 1 },
  );
  return {
    changes: positioned.flatMap(([change, position]) => projectChange(change, position, shown)),
    complete: answer.complete,
    nextPosition: yield* positions.seal(answer.nextPosition),
  } satisfies StorefrontContentChangesPage;
});

export const withContentLinks = Effect.fn('Storefront.contentLinks')(function* contentLinks(
  texts: readonly StorefrontContent[],
  channel: StorefrontChannelRequestContext,
  expectedRevision?: number,
  finishBy?: number,
) {
  const [first] = texts;
  const references = texts.map((content) => namedCatalog(content.blocks).productIds);
  const ids = [...new Set(references.flatMap((set) => [...set]))].slice(0, 16);
  if (first === undefined || ids.length === 0) {
    return texts;
  }
  const remaining = finishBy === undefined ? undefined : yield* remainingUntil(finishBy);
  if (remaining === 0) {
    return texts;
  }
  const links = productDestinations(channel, { language: first.language }, ids, expectedRevision);
  const destinations =
    remaining === undefined
      ? yield* links
      : yield* links.pipe(Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.succeed([]) }));
  return texts.map((content, index) => ({
    ...content,
    destinations: destinations.filter(({ productId }) => references[index]?.has(productId) === true),
  }));
});

export const withProductLinks = Effect.fn('Storefront.linkText')(function* linkText(
  content: StorefrontContent,
  channel: StorefrontChannelRequestContext,
  expectedRevision?: number,
) {
  const [linkedText] = yield* withContentLinks([content], channel, expectedRevision);
  return linkedText ?? content;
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

export const readLinkedVariantContent = linked(answerVariantRead);
