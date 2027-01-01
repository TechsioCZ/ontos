import { getBrandId } from "@/brand/market-policy";
import { inChannel, requestChannel } from "./channel";
import { Effect, Option, Result, Schema } from "effect";
import { StorefrontCatalogQuerySchema } from "@app/merchandise-storefront-contracts/storefront-records";
import { storefrontRuntime } from "./runtime";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation, OperationOptions } from "@ontos/storefront-runtime";
import { hasRenderLifetime, renderOperation } from "./render-operation";
import "server-only";
import { cache } from "react";
import type { CatalogCategory, CatalogProduct } from "@/ontos/catalog-types";
import { marketOfferOf } from "./market";
import { getActiveMarketEntry, marketReadsFor } from "./active-market";
import { createCatalog, toProductSummary, withCategoryContent } from "./catalog-model";
import { getConfig } from "./config";
import { storefrontRead } from "./gateway";
import { createFreshReader } from "./fresh-read";
import { MERCHANDISE_OWNERS } from "./live-changes";
import {
  catalogWorkOrigin,
  createSharedReader,
  renewSharedReads,
  sharedEntries,
} from "./shared-read";
import {
  catalogWorkCause,
  inCatalogWork,
  measureCatalogWork,
  recordCatalogWork,
} from "./shopper-requests";
import type { CatalogProjection } from "./shopper-requests";
import {
  askEarlyPrices,
  rememberPriceLinks,
  startVariantRecords,
  withCustomerPrices,
} from "./customer-prices";
import { isImagePlaceholder } from "./media-path";
import { warehouseDisplayForChannel, withWarehouseStock } from "./warehouse-stock";
import { projectCategories, projectProducts } from "./catalog-projection";
import type { CatalogSnapshot, ProductPage } from "./catalog-projection";

export type { CatalogSnapshot } from "./catalog-projection";

/** `view.storefrontCatalog` product filters (merchandise `StorefrontCatalogQuerySchema`). */
export interface CatalogQuery {
  availability?: "in-stock" | "out-of-stock";
  categorySlug?: string;
  featured?: boolean;
  /** Storefront section: sent to OntOS as `label` (promotion = action + sale). Never sent as-is. */
  flag?: "new" | "promotion" | "recommended";
  label?: "action" | "recommended" | "sale" | "new";
  maxMinor?: number;
  minMinor?: number;
  /** Product row to start from (instead of `page`): a `full` walk reads on from the page's `productsNextOffset`. */
  offset?: number;
  page?: number;
  pageSize?: number;
  productIds?: string[];
  q?: string;
  slug?: string;
  sort?: "name" | "price-asc" | "price-desc";
  /** With `fields: "full"`: each product's variant records hold only these variants (cart reads). */
  variantIds?: string[];
}
/** `card` = listing rows (no variant records, parameters or description); `full` = product detail. */
export type CatalogFields = "card" | "full";
export type CatalogModel = ReturnType<typeof createCatalog>;
interface CategoryPage {
  /** The category and its direct children, with their content (merged into the root tree). */
  categories: CatalogCategory[];
  page: ProductPage;
}
export interface CatalogPage {
  model: CatalogModel;
  page: number;
  pageSize: number;
  products: CatalogProduct[];
  total: number;
  warehouseDisplay?: ProductPage["warehouseDisplay"];
}

/** Category listing page size. */
export const CATEGORY_PAGE_SIZE = 24;
// Kai's model shows 16 cards and skips placeholder groups (e.g. one named "AKCE"): read a few spares.
const homeQuery: CatalogQuery = { featured: true, pageSize: 20 };
// Public catalogue reads are equal for every shopper of a market: shared across requests, served stale while refreshing.
const CATALOG_TTL_MS = 4 * 60_000;
// The document slug probe and the page must join the same public read, even across Next bundles.
// Share entries, not request-channel accessors or customer overlays.
const CATALOG = Symbol.for("ontos.akros-storefront.public-catalog");
const publicCatalog = () => ({
  category: sharedEntries<CategoryPage>(),
  products: sharedEntries<ProductPage>(),
  revisions: { B2B: createFreshReader<number>(), B2C: createFreshReader<number>() },
  tree: sharedEntries<CatalogCategory[]>(),
});
// SAFETY: this module alone initializes the process-wide CATALOG symbol with the declared type.
const store = globalThis as typeof globalThis & { [CATALOG]?: ReturnType<typeof publicCatalog> };
store[CATALOG] ??= publicCatalog();
const entries = store[CATALOG];
const sharedProducts = createSharedReader(entries.products);
const sharedCategoryPage = createSharedReader(entries.category);
const sharedRootTree = createSharedReader(entries.tree);

