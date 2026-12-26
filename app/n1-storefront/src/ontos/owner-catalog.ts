import "server-only";
import { StorefrontMarketsResponseSchema } from "@app/commerce-storefront-api-contracts/markets";
import { featuredProducts, publishedCopy } from "./owner-catalog-content";
import { readGroups, searchGroups } from "./owner-catalog-groups";
import type { Group } from "./owner-catalog-groups";
import { readTiers, unitMinor as minor } from "./owner-catalog-tiers";
import { StorefrontProductSearchResponseSchema } from "@app/commerce-storefront-api-contracts/search";
import {
  STOREFRONT_PRICE_PAGE_MAXIMUM,
  STOREFRONT_PRODUCT_FACTS_MAXIMUM,
  STOREFRONT_STOCK_MAXIMUM,
  StorefrontCatalogMediaSchema,
  StorefrontCatalogPricesSchema,
  StorefrontCatalogStockSchema,
  StorefrontProductFactsSchema,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import type {
  StorefrontCatalogPrices,
  StorefrontCatalogStock,
  StorefrontProductFacts,
} from "@app/commerce-storefront-api-contracts/storefront-catalog-reads";
import { Array as Arr, Effect, Schema, Struct } from "effect";
import type { CatalogQuery } from "./catalog";
import type {
  CatalogModel,
  ProductCardModel,
  ProductDetailModel,
  ProductVariantModel,
  QuantityPriceModel,
} from "./catalog-model";
import { readConfiguration } from "./config";
import type { StorefrontConfiguration } from "./config";
import { storefrontRoute } from "./edge";
import { StorefrontReadUnavailable } from "./gateway";
import { productMediaPath } from "./media-path";
import { withOwnerOperation } from "./owner-operation";

const contract = () => new StorefrontReadUnavailable({ reason: "contract" });
const uuid = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
const pageSize = STOREFRONT_PRODUCT_FACTS_MAXIMUM;
interface Selection {
  productId: string;
  unitId: string;
  variantId: string;
}
type Price = StorefrontCatalogPrices["items"][number];
type Stock = StorefrontCatalogStock["items"][number];
const matches = (expected: Selection | undefined, actual: Selection) =>
  expected?.productId === actual.productId &&
  expected.variantId === actual.variantId &&
  expected.unitId === actual.unitId;

const availability = (position: Stock | undefined): ProductVariantModel["stock"] => {
  if (position?.state === "IN_STOCK") {
    return "available";
  }
  return position?.state === "OUT_OF_STOCK" ? "unavailable" : "unknown";
};
const groupStock = (variants: readonly ProductVariantModel[]): ProductCardModel["stock"] => {
  if (variants.some((entry) => entry.stock === "available")) {
    return "available";
  }
  return variants.length > 0 && variants.every((entry) => entry.stock === "unavailable")
    ? "unavailable"
    : "unknown";
};

const priceOf = (quote: Price | undefined, currency: string) => {
  const display = quote?.outcome === "PRICED" ? quote.display : undefined;
  const priced =
    display?.outcome === "PRICED" && display.currencyCode === currency ? display : undefined;
  return { priced, tax: priced?.taxInclusive };
};
const summaryOf = (variants: readonly ProductVariantModel[], group: Group) => {
  // The importer uses the group id itself only for the synthetic selection of a simple product.
  const single =
    variants.length === 1 && variants[0]?.id === group.groupId ? variants[0] : undefined;
  const choices = single ? [] : variants;
  const amounts = variants.flatMap((entry) => entry.priceMinor ?? []);
  const priceMinor =
    amounts.length && amounts.length === variants.length ? Math.min(...amounts) : null;

  const original = variants.find((item) => item.priceMinor === priceMinor)?.originalPriceMinor;
  const reduction =
    original === undefined || original === null ? {} : { originalPriceMinor: original };
  return { choices, priceMinor, reduction, single };
};
const detailOf = (
  item: StorefrontProductFacts["items"][number],
  group: Group,
  tiers: ReadonlyMap<string, readonly QuantityPriceModel[]>,
  currency: string,
  prices: ReadonlyMap<string, Price>,
  stock: ReadonlyMap<string, Stock>,
): ProductDetailModel => {
  const images = item.imageAssetIds.flatMap(
    (assetId) => productMediaPath(item.productId, `media:${assetId}`) ?? [],
  );
  const variants = group.members.flatMap((member): ProductVariantModel[] => {
    const form = item.variants.find((entry) => entry.variantId === member.variantId);
    if (!form) {
      return [];
    }
    const [image] = member.imageAssetIds;
    const { priced, tax } = priceOf(prices.get(form.variantId), currency);
    const position = stock.get(form.variantId);
    const original = tax?.reduction ? minor(tax.reduction.referenceAmount) : null;
    return [
      {
        attributes: "",
        description: form.description ?? "",
        id: member.memberId,
        image: image ? (productMediaPath(item.productId, `media:${image}`) ?? null) : null,
        minimumQuantity: 1,
        name: form.name ?? "",
        originalPriceMinor: original,
        parameters: [],
        priceExcludingVatMinor: priced ? minor(priced.amount) : null,
        priceMinor: tax?.currencyCode === currency ? minor(tax.amount) : null,
        priceTiers: tiers.get(form.variantId) ?? [],
        sku: form.sku ?? "",
        stock: availability(position),
        stockQuantity: position && position.state !== "UNKNOWN" ? Number(position.amount) : null,
        unit: form.unit?.label ?? "",
        weightGrams: null,
      },
    ];
  });
  const { choices, priceMinor, reduction, single } = summaryOf(variants, group);
  return {
    categoryId: group.categoryIds[0] ?? null,
    currency,
    description: item.description ?? "",
    dimensionsText: null,
    documents: [],
    id: group.groupId,
    image: images[0] ?? null,
    imageAlt: group.name,
    images,
    minimumQuantity: 1,
    name: group.name,
    paragraphs: item.description?.split(/\n\s*\n/u) ?? [],
    parameters: [],
    priceExcludingVatMinor: single?.priceExcludingVatMinor ?? null,
    priceFrom: variants.length > 1,
    priceMinor,
    ...reduction,
    priceTiers: single?.priceTiers ?? [],
    relatedProductIds: [],
    seoDescription: "",
    seoTitle: "",
    sku: single?.sku ?? "",
    slug: group.slug,
    stock: groupStock(variants),
    stockQuantity: single?.stockQuantity ?? null,
    unit: variants[0]?.unit ?? "",
    variantCount: choices.length,
    variantPreview: choices.slice(0, 3).map(({ id, name }) => ({ id, name })),
    variants: choices,
    weightGrams: null,
  };
};

interface SearchBody {
  cursor?: string;
  filters?: { categoryIds: string[] };
  limit: number;
  locale: string;
  query: string;
}
const pageOf = (
  config: StorefrontConfiguration,
  marketId: string,
  locale: string,
  query: CatalogQuery,
) =>
  Effect.gen(function* pageOfProgram() {
    const page = query.page ?? 1;
    if (query.slug !== undefined) {
      return yield* readGroups(config, marketId, locale, { operation: "SLUG", slug: query.slug });
    }
    const ids = query.productId === undefined ? query.productIds : [query.productId];
    if (ids !== undefined) {
      const results = yield* Effect.forEach(
        [...new Set(ids)],
        (groupId) => readGroups(config, marketId, locale, { groupId, operation: "ID" }),
        { concurrency: 2 },
      );
      const groups = results.flatMap((result) => result.groups);
      return { groups, total: groups.length };
    }
    if (query.featured === true) {
      const products = yield* featuredProducts(config, marketId, locale);
      return {
        searchIds: products.slice((page - 1) * pageSize, page * pageSize),
        total: products.length,
      };
    }
    if (query.categorySlug !== undefined && !uuid(query.categorySlug)) {
      return { groups: [], total: 0 };
    }
    if (query.q !== undefined && query.q.trim().length > 0) {
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (let index = 1; ; index += 1) {
        const body: SearchBody = {
          limit: pageSize,
          locale,
          query: query.q,
        };
        if (cursor !== undefined) {
          body.cursor = cursor;
        }
        if (query.categorySlug !== undefined) {
          body.filters = { categoryIds: [query.categorySlug] };
        }
        const result = yield* storefrontRoute(
          config,
          {
            body: { ...body },
            method: "POST",
            path: "/product-searches",
          },
          StorefrontProductSearchResponseSchema,
        );
        if (result.state === "empty_query") {
          return { groups: [], total: 0 };
        }
        cursor = result.nextCursor;
        const total =
          result.total ??
          (index - 1) * pageSize + result.items.length + (cursor === undefined ? 0 : 1);
        if (index === page) {
          return { searchIds: result.items.map((item) => item.productId), total };
        }
        if (cursor === undefined) {
          return { groups: [], total };
        }
        if (seen.has(cursor)) {
          return yield* contract();
        }
        seen.add(cursor);
      }
    }
    const selector = { limit: pageSize, operation: "PAGE" as const };
    return yield* readGroups(
      config,
      marketId,
      locale,
      query.categorySlug === undefined ? selector : { ...selector, categoryId: query.categorySlug },
      page,
    );
  });

// Both N1 interfaces publish the same Czech product copy and URLs. The UI language selects the Market,
// never a guessed translation or another Market when that language is unavailable.
export const ownerMarket = (config: StorefrontConfiguration, locale: string) =>
  Effect.gen(function* currentMarket() {
    const result = yield* storefrontRoute(
      config,
      { method: "GET", path: "/markets" },
      StorefrontMarketsResponseSchema,
    );
    const markets = result.markets.filter(
      (market) =>
        market.sellingLegalEntityId === config.legalEntityId &&
        market.state === "ACTIVE" &&
        market.locales.supported.some((tag) => tag.split("-")[0] === locale),
    );
    const [market] = markets;
    if (
      result.channel !== "B2C" ||
      markets.length !== 1 ||
      market?.currencyCode !== "CZK" ||
      !market.locales.supported.some((tag) => tag.split("-")[0] === "cs") ||
      !uuid(market.marketId)
    ) {
      return yield* contract();
    }
    return { currency: market.currencyCode, locale: "cs", marketId: market.marketId };
  });

export const readOwnerCatalog = (
  config: StorefrontConfiguration,
  language: string,
  query: CatalogQuery,
) =>
  Effect.gen(function* ownerCatalog(): Effect.fn.Return<
    CatalogModel,
    StorefrontReadUnavailable | Effect.Error<ReturnType<typeof storefrontRoute>>,
    Effect.Services<ReturnType<typeof storefrontRoute>>
  > {
    const { currency, locale, marketId } = yield* ownerMarket(config, language);
    const listing = yield* pageOf(config, marketId, locale, query);
    const { total } = listing;
    const ids =
      "searchIds" in listing
        ? listing.searchIds
        : listing.groups.map((group) => group.members[0].productId);
    const page = query.page ?? 1;
    if (!ids.length) {
      return {
        categories: [],
        configured: true,
        currency,
        details: [],
        page,
        pageSize,
        products: [],
        total,
      };
    }
    if (ids.length > pageSize || new Set(ids).size !== ids.length) {
      return yield* contract();
    }
    const facts = yield* storefrontRoute(
      config,
      {
        body: { locale, marketId, productIds: ids },
        method: "POST",
        path: "/catalog-reads/product-facts",
      },
      StorefrontProductFactsSchema,
    );
    const answered = facts.items.map((item) => item.productId);
    if (
      facts.locale !== locale ||
      facts.marketId !== marketId ||
      new Set(answered).size !== answered.length ||
      answered.some((key) => !ids.includes(key))
    ) {
      return yield* contract();
    }
    const groups =
      "groups" in listing
        ? listing.groups
        : yield* searchGroups(config, marketId, locale, facts.items);
    const visible = new Set(
      groups.flatMap((group) => group.members.map((member) => member.variantId)),
    );
    const selections = facts.items.flatMap((item) =>
      item.variants.flatMap((form) =>
        form.unit && visible.has(form.variantId)
          ? [{ productId: item.productId, unitId: form.unit.unitId, variantId: form.variantId }]
          : [],
      ),
    );
    if (new Set(selections.map((entry) => entry.variantId)).size !== selections.length) {
      return yield* contract();
    }
    const prices = new Map<string, Price>();
    const stock = new Map<string, Stock>();
    yield* Effect.forEach(
      Arr.chunksOf(selections, STOREFRONT_PRICE_PAGE_MAXIMUM),
      (items) =>
        Effect.gen(function* readPrices() {
          const answer = yield* storefrontRoute(
            config,
            {
              body: { customer: false, items, locale, marketId },
              method: "POST",
              path: "/catalog-reads/prices",
            },
            StorefrontCatalogPricesSchema,
          );
          if (
            answer.currencyCode !== currency ||
            answer.marketId !== marketId ||
            answer.items.length !== items.length
          ) {
            return yield* contract();
          }
          for (const [index, entry] of answer.items.entries()) {
            if (!matches(items[index], entry)) {
              return yield* contract();
            }
            if (entry.outcome === "PRICED") {
              const { display } = entry;
              if (
                display.variantId !== entry.variantId ||
                display.unitId !== entry.unitId ||
                display.quantity !== "1" ||
                display.packageOptionId !== undefined ||
                (display.outcome === "PRICED" &&
                  (display.currencyCode !== currency ||
                    (display.taxInclusive && display.taxInclusive.currencyCode !== currency)))
              ) {
                return yield* contract();
              }
            }
            prices.set(entry.variantId, entry);
          }
          return yield* Effect.void;
        }),
      { concurrency: 2, discard: true },
    );
    yield* Effect.forEach(
      Arr.chunksOf(selections, STOREFRONT_STOCK_MAXIMUM),
      (items) =>
        Effect.gen(function* readStock() {
          const answer = yield* storefrontRoute(
            config,
            { body: { items, marketId }, method: "POST", path: "/catalog-reads/stock" },
            StorefrontCatalogStockSchema,
          );
          if (answer.marketId !== marketId || answer.items.length !== items.length) {
            return yield* contract();
          }
          for (const [index, entry] of answer.items.entries()) {
            if (!matches(items[index], entry)) {
              return yield* contract();
            }
            stock.set(entry.variantId, entry);
          }
          return yield* Effect.void;
        }),
      { concurrency: 2, discard: true },
    );
    const full = query.slug !== undefined || query.productId !== undefined;
    const tiers = new Map<string, readonly QuantityPriceModel[]>();
    if (full) {
      for (const quote of prices.values()) {
        tiers.set(quote.variantId, yield* readTiers(config, marketId, locale, currency, quote));
      }
    }
    const byId = new Map(facts.items.map((entry) => [entry.productId, entry]));
    const details: ProductDetailModel[] = [];
    for (const group of groups) {
      const item = byId.get(group.members[0].productId);
      if (
        !item ||
        group.members.some(
          (member) =>
            !item.variants.some(
              (form) =>
                form.variantId === member.variantId && form.unit?.unitId === member.unit?.unitId,
            ),
        )
      ) {
        return yield* contract();
      }
      const detail = detailOf(item, group, tiers, currency, prices, stock);
      if (full) {
        const editorial = yield* publishedCopy(config, marketId, locale, item.productId);
        const variants = detail.variants.map((variant, index) => ({
          ...variant,
          ...editorial?.variants.get(group.members[index].variantId),
        }));
        details.push({ ...detail, ...editorial?.copy, variants });
      } else {
        details.push(detail);
      }
    }
    const products: ProductCardModel[] = details.map((detail) =>
      Struct.pick(detail, [
        "currency",
        "description",
        "id",
        "image",
        "minimumQuantity",
        "name",
        "originalPriceMinor",
        "priceExcludingVatMinor",
        "priceFrom",
        "priceMinor",
        "sku",
        "slug",
        "stock",
        "stockQuantity",
        "unit",
        "variantCount",
        "variantPreview",
      ]),
    );
    return {
      categories: facts.categories.map(({ categoryId, name, parentId }) => ({
        id: categoryId,
        name,
        parentId: parentId ?? null,
        slug: categoryId,
      })),
      configured: true,
      currency,
      details,
      page,
      pageSize,
      products,
      total,
    };
  });

export const ownerConfiguration = () => readConfiguration(process.env);
export const loadOwnerCatalog = (locale: string, query: CatalogQuery) =>
  withOwnerOperation(
    Effect.gen(function* loadOwnerCatalogProgram() {
      const config = yield* ownerConfiguration();
      return yield* readOwnerCatalog(config, locale, query);
    }),
  );

/** The asset must still be assigned to this visible Product; only the edge can serve that pair. */
export const readOwnerCatalogImage = (
  productId: string,
  assetId: string,
  rendition: "full" | "thumbnail",
) =>
  Effect.gen(function* readImage() {
    if (!uuid(productId) || !uuid(assetId)) {
      return yield* contract();
    }
    const config = yield* ownerConfiguration();
    const media = yield* storefrontRoute(
      config,
      { body: { assetId, productId, rendition }, method: "POST", path: "/catalog-reads/media" },
      StorefrontCatalogMediaSchema,
    ).pipe(
      Effect.catchTag("StorefrontRouteRefusal", ({ status }) =>
        Effect.fail(new StorefrontReadUnavailable({ reason: "response", status })),
      ),
    );
    if (!["image/png", "image/jpeg", "image/webp"].includes(media.mimeType)) {
      return yield* contract();
    }
    return {
      bytes: new Uint8Array(Buffer.from(media.contentBase64, "base64")),
      mimeType: media.mimeType,
    };
  });
