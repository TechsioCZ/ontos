import "server-only";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import type { StoreCurrency } from "@/lib/format";
import { projectCategories, projectProducts } from "@/ontos/catalog-projection";
import { readCatalog } from "@/ontos/catalog-server";
import type { CatalogCategory, CatalogProduct, CatalogProductVariant } from "@/ontos/catalog-types";
import { isImagePlaceholder } from "@/ontos/media-path";
import { storefrontRuntime } from "@/ontos/runtime";

/** The market a feed is built for (resolved through market.ts from the path segment). */
export interface FeedMarket {
  currency: StoreCurrency;
  locale: string;
  /** Absent only before any market exists (the whole published CZK catalogue). */
  marketId?: string;
}

/** One sellable offer of the shop: a variant of a product with variants, or a product without any. */
export interface FeedItem {
  brand?: string;
  /** Root-first category names of the item's category in the market language. */
  categoryTrail: string[];
  currency: StoreCurrency;
  description?: string;
  /** The product's id for a variant (its variants form one group); absent for a product without variants. */
  groupId?: string;
  /** OntOS variant id (or product id of a product without variants): stable and unique. */
  id: string;
  /** Same-origin path (`/obrazky/…`) or absolute https URL; absent when OntOS has no photo. */
  imageSrc?: string;
  inStock: boolean;
  /** Internal Czech page path with query (`/produkt/<slug>?variantDetail=<id>`); localize with `localizeHref`. */
  path: string;
  /** Price with VAT in minor units of `currency`. */
  priceMinor: number;
  productName: string;
  sku: string;
  stockCount: number;
  /** Product name and variant label. */
  title: string;
}

/** Products a listing page reads; the owner's maximum (`StorefrontCatalogQuerySchema` pageSize). */
const CARD_PAGE_SIZE = 250;
/** Products a page with variant records holds (merchandise PRODUCT_DETAIL_PAGE_LIMIT). */
const FULL_PAGE_SIZE = 2;
/**
 * Owner reads in flight for all feed walks of this process together. The gateway's work pool admits four owner reads
 * at a time for the whole storefront: a feed walk takes at most two, so shoppers always keep the other two.
 */
export const FEED_READ_CONCURRENCY = 2;

let inFlight = 0;
const queue: (() => void)[] = [];
const release = () => {
  const next = queue.shift();
  if (next !== undefined) {
    // The slot passes straight to the next waiter, so no new reader can take it in between.
    next();
    return;
  }
  inFlight -= 1;
};
const slot = async (): Promise<() => void> => {
  if (inFlight < FEED_READ_CONCURRENCY) {
    inFlight += 1;
  } else {
    const turn: PromiseWithResolvers<void> = Promise.withResolvers();
    queue.push(turn.resolve);
    await turn.promise;
  }
  return release;
};

/** One owner read of its own (default deadline per read), within the feed concurrency. */
const ownerRead = async <A>(work: (operation: Operation) => Promise<A>): Promise<A> => {
  const done = await slot();
  const operation = storefrontRuntime.runSync(createOperation());
  try {
    return await work(operation);
  } finally {
    operation.dispose();
    done();
  }
};

const realImage = (src: string | undefined): string | undefined =>
  src === undefined || src === "" || isImagePlaceholder(src) ? undefined : src;

const trailsOf = (categories: CatalogCategory[]) => {
  const byId = new Map(categories.map((category) => [category.id, category]));
  const trails = new Map<string, string[]>();
  return (id: string): string[] => {
    const held = trails.get(id);
    if (held !== undefined) {
      return held;
    }
    const names: string[] = [];
    const seen = new Set<string>();
    let current = byId.get(id);
    while (current !== undefined && !seen.has(current.id)) {
      seen.add(current.id);
      names.unshift(current.name);
      current = current.parentId === null ? undefined : byId.get(current.parentId);
    }
    trails.set(id, names);
    return names;
  };
};

/** Whether OntOS sells it now at a known price and a known stock: anything else stays out of every feed. */
const sellable = (offer: {
  availabilityUnknown?: boolean;
  priceMinor: number;
  priceUnavailableReason?: string;
}) =>
  offer.availabilityUnknown !== true &&
  offer.priceUnavailableReason === undefined &&
  offer.priceMinor > 0;

const productPath = (product: CatalogProduct) => `/produkt/${encodeURIComponent(product.slug)}`;
/** The variant's own detail on its product page (`?variantDetail=<id>`, as the variant table links it). */
const variantPath = (product: CatalogProduct, variant: CatalogProductVariant) =>
  `${productPath(product)}?${new URLSearchParams({ variantDetail: variant.id })}`;

const filled = (value: string | undefined) =>
  value === undefined || value.trim() === "" ? undefined : value.trim();

type SharedFields = Pick<
  FeedItem,
  "brand" | "categoryTrail" | "currency" | "description" | "productName"
>;