// Operations of a page render (a server component that passed no operation of its own, so its reads share the render's
// one). Route handlers (search, cart, orders) pass their own operation and are never one.
const pageRenders = new WeakSet<Operation>();

const catalogWork = async <A>(
  options: OperationOptions,
  work: (operation: Operation) => Promise<A>,
): Promise<A> => {
  const standalone = options.operation === undefined && !hasRenderLifetime();
  const base =
    options.operation ??
    (standalone ? storefrontRuntime.runSync(createOperation()) : renderOperation());
  const operation = options.signal
    ? storefrontRuntime.runSync(
        createOperation({
          parent: base,
          signal: AbortSignal.any([base.signal, options.signal]),
        }),
      )
    : base;
  if (pageRenders.has(base) || (options.operation === undefined && !standalone)) {
    pageRenders.add(operation);
  }
  try {
    const result = await storefrontRuntime.runPromise(
      operation.run(Effect.tryPromise(async () => await work(operation)).pipe(Effect.result)),
    );
    return Result.getOrThrowWith(result, (failure) => failure.cause);
  } finally {
    if (operation !== base) {
      operation.dispose();
    }
    if (standalone) {
      base.dispose();
    }
  }
};

/**
 * Every storefront catalog read is answered for one market: its offer and its currency. Without a market id
 * (no market exists yet, see market.ts) merchandise answers with the whole published CZK catalogue.
 */
type OwnerCatalogQuery = typeof StorefrontCatalogQuerySchema.Encoded;
const parseCatalogBody = Schema.decodeUnknownEffect(Schema.JsonObject);
const parseProductKey = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StorefrontCatalogQuerySchema),
);
const parseRevision = Schema.decodeUnknownOption(Schema.Struct({ revision: Schema.Number }));
/** What an owner call reads, for the measurements alone. */
const projectionOf = (query: OwnerCatalogQuery): CatalogProjection => {
  if (query.mode === "categories") {
    return query.includeCategories === false ? "head" : "tree";
  }
  if (query.includeCategoryContent === true) {
    return "category";
  }
  // The owner answers `full` products unless it is told otherwise.
  return query.mode === "suggestions" ? "other" : (query.fields ?? "full");
};
const sizeOf = ({ pageSize }: OwnerCatalogQuery) => {
  if (pageSize === undefined) {
    return "none";
  }
  if (pageSize <= 1) {
    return "1";
  }
  if (pageSize <= CATEGORY_PAGE_SIZE) {
    return "2-24";
  }
  return pageSize <= 100 ? "25-100" : "over-100";
};
const currentCause = () =>
  catalogWorkCause() ?? { origin: catalogWorkOrigin(), reason: "direct" as const };
/** A projection never leaves the event loop: its time is time no other request got. */
const projected = <A>(
  projection: CatalogProjection,
  project: () => A,
  rowsOf: (answer: A) => number,
): A => {
  const startedAt = performance.now();
  const answer = project();
  recordCatalogWork({
    ...currentCause(),
    items: rowsOf(answer),
    ms: performance.now() - startedAt,
    phase: "project",
    projection,
  });
  return answer;
};
const readOwnerCatalog = async (
  marketId: string | undefined,
  storefrontCatalog: OwnerCatalogQuery,
  operation: Operation,
) => {
  // Merchandise applies the company's saved listing policy for this e-shop.
  const query = { ...storefrontCatalog, storefrontAppId: getConfig(await requestChannel()).appId };
  const body = await storefrontRead(
    "/currency-aware/merchandise/records",
    {
      view: {
        storefront: true,
        storefrontCatalog: marketId === undefined ? query : { ...query, marketId },
      },
    },
    { operation },
  );
  return await storefrontRuntime.runPromise(operation.run(parseCatalogBody(body)));
};
export const readCatalog = async (
  marketId: string | undefined,
  storefrontCatalog: OwnerCatalogQuery,
  operation: Operation,
) =>
  await measureCatalogWork(
    () => ({
      ...currentCause(),
      phase: "read",
      projection: projectionOf(storefrontCatalog),
      size: sizeOf(storefrontCatalog),
    }),
    async () => await readOwnerCatalog(marketId, storefrontCatalog, operation),
    operation.signal,
  );
