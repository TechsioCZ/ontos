import { StorefrontProductListingRequestSchema } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { executeStorefrontProductListingWithAuthorization } from '@app/assortment-storefront-contracts/storefront-product-listing/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { STOREFRONT_PRODUCT_VARIANT_MAXIMUM } from '@app/commerce-storefront-api-contracts/products';
import { StorefrontProductFactsSchema } from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import type {
  StorefrontProductFacts,
  StorefrontProductFactsQuestion,
} from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { Effect, Option, Record, Schema } from 'effect';
import { callStorefrontOwner } from './channel-gateway.ts';
import { ownerJson, ownerReadCause } from './owner-json.ts';
import { mapAssortmentReadFailure, productVisibilityRefusals } from './owner-outcome-mapping.ts';
import { productDestinations } from './product-destinations.ts';
import { assortmentCredential, ownerCall, ownerRequest } from './visible-product.ts';

const unavailable = { code: 'PRODUCT_DATA_UNAVAILABLE' } as const;
const uuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const ref = Schema.Struct({
  resourceId: Schema.toEncoded(uuid.pipe(Schema.brand('ResourceId'))),
  tenantId: Schema.toEncoded(uuid.pipe(Schema.brand('TenantId'))),
});
const localized = Schema.Union([
  Schema.Struct({
    description: Schema.optionalKey(Schema.String),
    kind: Schema.Literal('PRESENT'),
    locale: Schema.String,
    name: Schema.NonEmptyString,
  }),
  Schema.Struct({ kind: Schema.Literal('MISSING_TRANSLATION'), requestedLocale: Schema.String }),
]);
// Never decode the staff SKU, raw options, creation name, category names or edit revisions into a public answer.
const pageItem = Schema.Struct({
  catalogReady: Schema.Boolean,
  categories: Schema.Array(Schema.Struct({ categoryRef: ref })),
  lifecycle: Schema.Literal('ACTIVE'),
  localized,
  media: Schema.Array(
    Schema.Struct({
      assignment: Schema.Struct({
        resourceRef: Schema.Struct({
          ...ref.fields,
          moduleId: Schema.toEncoded(Schema.String.pipe(Schema.brand('ModuleId'))),
          resourceType: Schema.String,
        }),
        target: Schema.Struct({ ...ref.fields, resourceType: Schema.Literal('commerce.catalog.product') }),
      }),
    }),
  ),
  productRef: ref,
  variants: Schema.Array(
    Schema.Struct({
      displayDescription: Schema.optionalKey(Schema.NonEmptyString),
      displaySku: Schema.optionalKey(Schema.NonEmptyString),
      lifecycle: Schema.Literals(['ACTIVE', 'RETIRED', 'WORK_IN_PROGRESS']),
      localized,
      unit: Schema.optionalKey(
        Schema.Struct({
          label: Schema.NonEmptyString,
          unitId: Schema.toEncoded(uuid.pipe(Schema.brand('ProductUnitId'))),
        }),
      ),
      variantRef: ref,
    }),
  ),
});
const pageSchema = Schema.Struct({
  branches: StorefrontProductFactsSchema.fields.categories,
  count: Schema.Int,
  items: Schema.Array(pageItem),
});
type ProjectedProduct = StorefrontProductFacts['items'][number];
const sameLocale = (text: typeof localized.Type, locale: string) =>
  (text.kind === 'PRESENT' ? text.locale : text.requestedLocale) === locale;

export const includePaths = (
  categories: ReadonlyMap<string, StorefrontProductFacts['categories'][number]>,
  ids: readonly string[],
  include: Map<string, 'visiting' | 'complete'>,
) => {
  for (const id of ids) {
    let parent: string | undefined = id;
    const path: string[] = [];
    while (parent !== undefined && include.get(parent) !== 'complete') {
      const node = categories.get(parent);
      if (node === undefined || include.has(parent)) {
        return false;
      }
      include.set(parent, 'visiting');
      path.push(parent);
      parent = node.parentId;
    }
    for (const visited of path) {
      include.set(visited, 'complete');
    }
  }
  return true;
};

