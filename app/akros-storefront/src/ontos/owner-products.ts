import "server-only";
import { LocalizedProductResponseSchema } from "@app/commerce-storefront-api-contracts/host-bindings";
import {
  StorefrontProductsListQuerySchema,
  StorefrontProductsListResponseSchema,
} from "@app/commerce-storefront-api-contracts/products";
import type { StorefrontProductsDetailResponse } from "@app/commerce-storefront-api-contracts/products";
import {
  StorefrontProductSearchRequestSchema,
  StorefrontProductSearchResponseSchema,
} from "@app/commerce-storefront-api-contracts/search";
import type {
  StorefrontSearchExactTarget,
  StorefrontSearchFilters,
} from "@app/commerce-storefront-api-contracts/search";
import {
  STOREFRONT_PRODUCT_FACTS_MAXIMUM,
  StorefrontProductFactsQuestionSchema,
  StorefrontProductFactsSchema,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import type { StorefrontProductFacts } from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { isOperationError } from "@ontos/storefront-runtime";
import { Array as Arr, Effect, Predicate, Schema } from "effect";
import type {
  CatalogCategory,
  CatalogParameter,
  CatalogProduct,
  CatalogProductVariant,
} from "./catalog-types";
import { requestChannel } from "./channel";
import { getConfig } from "./config";
import { OntosError, storefrontRead } from "./gateway";
import type { OperationOptions } from "./gateway";
import type { StorefrontMarketEntry } from "./market";
import { localizeHref } from "./market-locale";

export type OwnerProductMarket = Pick<
  StorefrontMarketEntry,
  "formatLocale" | "locale" | "marketId"
>;
export type OwnerCategory = Pick<CatalogCategory, "id" | "name" | "parentId" | "hasChildren">;
export type OwnerProductVariant = Pick<CatalogProductVariant, "id" | "description" | "parameters"> &
  Partial<Pick<CatalogProductVariant, "sku" | "unit" | "label">> & {
    readonly catalogVariantId: string;
    readonly productId: string;
    readonly unitId?: string;
    readonly variantId: string;
  };
export type OwnerProduct = Pick<
  CatalogProduct,
  "id" | "name" | "catalogVariantId" | "additionalImageSrcs" | "secondaryImageSrc"
> &
  Partial<
    Pick<
      CatalogProduct,
      | "categoryId"
      | "imageSrc"
      | "imageAlt"
      | "description"
      | "sku"
      | "unit"
      | "slug"
      | "alternateSlugs"
    >
  > & {
    readonly catalogProductId: string;
    readonly categoryIds: readonly string[];
    readonly detail: {
      readonly descriptionParagraphs: string[];
      readonly variants: OwnerProductVariant[];
    };
    readonly exactTarget?: StorefrontSearchExactTarget;
  };
export interface OwnerProducts {
  /** Only the disclosed paths of this set, not a census of the tenant's categories. */
  readonly categories: OwnerCategory[];
  readonly nextCursor?: string;
  readonly products: OwnerProduct[];
}
export interface OwnerProductQuery extends Pick<
  StorefrontSearchFilters,
  "attributes" | "brandIds" | "categoryIds"
> {
  readonly cursor?: string;
  readonly limit?: number;
  readonly query?: string;
  readonly sort?: "TITLE_ASC" | "TITLE_DESC" | "RELEVANCE";
}

const invalid = () => new OntosError("Invalid Catalog product answer", 502, "invalid_product");
export const ownerReadFailure = (cause: unknown) =>
  isOperationError(cause) || OntosError.is(cause) ? cause : invalid();
export const requireRetail = () =>
  Effect.tryPromise({ catch: ownerReadFailure, try: requestChannel }).pipe(
    Effect.filterOrFail(
      (channel) => channel === "B2C",
      () => new OntosError("Public product reads require B2C", 403, "wrong_channel"),
    ),
    Effect.asVoid,
  );
export const ownerReadOperation = (options: OperationOptions, signal: AbortSignal) => ({
  operation: options.operation,
  signal: options.signal === undefined ? signal : AbortSignal.any([signal, options.signal]),
});
const slugOf = (path: string | undefined, language: string) => {
  const slug = path?.split("/").at(-1);
  return slug !== undefined &&
    /^[a-z0-9-]+$/u.test(slug) &&
    path === localizeHref(`/produkt/${slug}`, language)
    ? slug
    : undefined;
};

const productOf = (
  item: StorefrontProductFacts["items"][number],
  language: string,
): OwnerProduct => {
  const { categoryIds, description, name, productId } = item;
  const slug = slugOf(item.url === undefined ? undefined : URL.parse(item.url)?.pathname, language);
  const [imageSrc, ...additionalImageSrcs] = item.imageAssetIds.map(
    (id) => `/novinky-z-erp/obrazky/${productId}/${id}`,
  );
  const variants = item.variants.map(
    ({ description: text, name: label, sku, unit, variantId }): OwnerProductVariant => {
      const variant: OwnerProductVariant = {
        catalogVariantId: variantId,
        id: variantId,
        parameters: [],
        productId,
        variantId,
      };
      if (label !== undefined) {
        Object.assign(variant, { label });
      }
      if (text !== undefined) {
        Object.assign(variant, { description: text });
      }
      if (sku !== undefined) {
        Object.assign(variant, { sku });
      }
      if (unit !== undefined) {
        Object.assign(variant, { unit: unit.label, unitId: unit.unitId });
      }
      return variant;
    },
  );
  const only = variants.length === 1 ? variants[0] : undefined;
  const descriptionParagraphs =
    description === undefined
      ? []
      : description
          .split(/\n\s*\n/u)
          .map((text) => text.trim())
          .filter(Boolean);
  const product: OwnerProduct = {
    catalogProductId: productId,
    categoryIds,
    detail: { descriptionParagraphs, variants },
    id: productId,
    name,
  };
  if (categoryIds.length === 1) {
    const [categoryId] = categoryIds;
    product.categoryId = categoryId;
  }
  if (description !== undefined) {
    product.description = description;
  }
  if (imageSrc !== undefined) {
    Object.assign(product, {
      additionalImageSrcs,
      imageAlt: name,
      imageSrc,
      secondaryImageSrc: additionalImageSrcs[0],
    });
  }
  if (only !== undefined) {
    Object.assign(product, { catalogVariantId: only.variantId, sku: only.sku, unit: only.unit });
  }
  if (slug !== undefined) {
    product.slug = slug;
  }
  return product;
};

/** A set can span pages. Never join two revisions of the same branch or two Products claiming one Variant. */
export const readOwnerProductsByIds = Effect.fn("akros.readOwnerProductsByIds")(
  function* readOwnerProductsByIds(
    market: OwnerProductMarket,
    ids: readonly string[],
    options: OperationOptions = {},
  ) {
    yield* requireRetail();
    const products = new Map<string, OwnerProduct>();
    const variants = new Set<string>();
    const branches = new Map<string, StorefrontProductFacts["categories"][number]>();
    const parents = new Set<string>();
    const requested = [...new Set(ids)];
    for (const productIds of Arr.chunksOf(requested, STOREFRONT_PRODUCT_FACTS_MAXIMUM)) {
      const question = yield* Schema.decodeUnknownEffect(StorefrontProductFactsQuestionSchema)({
        locale: market.formatLocale,
        marketId: market.marketId,
        productIds,
      });
      const body = yield* Effect.tryPromise({
        catch: ownerReadFailure,
        try: async (signal) =>
          await storefrontRead(
            "/catalog-reads/product-facts",
            question,
            ownerReadOperation(options, signal),
          ),
      });
      const answer = yield* Schema.decodeUnknownEffect(StorefrontProductFactsSchema)(body, {
        onExcessProperty: "error",
      });
      if (answer.marketId !== question.marketId || answer.locale !== question.locale) {
        return yield* Effect.fail(invalid());
      }
      for (const item of answer.items) {
        if (!productIds.includes(item.productId) || products.has(item.productId)) {
          return yield* Effect.fail(invalid());
        }
        for (const { variantId } of item.variants) {
          if (variants.has(variantId)) {
            return yield* Effect.fail(invalid());
          }
          variants.add(variantId);
        }
        products.set(item.productId, productOf(item, market.locale));
      }
      for (const node of answer.categories) {
        const prior = branches.get(node.categoryId);
        if (prior !== undefined && (prior.parentId !== node.parentId || prior.name !== node.name)) {
          return yield* Effect.fail(invalid());
        }
        branches.set(node.categoryId, node);
        if (node.parentId !== undefined) {
          parents.add(node.parentId);
        }
      }
    }
    return {
      categories: [...branches.values()].map(({ categoryId, name, parentId }) => ({
        hasChildren: parents.has(categoryId),
        id: categoryId,
        name,
        parentId: parentId ?? null,
      })),
      products: requested.flatMap((id) => {
        const product = products.get(id);
        return product === undefined ? [] : [product];
      }),
    } satisfies OwnerProducts;
  },
);

const filtersOf = ({ attributes, brandIds, categoryIds }: OwnerProductQuery) => {
  const filters: StorefrontSearchFilters = {};
  if ((categoryIds?.length ?? 0) > 0) {
    Object.assign(filters, { categoryIds });
  }
  if ((attributes?.length ?? 0) > 0) {
    Object.assign(filters, { attributes });
  }
  if ((brandIds?.length ?? 0) > 0) {
    Object.assign(filters, { brandIds });
  }
  return filters;
};

/** Preserve the owner's cursor and ranking. A Guest search is rechecked in the selected Market before disclosure. */
export const readOwnerProducts = Effect.fn("akros.readOwnerProducts")(function* readOwnerProducts(
  market: OwnerProductMarket,
  query: OwnerProductQuery = {},
  options: OperationOptions = {},
) {
  yield* requireRetail();
  const { cursor, limit = STOREFRONT_PRODUCT_FACTS_MAXIMUM, sort } = query;
  const text = query.query?.trim() ?? "";
  const locale = market.formatLocale;
  const filters = filtersOf(query);
  const filtered = Object.keys(filters).length > 0;
  if (text === "" && !filtered) {
    if (sort !== undefined) {
      return yield* Effect.fail(
        new OntosError("A ranked search needs a query or filter", 400, "invalid_sort"),
      );
    }
    const selectors = {
      limit: String(limit),
      locale,
      marketId: market.marketId,
    };
    if (cursor !== undefined) {
      Object.assign(selectors, { cursor });
    }
    yield* Schema.decodeUnknownEffect(StorefrontProductsListQuerySchema)(selectors);
    const body = yield* Effect.tryPromise({
      catch: ownerReadFailure,
      try: async (signal) =>
        await storefrontRead(
          `/products?${new URLSearchParams(selectors)}`,
          undefined,
          ownerReadOperation(options, signal),
        ),
    });
    const result = yield* Schema.decodeUnknownEffect(StorefrontProductsListResponseSchema)(body);
    if (result.items.some((item) => item.locale !== locale)) {
      return yield* Effect.fail(invalid());
    }
    const page = yield* readOwnerProductsByIds(
      market,
      result.items.map((item) => item.productId),
      options,
    );
    return { ...page, nextCursor: result.nextCursor };
  }
  const search = { limit, locale };
  if (cursor !== undefined) {
    Object.assign(search, { cursor });
  }
  if (sort !== undefined) {
    Object.assign(search, { sort });
  }
  if (text !== "") {
    Object.assign(search, { query: text });
  }
  if (filtered) {
    Object.assign(search, { filters });
  }
  const question = yield* Schema.decodeUnknownEffect(StorefrontProductSearchRequestSchema)(search);
  const body = yield* Effect.tryPromise({
    catch: ownerReadFailure,
    try: async (signal) =>
      await storefrontRead("/product-searches", question, ownerReadOperation(options, signal)),
  });
  const result = yield* Schema.decodeUnknownEffect(StorefrontProductSearchResponseSchema)(body);
  if (result.state === "empty_query") {
    const empty: OwnerProducts = { categories: [], products: [] };
    return empty;
  }
  const targets = new Map(result.items.map((item) => [item.productId, item.exactTarget]));
  const page = yield* readOwnerProductsByIds(market, [...targets.keys()], options);
  return {
    categories: page.categories,
    nextCursor: result.nextCursor,
    products: page.products.flatMap((product): OwnerProduct[] => {
      const target = targets.get(product.id);
      if (target === undefined) {
        return [product];
      }
      return product.detail.variants.some((variant) => variant.variantId === target.variantId)
        ? [{ ...product, exactTarget: target }]
        : [];
    }),
  };
});

const parametersOf = (
  detail: StorefrontProductsDetailResponse,
  variantId: string,
): CatalogParameter[] => {
  const selected = detail.variants.find((variant) => variant.variantId === variantId);
  const axes = new Map(
    detail.variantAxes?.map((axis) => [
      axis.axisId,
      { label: axis.label, values: new Map(axis.values.map((value) => [value.key, value.items])) },
    ]),
  );
  const parameters: CatalogParameter[] = [];
  for (const { axisId, key } of selected?.axisValues ?? []) {
    const axis = axes.get(axisId);
    if (axis?.label === undefined) {
      continue;
    }
    for (const item of axis.values.get(key) ?? []) {
      if (item.kind === "controlled" && item.label !== undefined) {
        parameters.push({ label: axis.label, unit: "", value: item.label });
      }
      if (item.kind === "measurement" && item.unitLabel !== undefined) {
        parameters.push({ label: axis.label, unit: item.unitLabel, value: item.amount });
      }
    }
  }
  return parameters;
};

/** Resolve the public address; never reconstruct a slug from a name, SKU or feed identifier. */
export const readOwnerProductBySlug = Effect.fn("akros.readOwnerProductBySlug")(
  function* readOwnerProductBySlug(
    market: OwnerProductMarket,
    host: string,
    slug: string,
    options: OperationOptions = {},
  ) {
    yield* requireRetail();
    if (!/^[a-z0-9-]+$/u.test(slug)) {
      return { _tag: "UNKNOWN" } as const;
    }
    const path = localizeHref(`/produkt/${slug}`, market.locale);
    const sellingLegalEntityId = getConfig().legalEntityId;
    const query = new URLSearchParams({ host, marketId: market.marketId, sellingLegalEntityId });
    const body = yield* Effect.tryPromise({
      catch: ownerReadFailure,
      try: async (signal) =>
        await storefrontRead(
          `/products/${encodeURIComponent(path)}?${query}`,
          undefined,
          ownerReadOperation(options, signal),
        ),
    });
    const { catalogLocale, context, page } = yield* Schema.decodeUnknownEffect(
      LocalizedProductResponseSchema,
    )(body);
    if (!Predicate.isTagged(page, "FOUND")) {
      return page;
    }
    if (
      context.channel !== "B2C" ||
      context.status !== "RESOLVED" ||
      context.market?.marketId !== market.marketId ||
      context.market.sellingLegalEntityId !== sellingLegalEntityId ||
      catalogLocale !== market.formatLocale ||
      page.product.locale !== market.formatLocale ||
      page.language !== market.locale
    ) {
      return yield* Effect.fail(invalid());
    }
    const {
      categories,
      products: [product],
    } = yield* readOwnerProductsByIds(market, [page.product.productId], options);
    if (product === undefined) {
      return { _tag: "UNKNOWN" } as const;
    }
    const alternateSlugs: Record<string, string> = {};
    for (const entry of page.alternates.entries) {
      const alternate = slugOf(entry.path, entry.language);
      if (alternate !== undefined) {
        alternateSlugs[entry.language] = alternate;
      }
    }
    const canonical = slugOf(page.path, page.language);
    if (canonical === undefined || (product.slug !== undefined && product.slug !== canonical)) {
      return yield* Effect.fail(invalid());
    }
    alternateSlugs[page.language] = canonical;
    const variants = product.detail.variants.map((variant) => ({
      ...variant,
      parameters: parametersOf(page.product, variant.variantId),
    }));
    return {
      _tag: "FOUND" as const,
      canonicalUrl: page.canonicalUrl,
      categories,
      disposition: page.disposition,
      product: {
        ...product,
        alternateSlugs,
        detail: { ...product.detail, variants },
        slug: canonical,
      },
    };
  },
);