/**
 * The request's market (resolved from the path locale; see active-market.ts) and its path language, which names and
 * slugs are projected in.
 */
const marketOf = async (operation: Operation) => {
  // The currency-aware owner resolves the offer itself. Do not fetch it first just to get the id.
  const market = await getActiveMarketEntry(marketReadsFor(operation));
  return { locale: market.locale, marketId: market.marketId };
};

// A change or reconnect wakes the head reader. Give a reported edit a short head start on pages;
// routine checks and route handlers take the kept answer while a slow owner catches up.
const OWNER_WAIT_MS = 0;
const PAGE_WAIT_MS = 200;
const waitMsOf = (operation: Operation) =>
  pageRenders.has(operation) ? PAGE_WAIT_MS : OWNER_WAIT_MS;
const REVISION_TIMING = {
  intervalMs: 1500,
  keepAliveMs: 15_000,
  maxAgeMs: 1500,
  owners: MERCHANDISE_OWNERS,
};

// The newest revision this process has read.
let newestRevision = 0;
const loadRevision = async (operation: Operation): Promise<number> => {
  // Without a market id merchandise reads only the company's head: no market, product or category rows.
  // The poll and the visits share this read: it belongs to none of them.
  const body = await inCatalogWork(
    { origin: "detached", reason: "lookup" },
    async () =>
      await readCatalog(undefined, { includeCategories: false, mode: "categories" }, operation),
  );
  const revision = Option.match(parseRevision(body), {
    onNone: () => 0,
    onSome: (head) => head.revision,
  });
  const advanced = revision > newestRevision;
  recordCatalogWork({
    // The first revision of a process is no change.
    items: advanced && newestRevision > 0 ? revision - newestRevision : 0,
    phase: "revision",
    projection: "head",
    reason: advanced ? "advanced" : "unchanged",
  });
  if (advanced) {
    newestRevision = revision;
    renewSharedReads(revision);
  }
  return revision;
};
// One revision per operation, so every shared answer of one render belongs to the same revision.
const revisions = new WeakMap<Operation, Promise<number>>();
const revisionReads = entries.revisions;
export const catalogRevision = async (operation: Operation): Promise<number> => {
  const held = revisions.get(operation);
  if (held !== undefined) {
    return await held;
  }
  const channel = await requestChannel();
  const revision = revisionReads[channel].read(
    { ...REVISION_TIMING, channel, waitMs: waitMsOf(operation) },
    async (detached) => await inChannel(channel, async () => await loadRevision(detached)),
    operation,
  );
  revisions.set(operation, revision);
  return await revision;
};

/** Drop unset keys (and the storefront-only `flag`, which OntOS rejects) so equal queries share a cache key. */
const compact = (query: CatalogQuery): CatalogQuery =>
  Object.fromEntries(
    Object.entries(query).filter(
      ([key, value]) => key !== "flag" && value !== undefined && value !== "",
    ),
  );

const productKey = (
  { locale, marketId }: { locale: string; marketId: string | undefined },
  query: CatalogQuery,
  fields: CatalogFields,
) =>
  JSON.stringify({
    ...Object.fromEntries(
      Object.entries(compact(query)).toSorted(([left], [right]) => left.localeCompare(right)),
    ),
    fields,
    includeCategories: false,
    locale,
    marketId,
  });

const parseProductKeyLocale = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ locale: Schema.String })),
);
const loadProducts = (key: string, operation: Operation) => async () => {
  const [{ marketId, ...query }, { locale }] = await storefrontRuntime.runPromise(
    operation.run(Effect.all([parseProductKey(key), parseProductKeyLocale(key)])),
  );
  const body = await readCatalog(marketId, query, operation);
  const page = projected(
    projectionOf(query),
    () => projectProducts(body, locale),
    ({ products }) => products.length,
  );
  // Only a full read names every unit with its ids; a card may stand for variants it does not list.
  if (query.fields === "full") {
    rememberPriceLinks(page.products);
  }
  return page;
};

type ProductReadOptions = OperationOptions & {
  /** False: the answer is not read again in the background when the catalogue changes. */
  renewable?: boolean;
  /** Return only shared facts when a caller applies the customer prices itself. */
  shared?: boolean;
  warehouses?: boolean;
};

/**
 * One bounded product read without the category tree. Equal reads share only the current render.
 * `fresh` bypasses even that memoization for carts/quotes/orders. The signed-in customer's own group prices are laid
 * over the (shared) answer for this request only.
 */
