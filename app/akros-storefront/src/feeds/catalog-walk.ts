import "server-only";
import { setImmediate as nextTurn } from "node:timers/promises";
import { lineGrossMinor } from "@app/merchandise/domain/order-totals";
import { quantityTierForQuantity } from "@app/merchandise-storefront-contracts/merchandise-model";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Schema, Struct } from "effect";
import { getBrandId } from "@/brand/market-policy";
import { dictionaryFor } from "@/i18n";
import type { StoreCurrency } from "@/lib/format";
import { getProductDescriptionParagraphs } from "@/lib/product-description";
import { projectCategories, projectProducts } from "@/ontos/catalog-projection";
import { readCatalog } from "@/ontos/catalog-server";
import type { CatalogFields, CatalogQuery } from "@/ontos/catalog-server";
import type { CatalogCategory, CatalogProduct, CatalogProductVariant } from "@/ontos/catalog-types";
import { isImagePlaceholder } from "@/ontos/media-path";
import { storefrontRuntime } from "@/ontos/runtime";
import { amount, plainText } from "./feed-format";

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
  /** Price with VAT for the first orderable quantity, in minor units of `currency`. */
  priceMinor: number;
  productName: string;
  sku: string;
  stockCount: number;
  /** Product name and variant label. */
  title: string;
}

/** Products a listing page reads; the owner's maximum (`StorefrontCatalogQuerySchema` pageSize). */
const CARD_PAGE_SIZE = 250;
/** Products a walk asks for per owner read: the owner's maximum; its variant budget ends a page sooner. */
const WALK_PAGE_SIZE = 250;
/** Products written in one go; between them the process answers shoppers. */
const WRITE_PRODUCTS = 10;
/**
 * Owner reads in flight for all feed walks and the sitemap of this process together. Each reads up to 250 products, and
 * nothing waits for them but a crawler: two at a time leave the owner to the shoppers.
 */
export const FEED_READ_CONCURRENCY = 2;

export interface WalkTotals {
  /** Offers written to the feeds (a product with variants counts once per sellable variant). */
  items: number;
  products: number;
  /** Variant records the owner answered for the walk. */
  variants: number;
}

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

/** The first lot is charged net first, not by multiplying the rounded gross unit shown on the detail. */
const lotPrice = (offer: CatalogProduct | CatalogProductVariant) => {
  const { minimumQuantity, vatRate } = offer;
  if (
    offer.availabilityUnknown === true ||
    offer.priceUnavailableReason !== undefined ||
    offer.priceMinor <= 0 ||
    vatRate === undefined
  ) {
    return null;
  }
  const tiers = "priceTiers" in offer ? offer.priceTiers : offer.detail.priceTiers;
  const tier = quantityTierForQuantity(tiers, minimumQuantity);
  if (tier === undefined || tier.priceExcludingVatMinor <= 0) {
    return null;
  }
  const total = lineGrossMinor(
    { quantity: minimumQuantity, unitPriceMinor: tier.priceExcludingVatMinor, vatRate },
    "NET_FIRST",
  );
  return total > 0 ? total : null;
};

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

/** Quote the smallest purchasable lot, keeping the gross unit price visible before channel truncation. */
const saleDescription = (locale: string) => {
  const { minimumOrder, onOrder } = dictionaryFor(locale).product;
  const quantity = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
  const backorders = getBrandId() === "akros";
  return (offer: CatalogProduct | CatalogProductVariant, currency: StoreCurrency, copy: string) => {
    const { minimumQuantity, priceMinor, sku, unit } = offer;
    const inStock = offer.stockCount >= minimumQuantity;
    const terms = `${minimumOrder}: ${quantity.format(minimumQuantity)} ${unit}.`;
    const unitPrice = `${amount({ currency, priceMinor })} ${currency}/${unit}.`;
    return {
      description: [sku, unitPrice, terms, !inStock && backorders ? onOrder : "", copy]
        .filter(Boolean)
        .join(" "),
      inStock,
    };
  };
};