const projectVariants = Effect.fnUntraced(function* projectVariants(
  row: typeof pageItem.Type,
  locale: string,
  channel: StorefrontChannelRequestContext,
) {
  const { tenantId } = channel;
  const variants: ProjectedProduct['variants'][number][] = [];
  for (const variant of row.variants) {
    if (variant.lifecycle !== 'ACTIVE') {
      continue;
    }
    const variantId = variant.variantRef.resourceId;
    if (variant.variantRef.tenantId !== tenantId || !sameLocale(variant.localized, locale)) {
      return yield* channel.refuse(unavailable);
    }
    const projected: ProjectedProduct['variants'][number] = { variantId };
    if (variant.localized.kind === 'PRESENT') {
      Object.assign(projected, { name: variant.localized.name });
    }
    if (variant.displayDescription !== undefined) {
      Object.assign(projected, { description: variant.displayDescription });
    }
    if (variant.displaySku !== undefined) {
      Object.assign(projected, { sku: variant.displaySku });
    }
    if (variant.unit !== undefined) {
      Object.assign(projected, { unit: variant.unit });
    }
    variants.push(projected);
  }
  if (variants.length === 0 || variants.length > STOREFRONT_PRODUCT_VARIANT_MAXIMUM) {
    return yield* channel.refuse(unavailable);
  }
  return variants;
});
const projectPage = Effect.fnUntraced(function* projectPage(
  channel: StorefrontChannelRequestContext,
  { branches, count, items }: typeof pageSchema.Type,
  ids: readonly string[],
  locale: string,
) {
  const categories = new Map(branches.map((node) => [node.categoryId, node]));
  const include = new Map<string, 'visiting' | 'complete'>();
  const pending = new Set(ids);
  const products = new Map<string, ProjectedProduct>();
  const { tenantId } = channel;
  if (count !== items.length || categories.size !== branches.length) {
    return yield* channel.refuse(unavailable);
  }
  yield* Effect.forEach(
    items,
    Effect.fnUntraced(function* project(row: typeof pageItem.Type) {
      const productId = row.productRef.resourceId;
      if (!pending.delete(productId) || row.productRef.tenantId !== tenantId || !sameLocale(row.localized, locale)) {
        return yield* channel.refuse(unavailable);
      }
      if (!row.catalogReady || row.localized.kind !== 'PRESENT') {
        return yield* Effect.void;
      }
      if (row.categories.some(({ categoryRef }) => categoryRef.tenantId !== tenantId)) {
        return yield* channel.refuse(unavailable);
      }
      const categoryIds = row.categories.flatMap(({ categoryRef: { resourceId } }) =>
        categories.has(resourceId) ? [resourceId] : [],
      );
      if (!includePaths(categories, categoryIds, include)) {
        return yield* channel.refuse(unavailable);
      }
      const imageAssetIds = row.media.flatMap(({ assignment: { resourceRef, target } }) =>
        target.resourceId === productId &&
        target.tenantId === tenantId &&
        resourceRef.tenantId === tenantId &&
        resourceRef.moduleId === 'core.media' &&
        resourceRef.resourceType === 'core.media.asset'
          ? [resourceRef.resourceId]
          : [],
      );
      const variants = yield* projectVariants(row, locale, channel);
      const { description, name } = row.localized;
      products.set(productId, {
        categoryIds,
        ...Record.getSomes({ description: Option.fromNullishOr(description) }),
        imageAssetIds,
        name,
        productId,
        variants,
      });
      return yield* Effect.void;
    }),
    { concurrency: 1, discard: true },
  );
  const variantIds = [...products.values()].flatMap(({ variants }) => variants.map(({ variantId }) => variantId));
  if (new Set(variantIds).size !== variantIds.length) {
    return yield* channel.refuse(unavailable);
  }
  return {
    categories: branches.filter((node) => include.has(node.categoryId)),
    items: ids.flatMap((id) => {
      const product = products.get(id);
      return product === undefined ? [] : [product];
    }),
  };
});

/** A batch is an intersection, never a request for the staff catalog or an unverified list of ids. */
export const readDisclosedProducts = Effect.fn('StorefrontCatalog.disclosedProducts')(function* disclosedProducts(
  { locale, marketId, productIds }: StorefrontProductFactsQuestion,
  channel: StorefrontChannelRequestContext,
) {
  const request = yield* ownerRequest(channel, StorefrontProductListingRequestSchema, { marketId, productIds });
  const [credential, options] = ownerCall(yield* assortmentCredential(channel));
  const decision = yield* callStorefrontOwner(
    channel,
    executeStorefrontProductListingWithAuthorization(request, credential, channel.correlationId, options),
    mapAssortmentReadFailure,
  );
  if (decision.outcome !== 'EVALUATED') {
    return yield* channel.refuse(productVisibilityRefusals[decision.outcome]);
  }
  const visible = new Set<string>(decision.disclosableProductIds);
  const ids = productIds.filter((asked) => visible.has(asked));
  if (
    decision.channel !== channel.channel ||
    decision.marketId !== marketId ||
    ids.length !== decision.disclosableProductIds.length
  ) {
    return yield* channel.refuse({ code: 'ASSORTMENT_VERIFICATION_UNAVAILABLE' });
  }
  if (ids.length === 0) {
    return { categories: [], items: [], locale, marketId };
  }
  const page = yield* callStorefrontOwner(
    channel,
    ownerJson(channel, {
      answer: pageSchema,
      body: { lifecycles: ['ACTIVE'], limit: ids.length, locale, offset: 0, productIds: ids },
      method: 'POST',
      owner: 'catalog',
      path: '/reads/product-page',
    }),
    ownerReadCause({ code: 'STOREFRONT_NOT_PERMITTED' }, unavailable),
  );
  return { ...(yield* projectPage(channel, page, ids, locale)), locale, marketId };
});

export const readCatalogProductFacts = Effect.fn('StorefrontCatalog.productFacts')(function* readFacts(
  { payload }: { readonly payload: StorefrontProductFactsQuestion },
  channel: StorefrontChannelRequestContext,
) {
  const page = yield* readDisclosedProducts(payload, channel);
  const links = yield* productDestinations(
    channel,
    { locale: payload.locale },
    page.items.map(({ productId }) => productId),
  );
  const urls = new Map(links.map((link) => [link.productId, link.url]));
  return {
    ...page,
    items: page.items.map((product) => {
      const url = urls.get(product.productId);
      return url === undefined ? product : { ...product, url };
    }),
  };
});