export const readProducts = async (
  query: CatalogQuery,
  fields: CatalogFields,
  fresh = false,
  { renewable = true, shared = false, warehouses = false, ...options }: ProductReadOptions = {},
): Promise<ProductPage> =>
  await catalogWork(options, async (operation) => {
    // A fresh read needs no revision: it is the owner's current state.
    const [market, revision] = await Promise.all([
      marketOf(operation),
      fresh ? undefined : catalogRevision(operation),
    ]);
    const key = productKey(market, query, fields);
    const result = fresh
      ? await loadProducts(key, operation)()
      : await sharedProducts(
          `products:${key}`,
          CATALOG_TTL_MS,
          async (detached) => await loadProducts(key, detached)(),
          {
            caller: operation,
            generation: revision,
            projection: fields,
            // Each search term leaves its own answer: reading those again on every order serves nobody.
            renewable: renewable && query.q === undefined,
            stale: true,
            waitMs: waitMsOf(operation),
          },
        );
    // Stale data never grants warehouse access, and AKROS only shows warehouses to signed-in B2B.
    const channel = await requestChannel();
    const stale =
      !fresh &&
      fields === "full" &&
      revisionReads[channel].latest(REVISION_TIMING) !== result.revision;
    const page = stale
      ? { ...result, warehouseDisplay: "hidden" as const }
      : {
          ...result,
          warehouseDisplay: warehouseDisplayForChannel(
            getBrandId(),
            channel,
            result.warehouseDisplay,
          ),
        };
    const stocked = warehouses ? await withWarehouseStock(page, operation) : page;
    return shared ? stocked : await withCustomerPrices(stocked, operation);
  });

type CartSelection = readonly { productId: string; variantId?: string }[];
type CartUnit = CartSelection[number];

/** One unit of a cart as its last check read it: the product with that variant alone, and the page it came on. */
interface CheckedUnit {
  readonly page: Omit<ProductPage, "products">;
  readonly product: CatalogProduct;
}
// A check of its own reads up to 200 products of one cart. They never enter the shared reads: a few hundred carts would
// push the product pages, the navigation tree and the market out of them.
const CHECKED = Symbol.for("ontos.akros-storefront.checked-units");
const MAX_CHECKED = 2000;
// SAFETY: this module alone initializes the process-wide CHECKED symbol with the declared type.
const checkedStore = globalThis as typeof globalThis & { [CHECKED]?: Map<string, CheckedUnit> };
checkedStore[CHECKED] ??= new Map<string, CheckedUnit>();
const checkedUnits = checkedStore[CHECKED];
/** Tests: forget the units of earlier carts. */
export const clearCheckedUnits = () => {
  checkedUnits.clear();
};
/** The channel, market and language a unit was read for. */
const checkedScope = async (entry: { locale: string; marketId: string | undefined }) =>
  JSON.stringify([await requestChannel(), entry.locale, entry.marketId]);
const checkedKey = (scope: string, { productId, variantId = "" }: CartUnit) =>
  JSON.stringify([scope, productId, variantId]);

/** The page's units, without the texts a check never reads; the longest unused ones make room. */
const rememberChecked = (scope: string, { products, ...page }: ProductPage) => {
  for (const full of products) {
    const product = { ...full, description: "" };
    const facts = { ...full.detail, descriptionParagraphs: [], parameters: [] };
    const units = facts.variants.length === 0 ? [undefined] : facts.variants;
    for (const variant of units) {
      const key = checkedKey(scope, { productId: full.id, variantId: variant?.id });
      checkedUnits.delete(key);
      checkedUnits.set(key, {
        page,
        product: { ...product, detail: { ...facts, variants: variant ? [variant] : [] } },
      });
    }
  }
  for (const key of checkedUnits.keys()) {
    if (checkedUnits.size <= MAX_CHECKED) {
      break;
    }
    checkedUnits.delete(key);
  }
};
const cartQuery = (lines: CartSelection) => {
  const productIds = [...new Set(lines.map((line) => line.productId))];
  const variantIds = [...new Set(lines.flatMap((line) => line.variantId ?? []))];
  return { pageSize: productIds.length, productIds, variantIds };
};

export const readCartProducts = async (lines: CartSelection, options: ProductReadOptions = {}) =>
  await readProducts(cartQuery(lines), "full", true, options);