type DescribeSale = ReturnType<typeof saleDescription>;

const variantItem = (
  product: CatalogProduct,
  variant: CatalogProductVariant,
  priceMinor: number,
  shared: SharedFields,
  describe: DescribeSale,
): FeedItem => ({
  ...shared,
  ...describe(
    variant,
    shared.currency,
    plainText(variant.description) ?? shared.description ?? filled(variant.label) ?? product.name,
  ),
  groupId: product.id,
  id: variant.id,
  imageSrc: realImage(variant.imageSrc) ?? realImage(product.imageSrc),
  path: variantPath(product, variant),
  priceMinor,
  sku: variant.sku,
  stockCount: variant.stockCount,
  title:
    variant.label === "" || variant.label === product.name
      ? product.name
      : `${product.name} ${variant.label}`,
});

/** The feed items of one projected product: its sellable variants, or the product itself without variants. */
const feedItemsOf = (
  product: CatalogProduct,
  trailOf: (categoryId: string) => string[],
  describe: DescribeSale,
): FeedItem[] => {
  const { descriptionParagraphs } = product.detail;
  const paragraphs =
    descriptionParagraphs.length > 0 ? descriptionParagraphs : [product.description];
  const description =
    plainText(getProductDescriptionParagraphs(paragraphs).join(" ")) ??
    plainText(product.seoDescription);
  const shared: SharedFields = {
    brand: filled(product.brand),
    categoryTrail: trailOf(product.categoryId),
    currency: product.currency,
    description,
    productName: product.name,
  };
  if (product.variantSummary.count === 0) {
    const priceMinor = lotPrice(product);
    return priceMinor === null
      ? []
      : [
          {
            ...shared,
            ...describe(product, product.currency, description ?? product.name),
            id: product.id,
            imageSrc: realImage(product.imageSrc),
            path: productPath(product),
            priceMinor,
            sku: product.sku,
            stockCount: product.stockCount,
            title: product.name,
          },
        ];
  }
  return product.detail.variants.flatMap((variant) => {
    const priceMinor = lotPrice(variant);
    return priceMinor === null ? [] : [variantItem(product, variant, priceMinor, shared, describe)];
  });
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

/** The shared projection drops inactive variants but does not carry publication flags. */
const unpublished = Schema.is(
  Schema.Struct({ id: Schema.String, published: Schema.Literal(false) }),
);
const withVariants = Schema.is(Schema.Struct({ variantRecords: Schema.Array(Schema.Unknown) }));
const withId = Schema.is(Schema.Struct({ id: Schema.String }));
const productIds = (page: Schema.JsonObject) => {
  const products: readonly unknown[] = Array.isArray(page.products) ? page.products : [];
  return products.flatMap((product) => (withId(product) ? [product.id] : []));
};
const hiddenVariants = (page: Schema.JsonObject) => {
  const hidden = new Set<string>();
  if (Array.isArray(page.products)) {
    const products: readonly unknown[] = page.products;
    for (const product of products) {
      if (withVariants(product)) {
        for (const variant of product.variantRecords) {
          if (unpublished(variant)) {
            hidden.add(variant.id);
          }
        }
      }
    }
  }
  return hidden;
};

/** Times a walk starts again when products moved between its pages. */
const WALKS = 3;
const WALK_PAGE = { fields: "full", pageSize: WALK_PAGE_SIZE } as const;

/**
 * Every sellable offer of the market, handed to `emit` page by page (never the whole catalogue at once). The owner cuts
 * a page by its variant budget and names the next offset, so a full walk is about ten reads, one after another.
 *
 * A product removed during the walk moves the rows behind it, and the next offset would then skip one. Each page
 * therefore starts at the last product of the page before it: another product there means the rows moved, and the walk
 * starts again, adding only offers it has not written. A catalogue that keeps moving fails the walk.
 */
export const walkCatalog = async (
  market: FeedMarket,
  emit: (items: FeedItem[]) => void,
): Promise<WalkTotals> => {
  const { locale, marketId } = market;
  const seen = new Set<string>();
  const products = new Set<string>();
  let variants = 0;
  const describe = saleDescription(locale);
  const trailOf = trailsOf(await readCategories(market));

  const write = (page: Schema.JsonObject, rows: readonly Schema.Json[]) => {
    const hidden = hiddenVariants({ products: rows });
    const fresh: FeedItem[] = [];
    for (const product of projectProducts(Struct.assign(page, { products: rows }), locale)
      .products) {
      if (!products.has(product.id)) {
        products.add(product.id);
        variants += product.variantSummary.count;
      }
      for (const item of feedItemsOf(product, trailOf, describe)) {
        if (!seen.has(item.id) && !hidden.has(item.id)) {
          seen.add(item.id);
          fresh.push(item);
        }
      }
    }
    if (fresh.length > 0) {
      emit(fresh);
    }
  };

  /** Writes the page that starts at `from`; answers the offset behind it, `undefined` after the last one. */
  const visit = async (page: Schema.JsonObject, from: number, reached: number) => {
    const rows: readonly Schema.Json[] = Array.isArray(page.products) ? page.products : [];
    const read = projectProducts(Struct.assign(page, { products: [] }), locale);
    if (
      read.market?.marketId !== marketId ||
      read.market?.configured === false ||
      (read.market?.currency ?? "CZK") !== market.currency
    ) {
      throw new Error("Feed page does not match the requested market");
    }
    const next = read.nextOffset;
    // A lost cursor must fail the build, not publish and cache a partial catalogue.
    if (next === undefined && from + rows.length < read.total) {
      throw new Error("A feed walk ended before the catalogue total");
    }
    if (next !== undefined && (next <= reached || next >= read.total)) {
      throw new Error("Invalid feed walk offset");
    }
    let written = 0;
    while (written < rows.length) {
      write(page, rows.slice(written, written + WRITE_PRODUCTS));
      written += WRITE_PRODUCTS;
      // oxlint-disable-next-line no-await-in-loop -- waiting for the next turn is the point
      await nextTurn();
    }
    return next;
  };

  const readFrom = async (
    offset: number,
    query: Pick<CatalogQuery, "pageSize"> & { fields: CatalogFields },
  ) =>
    await ownerRead(
      async (operation) =>
        await readCatalog(marketId, { ...query, includeCategories: false, offset }, operation),
    );

  /** One pass over every page; false when the rows moved under it. */
  const pass = async (): Promise<boolean> => {
    let last: string | undefined;
    let reached: number | undefined = 0;
    while (reached !== undefined) {
      let from: number = Math.max(0, reached - 1);
      // oxlint-disable-next-line no-await-in-loop -- the next offset is known only from the page before
      let page = await readFrom(from, WALK_PAGE);
      let ids = productIds(page);
      if (last !== undefined && ids[0] !== last) {
        return false;
      }
      if (last !== undefined && ids.length === 1 && page.productsNextOffset === reached) {
        // The next product is too large to share a page: read it alone, then prove that nothing moved meanwhile.
        from = reached;
        // oxlint-disable-next-line no-await-in-loop -- the proof must follow the page
        page = await readFrom(from, WALK_PAGE);
        ids = productIds(page);
        // oxlint-disable-next-line no-await-in-loop -- the proof must follow the page
        const [before] = productIds(await readFrom(from - 1, { fields: "card", pageSize: 1 }));
        if (before !== last) {
          return false;
        }
      }
      last = ids.at(-1);
      // oxlint-disable-next-line no-await-in-loop -- pages are written in order
      reached = await visit(page, from, reached);
    }
    return true;
  };

  for (let walk = 1; walk <= WALKS; walk += 1) {
    // oxlint-disable-next-line no-await-in-loop -- a pass is repeated only after the one before it failed
    if (await pass()) {
      return { items: seen.size, products: products.size, variants };
    }
  }
  throw new Error("The catalogue kept moving while the feeds were read");
};