const variantItem = (
  product: CatalogProduct,
  variant: CatalogProductVariant,
  shared: SharedFields,
): FeedItem => ({
  ...shared,
  description: filled(variant.description) ?? shared.description,
  groupId: product.id,
  id: variant.id,
  imageSrc: realImage(variant.imageSrc) ?? realImage(product.imageSrc),
  inStock: variant.stockCount > 0,
  path: variantPath(product, variant),
  priceMinor: variant.priceMinor,
  sku: variant.sku,
  stockCount: variant.stockCount,
  title:
    variant.label === "" || variant.label === product.name
      ? product.name
      : `${product.name} ${variant.label}`,
});

/** The feed items of one projected product: its sellable variants, or the product itself without variants. */
export const feedItemsOf = (
  product: CatalogProduct,
  trailOf: (categoryId: string) => string[],
): FeedItem[] => {
  const shared: SharedFields = {
    brand: filled(product.brand),
    categoryTrail: trailOf(product.categoryId),
    currency: product.currency,
    description: filled(product.seoDescription) ?? filled(product.description),
    productName: product.name,
  };
  if (product.variantSummary.count === 0) {
    return sellable(product)
      ? [
          {
            ...shared,
            id: product.id,
            imageSrc: realImage(product.imageSrc),
            inStock: product.stockCount > 0,
            path: productPath(product),
            priceMinor: product.priceMinor,
            sku: product.sku,
            stockCount: product.stockCount,
            title: product.name,
          },
        ]
      : [];
  }
  return product.detail.variants.flatMap((variant) =>
    sellable(variant) ? [variantItem(product, variant, shared)] : [],
  );
};

/** Work through `tasks` with the feed concurrency; the first failure stops the walk. */
const each = async <T>(tasks: readonly T[], work: (task: T) => Promise<void>) => {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const task = tasks[next];
      next += 1;
      // oxlint-disable-next-line no-await-in-loop -- one read after another per worker is the point
      await work(task);
    }
  };
  await Promise.all(Array.from({ length: Math.min(FEED_READ_CONCURRENCY, tasks.length) }, worker));
};

const pairs = (ids: readonly string[]) =>
  Array.from({ length: Math.ceil(ids.length / FULL_PAGE_SIZE) }, (_, index) =>
    ids.slice(index * FULL_PAGE_SIZE, (index + 1) * FULL_PAGE_SIZE),
  );

/** The market's category tree (published categories, names and slugs in the market language). */
export const readCategories = async ({
  locale,
  marketId,
}: FeedMarket): Promise<CatalogCategory[]> =>
  projectCategories(
    await ownerRead(
      async (operation) =>
        await readCatalog(marketId, { includeCategories: true, mode: "categories" }, operation),
    ),
    locale,
  );

/** Every listing card of the market (250 per owner read), handed to `visit` page by page. */
export const eachCardPage = async (
  { locale, marketId }: FeedMarket,
  visit: (products: CatalogProduct[]) => void,
): Promise<void> => {
  const cards = async (page: number) => {
    const read = projectProducts(
      await ownerRead(
        async (operation) =>
          await readCatalog(
            marketId,
            { fields: "card", includeCategories: false, page, pageSize: CARD_PAGE_SIZE },
            operation,
          ),
      ),
      locale,
    );
    visit(read.products);
    return read.total;
  };
  const total = await cards(1);
  const pages = Array.from(
    { length: Math.max(0, Math.ceil(total / CARD_PAGE_SIZE) - 1) },
    (_, index) => index + 2,
  );
  await each(pages, async (page) => {
    await cards(page);
  });
};

/**
 * Every sellable offer of the market, handed to `emit` page by page (never the whole catalogue at once). Listing pages
 * (250 cards) cover the products without variants; only products with variants are read with their variant records,
 * two at a time (the owner's limit for records that can hold ~400 variants each).
 */
export const walkCatalog = async (
  market: FeedMarket,
  emit: (items: FeedItem[]) => void,
): Promise<{ items: number }> => {
  const { locale, marketId } = market;
  // Offset pages read while staff edit can repeat a product: every offer is listed once.
  const seen = new Set<string>();
  const send = (batch: FeedItem[]) => {
    const fresh = batch.filter((item) => !seen.has(item.id));
    for (const item of fresh) {
      seen.add(item.id);
    }
    if (fresh.length > 0) {
      emit(fresh);
    }
  };
  const trailOf = trailsOf(await readCategories(market));
  const grouped = new Set<string>();
  await eachCardPage(market, (products) => {
    for (const product of products) {
      if (product.variantSummary.count > 0) {
        grouped.add(product.id);
      }
    }
    send(products.flatMap((product) => feedItemsOf(product, trailOf)));
  });
  await each(pairs([...grouped]), async (productIds) => {
    const read = projectProducts(
      await ownerRead(
        async (operation) =>
          await readCatalog(
            marketId,
            {
              fields: "full",
              includeCategories: false,
              pageSize: productIds.length,
              productIds,
            },
            operation,
          ),
      ),
      locale,
    );
    send(read.products.flatMap((product) => feedItemsOf(product, trailOf)));
  });
  return { items: seen.size };
};