/** A quote needs the offer on its fresh lines, not a second, independently cached currency lookup. */
export const readChargedCartProducts = async (lines: CartSelection, options: OperationOptions) =>
  await catalogWork(options, async (operation) => {
    const entry = await getActiveMarketEntry(marketReadsFor(operation));
    const key = productKey(entry, cartQuery(lines), "full");
    // Both answers are the owners' current ones; the prices are used only for the ids the fresh products name.
    const [page, early] = await Promise.all([
      loadProducts(key, operation)(),
      askEarlyPrices(lines, operation),
    ]);
    const { currency } = marketOfferOf(page, entry.marketId);
    // The next check of this cart may start from these public products (`knownCartProducts`).
    rememberChecked(await checkedScope(entry), page);
    return {
      marketId: entry.marketId,
      money: { currency, locale: entry.formatLocale },
      snapshot: await withCustomerPrices(page, operation, true, early),
    };
  });

/** The product of these lines as their last checks read it, when they all read the same catalog. */
const checkedProduct = (scope: string, lines: CartSelection): CheckedUnit | null => {
  const units = lines.flatMap((line) => checkedUnits.get(checkedKey(scope, line)) ?? []);
  const [first] = units;
  if (
    first === undefined ||
    units.length < lines.length ||
    units.some(({ page }) => page.revision !== first.page.revision)
  ) {
    return null;
  }
  const variants = units.flatMap(({ product }) => product.detail.variants);
  return {
    page: first.page,
    product: { ...first.product, detail: { ...first.product.detail, variants } },
  };
};
/** The product with the variant of every one of these lines, from a product page's read. */
const visitedProduct = (
  pages: readonly ProductPage[],
  productId: string,
  lines: CartSelection,
): CheckedUnit | null => {
  for (const { products, ...page } of pages) {
    const product = products.find((candidate) => candidate.id === productId);
    if (
      product !== undefined &&
      lines.every(
        ({ variantId = "" }) =>
          variantId === "" || product.detail.variants.some((variant) => variant.id === variantId),
      )
    ) {
      return { page, product };
    }
  }
  return null;
};

/**
 * The cart's public products as this process last read them for a product page or a check, or null when one is missing.
 * Never an answer to the shopper: it may be minutes old and has no customer price.
 */
export const knownCartProducts = async (lines: CartSelection, options: OperationOptions) =>
  await catalogWork(options, async (operation) => {
    const entry = await getActiveMarketEntry(marketReadsFor(operation));
    const scope = await checkedScope(entry);
    const prefix = `${await requestChannel()}:products:`;
    const suffix = productKey(entry, {}, "full").slice(1);
    const reads: Promise<ProductPage>[] = [];
    for (const [key, { done, value }] of entries.products) {
      if (done && key.startsWith(prefix) && key.endsWith(suffix)) {
        reads.push(value);
      }
    }
    const pages = await Promise.all(reads);
    const newestFirst = pages.toSorted((left, right) => right.revision - left.revision);
    const known: CheckedUnit[] = [];
    for (const [productId, own] of Map.groupBy(lines, (line) => line.productId)) {
      const checked = checkedProduct(scope, own);
      const visited = visitedProduct(newestFirst, productId, own);
      const product =
        checked !== null && checked.page.revision >= (visited?.page.revision ?? 0)
          ? checked
          : visited;
      if (product === null) {
        return null;
      }
      known.push(product);
    }
    const [first] = known;
    // Of several revisions, none is the one the fresh read will name; nor is one older than the catalog's head.
    const head = revisionReads[await requestChannel()].latest(REVISION_TIMING);
    if (
      first === undefined ||
      (head !== undefined && first.page.revision < head) ||
      known.some(({ page }) => page.revision !== first.page.revision)
    ) {
      return null;
    }
    const { currency } = marketOfferOf(first.page, entry.marketId);
    return {
      marketId: entry.marketId,
      money: { currency, locale: entry.formatLocale },
      snapshot: { ...first.page, products: known.map(({ product }) => product) },
    };
  });

const loadRootTree =
  ({ locale, marketId }: Awaited<ReturnType<typeof marketOf>>, operation: Operation) =>
  async () => {
    const body = await readCatalog(
      marketId,
      { includeCategories: true, mode: "categories" },
      operation,
    );
    return projected(
      "tree",
      () => projectCategories(body, locale),
      (categories) => categories.length,
    );
  };
/** The first listing page of a category, sorted by name and unfiltered, as the category page reads it. */
const firstCategoryPage = (categorySlug: string) => ({
  categorySlug,
  fields: "card" as const,
  page: 1,
  pageSize: CATEGORY_PAGE_SIZE,
  sort: "name" as const,
});
const loadCategoryPage =
  (
    { locale, marketId }: Awaited<ReturnType<typeof marketOf>>,
    categorySlug: string,
    operation: Operation,
  ) =>
  async (): Promise<CategoryPage> => {
    const body = await readCatalog(
      marketId,
      {
        ...firstCategoryPage(categorySlug),
        includeCategories: false,
        includeCategoryContent: true,
      },
      operation,
    );
    return projected(
      "category",
      () => ({ categories: projectCategories(body, locale), page: projectProducts(body, locale) }),
      ({ categories, page }) => categories.length + page.products.length,
    );
  };

const cachedCategoryPage = cache(
  async (operation: Operation, categorySlug: string): Promise<CategoryPage> => {
    const [market, revision] = await Promise.all([marketOf(operation), catalogRevision(operation)]);
    return await sharedCategoryPage(
      `catpage:${market.marketId ?? ""}:${market.locale}:${categorySlug}`,
      CATALOG_TTL_MS,
      async (detached) => await loadCategoryPage(market, categorySlug, detached)(),
      {
        caller: operation,
        generation: revision,
        projection: "category",
        stale: true,
        waitMs: waitMsOf(operation),
      },
    );
  },
);
// The 2,000+ node tree is shared process-wide: within one revision fresh for four minutes, then served while one
// background refresh runs.

const rootTree = cache(async (operation: Operation) => {
  const [market, revision] = await Promise.all([marketOf(operation), catalogRevision(operation)]);
  return await sharedRootTree(
    `tree:${market.marketId ?? ""}:${market.locale}`,
    CATALOG_TTL_MS,
    async (detached) => await loadRootTree(market, detached)(),
    {
      caller: operation,
      generation: revision,
      projection: "tree",
      stale: true,
      waitMs: OWNER_WAIT_MS,
    },
  );
});

/**
 * The navigation tree (navigation fields only, root categories with content). With `categorySlug` the
 * tree also carries the content of that category and its direct children (category page heading/grid);
 * that read also returns the category's first listing page.
 */
const cachedCategoryTree = cache(
  async (operation: Operation, categorySlug: string): Promise<CatalogCategory[]> =>
    categorySlug
      ? await Promise.all([rootTree(operation), cachedCategoryPage(operation, categorySlug)]).then(
          ([tree, { categories }]) => withCategoryContent(tree, categories),
        )
      : await rootTree(operation),
);

export const getCategoryTree = async (
  categorySlug = "",
  options: OperationOptions = {},
): Promise<CatalogCategory[]> =>
  // React distinguishes no arguments from one undefined argument. Layout and page must use one key.
  await catalogWork(
    options,
    async (operation) => await cachedCategoryTree(operation, categorySlug),
  );

export const getCategoryModel = cache(async (slug: string) =>
  createCatalog(
    { homepageFeaturedProductIds: [], products: [] },
    { categories: await getCategoryTree(slug) },
  ),
);

/**
 * The navigation with the category `slug`. The shared tree leaves out a category without a listed product; its page
 * still opens, as its parent's tiles link to it, from the category's own content read.
 */
const navigationTree = async (slug: string, options: OperationOptions = {}) => {
  const tree = await getCategoryTree("", options);
  const shared = createCatalog(
    { homepageFeaturedProductIds: [], products: [] },
    { categories: tree },
  );
  return shared.getCategoryBySlug(slug) === undefined ? await getCategoryTree(slug, options) : tree;
};
export const getNavigationModel = cache(async (slug: string) =>
  createCatalog(
    { homepageFeaturedProductIds: [], products: [] },
    { categories: await navigationTree(slug) },
  ),
);

const isFirstCategoryPage = (query: CatalogQuery) => {
  const { categorySlug, page = 1, pageSize, sort = "name", ...filters } = compact(query);
  return (
    categorySlug !== undefined &&
    page === 1 &&
    pageSize === CATEGORY_PAGE_SIZE &&
    sort === "name" &&
    Object.keys(filters).length === 0
  );
};

/**
 * One listing page of a category (cards). The unfiltered first page comes with the category's tree read;
 * other pages, sorts and filters are their own owner read.
 */
export const getCategoryListing = async (
  query: CatalogQuery,
  { shared = false, ...options }: OperationOptions & { shared?: boolean } = {},
): Promise<ProductPage> =>
  await catalogWork(options, async (operation) => {
    if (query.categorySlug !== undefined && isFirstCategoryPage(query)) {
      const category = await cachedCategoryPage(operation, query.categorySlug);
      return shared ? category.page : await withCustomerPrices(category.page, operation);
    }
    return await readProducts(query, "card", false, { operation, shared });
  });

const slimCategory = ({
  hasChildren,
  id,
  imageAlt,
  imageSrc,
  name,
  parentId,
  position,
  slug,
}: CatalogCategory): CatalogCategory => ({
  hasChildren,
  id,
  imageAlt,
  imageSrc,
  name,
  parentId,
  position,
  slug,
});

/**
 * Root-layout payload for the client provider: only the sidebar navigation (roots and their listed
 * children; no products, no full 2,000+ category tree). Category and product pages add their active
 * branch with `getCategoryBranch`; header search asks the BFF.
 */
// The shared tree is the same array on every request while cached: build its snapshot once.
const shellSnapshots = new WeakMap<CatalogCategory[], CatalogSnapshot>();
export const getShellSnapshot = async (
  options: OperationOptions = {},
): Promise<CatalogSnapshot> => {
  const categories = await getCategoryTree("", options);
  const held = shellSnapshots.get(categories);
  if (held !== undefined) {
    return held;
  }
  const model = createCatalog({ homepageFeaturedProductIds: [], products: [] }, { categories });
  const snapshot: CatalogSnapshot = {
    catalog: { homepageFeaturedProductIds: [], products: [] },
    categories: { categories: model.getSidebarCategories().map(slimCategory) },
  };
  shellSnapshots.set(categories, snapshot);
  return snapshot;
};

/** Extra navigation for one active category: its trail and the children of every trail level. */
export const getCategoryBranch = async (
  activeSlug: string,
  options: OperationOptions = {},
): Promise<CatalogCategory[]> => {
  const model = createCatalog(
    { homepageFeaturedProductIds: [], products: [] },
    { categories: await navigationTree(activeSlug, options) },
  );
  const base = new Set(model.getSidebarCategories().map((category) => category.id));
  return model
    .getSidebarCategories(activeSlug)
    .flatMap((category) => (base.has(category.id) ? [] : [slimCategory(category)]));
};

/** OntOS has no `flag` key: map a storefront section to one or more owner `label` reads. */
const ownerQueries = ({ flag, ...query }: CatalogQuery): CatalogQuery[] => {
  if (flag === undefined) {
    return [query];
  }
  if (flag === "promotion") {
    return [
      { ...query, label: "action" },
      { ...query, label: "sale" },
    ];
  }
  return [{ ...query, label: flag }];
};

const mergePages = (pages: ProductPage[]): ProductPage => {
  const [first, ...rest] = pages;
  if (rest.length === 0) {
    return first;
  }
  const seen = new Set<string>();
  const products: CatalogProduct[] = [];
  for (const page of pages) {
    for (const product of page.products) {
      if (!seen.has(product.id)) {
        seen.add(product.id);
        products.push(product);
      }
    }
  }
  return { ...first, page: 1, pageSize: products.length, products, total: products.length };
};

/** Merge public flags before deciding which cards need the customer's prices. */
export const readSharedSelection = async (
  query: CatalogQuery,
  fields: CatalogFields,
  operation: Operation,
) => {
  const pages = await Promise.all(
    ownerQueries(query).map(
      async (owner) => await readProducts(owner, fields, false, { operation, shared: true }),
    ),
  );
  return mergePages(pages);
};

/**
 * One owner product page (category, search, slug, flag) merged with the cached navigation tree.
 * Listings read `card` rows; only product detail reads `full`. `categorySlug` adds that category's content.
 */
export const getCatalogPage = async (
  query: CatalogQuery,
  {
    categorySlug,
    fields = "card",
    ...options
  }: OperationOptions & {
    categorySlug?: string;
    fields?: CatalogFields;
  } = {},
): Promise<CatalogPage> =>
  await catalogWork(options, async (operation) => {
    const readSelection = async () => {
      const selection = await readSharedSelection(query, fields, operation);
      return await withCustomerPrices(selection, operation);
    };
    const [page, categories] = await Promise.all([
      readSelection(),
      getCategoryTree(categorySlug, { operation }),
    ]);
    return {
      model: createCatalog(page, { categories }),
      page: page.page,
      pageSize: page.pageSize,
      products: page.products,
      total: page.total,
      warehouseDisplay: page.warehouseDisplay,
    };
  });

type RecommendationSource = Pick<CatalogProduct, "id" | "name" | "relatedProductIds">;

const rankedCards = (cards: CatalogProduct[], source: RecommendationSource) => {
  const markers = source.name.match(/\bA[1-5]\b|\b1\.\d{4}\b/giu) ?? [];
  const score = (name: string) =>
    markers.filter((marker) =>
      name.toLocaleUpperCase("cs-CZ").includes(marker.toLocaleUpperCase("cs-CZ")),
    ).length;
  return cards
    .filter((card) => card.id !== source.id && !isImagePlaceholder(card.imageSrc))
    .toSorted(
      (left, right) =>
        score(right.name) - score(left.name) || left.name.localeCompare(right.name, "cs"),
    );
};

/** The home grid and recommendation strips share public cards, never a customer's selection prices. */
export const readFeaturedSelection = async (operation: Operation) => {
  const page = await readProducts(homeQuery, "card", false, { operation, shared: true });
  const model = createCatalog(page, { categories: [] });
  return { ...page, products: model.getHomepageFeaturedProducts() };
};

/** Select cards before reading any group variants or customer prices. Neither page needs navigation again. */
const selectRecommendations = async ({
  source,
  ...options
}: OperationOptions & { source?: RecommendationSource } = {}) =>
  await catalogWork(options, async (operation) => {
    const relatedIds = source?.relatedProductIds?.filter((id) => id !== source.id) ?? [];
    if (relatedIds.length > 0) {
      const page = await readProducts(
        { pageSize: relatedIds.length, productIds: relatedIds },
        "card",
        false,
        { operation, shared: true },
      );
      const model = createCatalog(page, { categories: [] });
      const cards = relatedIds.flatMap((id) => model.getProductById(id) ?? []);
      if (cards.length > 0) {
        return { page: { ...page, products: cards }, related: true };
      }
    }
    const page = await readFeaturedSelection(operation);
    const { products: featured } = page;
    const products = (source ? rankedCards(featured, source) : featured).slice(0, 3);
    return { page: { ...page, products }, related: false };
  });

const summaries = (page: ProductPage) => page.products.map(toProductSummary);

export const getRecommendations = async (
  options: OperationOptions & { source?: RecommendationSource } = {},
) =>
  await catalogWork(options, async (operation) => {
    const { page, related } = await selectRecommendations({ ...options, operation });
    const priced = await withCustomerPrices(page, operation);
    return {
      cards: summaries(priced),
      /** The same cards at a guest's prices, for a page whose session is refused elsewhere. */
      guestCards: summaries(page),
      related,
      sessionRefused: priced.sessionRefused === true,
    };
  });

/**
 * Starts the public reads of a signed-in product page's cards while its document is on the way: the cards, then the variant
 * records their prices need. The price read of these cards that follows joins these
 * shared reads instead of waiting for its own. They carry no session and no price. A failed read is left to the price
 * read, which asks again.
 */
export const startRecommendations = async (source: RecommendationSource) => {
  try {
    const { page } = await selectRecommendations({ source });
    await startVariantRecords(page);
  } catch {
    // Nobody waits for this read: the price read asks again and reports its own failure.
  }
};

/** The product's own prices alone: nothing of its recommended cards (`getRecommendations`) may hold them up. */
export const priceProductSelection = async (
  detail: ProductPage,
  source: CatalogProduct,
  operation: Operation,
  visible: ReadonlySet<string>,
) => {
  const { variants } = source.detail;
  const partial = variants.length > 1 && visible.size < variants.length;
  const shown = partial ? variants.filter(({ id }) => visible.has(id)) : variants;
  // An empty selection must not look like a card needing expansion to every variant.
  const unit = partial ? { ...source, detail: { ...source.detail, variants: shown } } : source;
  const products = partial && shown.length === 0 ? [] : [unit];
  // A product without a decided customer price has no amount and cannot be bought, never a buyable public offer. An
  // explicitly refused session (401/403) still receives guest prices.
  const priced = await withCustomerPrices({ ...detail, products }, operation);
  const [item] = priced.products;
  let product = source;
  if (item !== undefined) {
    if (partial) {
      // A subset's minimum isn't a product price. Overlay just the visible rows; the full set
      // still determines counts, stock, filter stops and sorting. Further pages fetch their own prices.
      const rows = new Map(item.detail.variants.map((row) => [row.id, row]));
      product = {
        ...source,
        detail: { ...source.detail, variants: variants.map((row) => rows.get(row.id) ?? row) },
      };
    } else {
      product = item;
    }
  }
  return { product, sessionRefused: priced.sessionRefused === true };
};
