import "server-only";
import { setImmediate as nextTurn } from "node:timers/promises";
import { lineGrossMinor } from "@app/merchandise/domain/order-totals";
import type { FeedProblemReason } from "@app/merchandise-storefront-contracts/feed-settings";
import { quantityTierForQuantity } from "@app/merchandise-storefront-contracts/merchandise-model";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Result, Schema, Struct } from "effect";
import { getBrandId } from "@/brand/market-policy";
import { dictionaryFor } from "@/i18n";
import type { StoreCurrency } from "@/lib/format";
import { getProductDescriptionParagraphs } from "@app/merchandise-storefront-contracts/storefront-seo";
import { projectCategories, projectProducts } from "@/ontos/catalog-projection";
import { readCatalog } from "@/ontos/catalog-server";
import type { CatalogFields, CatalogQuery } from "@/ontos/catalog-server";
import type { CatalogCategory, CatalogProduct, CatalogProductVariant } from "@/ontos/catalog-types";
import { inCatalogTurn } from "@/ontos/catalog-turn";
import { isImagePlaceholder } from "@/ontos/media-path";
import { storefrontRuntime } from "@/ontos/runtime";
import { amount, plainText } from "./feed-format";

/** The market a feed is built for (resolved through market.ts from the path segment). */
export interface FeedMarket {
  /** ISO 3166-1 alpha-2 codes of the countries the market sells to. */
  countries?: readonly string[];
  currency: StoreCurrency;
  locale: string;
  /** Absent only before any market exists (the whole published CZK catalogue). */
  marketId?: string;
}

/** One sellable offer of the shop: a variant of a product with variants, or a product without any. */
export interface FeedItem {
  /** Orderable without stock, e.g. AKROS "Na objednání"; Google exports it as backorder. */
  backorder: boolean;
  brand?: string;
  /** Root-first category names of the item's category in the market language. */
  categoryTrail: string[];
  /** The channel's own category, where the feed's settings map the item's category to one. */
  channelCategory?: string;
  currency: StoreCurrency;
  description?: string;
  /** The product's id for a variant (its variants form one group); absent for a product without variants. */
  groupId?: string;
  /** OntOS variant id (or product id of a product without variants): stable and unique. */
  id: string;
  /** Same-origin path (`/obrazky/…`) or absolute https URL; absent when OntOS has no photo. */
  imageSrc?: string;
  inStock: boolean;
  /** Sales units in the first orderable quantity. */
  minimumQuantity: number;
  /** Internal Czech page path with query (`/produkt/<slug>?variantDetail=<id>`); localize with `localizeHref`. */
  path: string;
  /** Price with VAT for the whole first orderable quantity, in minor units of `currency`. */
  priceMinor: number;
  productName: string;
  sku: string;
  stockCount: number;
  /** Product name and variant label. */
  title: string;
  /** Sales unit of `unitPriceMinor`, e.g. `ks` or `m`. */
  unit: string;
  /** Price with VAT of one sales unit, as the product page and its JSON-LD show it to a guest. */
  unitPriceMinor: number;
}

/** One offer as the walk found it, before a feed's own settings apply. */
export interface FeedOffer {
  /** Root-first ids of the offer's category and those above it. */
  categoryIds: string[];
  /** What a feed writes, or why no feed can carry the offer. */
  content: Result.Result<FeedItem, FeedProblemReason>;
  name: string;
  productId: string;
  sku: string;
  /** Absent for a product without variants. */
  variantId?: string;
}

/** Products a listing page reads; the owner's maximum (`StorefrontCatalogQuerySchema` pageSize). */
const CARD_PAGE_SIZE = 250;
/** Products a walk asks for per owner read: the owner's maximum; its variant budget ends a page sooner. */
const WALK_PAGE_SIZE = 250;
/**
 * Variants written in one go; between them the process answers shoppers. Counted in variants, not in products: ten large
 * products hold over a thousand, and every search and page typed meanwhile waited until all of them were written.
 */
export const WRITE_VARIANTS = 100;

export interface WalkTotals {
  /** Offers written to the feeds (a product with variants counts once per sellable variant). */
  items: number;
  products: number;
  /** Variant records the owner answered for the walk. */
  variants: number;
}

/** One owner read in its turn; its own deadline starts only then. */
const ownerRead = async <A>(work: (operation: Operation) => Promise<A>): Promise<A> =>
  await inCatalogTurn("crawler", async () => {
    const operation = storefrontRuntime.runSync(createOperation());
    try {
      return await work(operation);
    } finally {
      operation.dispose();
    }
  });

const realImage = (src: string | undefined): string | undefined =>
  src === undefined || src === "" || isImagePlaceholder(src) ? undefined : src;

interface CategoryTrail {
  ids: string[];
  names: string[];
}

const trailsOf = (categories: CatalogCategory[]) => {
  const byId = new Map(categories.map((category) => [category.id, category]));
  const trails = new Map<string, CategoryTrail>();
  return (id: string): CategoryTrail => {
    const held = trails.get(id);
    if (held !== undefined) {
      return held;
    }
    const trail: CategoryTrail = { ids: [], names: [] };
    const seen = new Set<string>();
    let current = byId.get(id);
    while (current !== undefined && !seen.has(current.id)) {
      seen.add(current.id);
      trail.ids.unshift(current.id);
      trail.names.unshift(current.name);
      current = current.parentId === null ? undefined : byId.get(current.parentId);
    }
    trails.set(id, trail);
    return trail;
  };
};

/**
 * The first lot is charged net first, not by multiplying the rounded gross unit shown on the detail. An offer without
 * such a price, or with an unknown stock, answers the reason.
 */
const lotPrice = (
  offer: CatalogProduct | CatalogProductVariant,
): Result.Result<number, FeedProblemReason> => {
  const { minimumQuantity, vatRate } = offer;
  if (offer.priceUnavailableReason !== undefined || offer.priceMinor <= 0) {
    return Result.fail("NO_PUBLIC_PRICE");
  }
  if (vatRate === undefined) {
    return Result.fail("NO_VAT_RATE");
  }
  if (offer.availabilityUnknown === true) {
    return Result.fail("UNKNOWN_AVAILABILITY");
  }
  const tiers = "priceTiers" in offer ? offer.priceTiers : offer.detail.priceTiers;
  const tier = quantityTierForQuantity(tiers, minimumQuantity);
  if (tier === undefined || tier.priceExcludingVatMinor <= 0) {
    return Result.fail("NO_PUBLIC_PRICE");
  }
  const total = lineGrossMinor(
    { quantity: minimumQuantity, unitPriceMinor: tier.priceExcludingVatMinor, vatRate },
    "NET_FIRST",
  );
  return total > 0 ? Result.succeed(total) : Result.fail("NO_PUBLIC_PRICE");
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
      backorder: !inStock && backorders,
      description: [sku, unitPrice, terms, !inStock && backorders ? onOrder : "", copy]
        .filter(Boolean)
        .join(" "),
      inStock,
    };
  };
};

type DescribeSale = ReturnType<typeof saleDescription>;

const variantTitle = (product: CatalogProduct, variant: CatalogProductVariant) =>
  variant.label === "" || variant.label === product.name
    ? product.name
    : `${product.name} ${variant.label}`;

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
  minimumQuantity: variant.minimumQuantity,
  path: variantPath(product, variant),
  priceMinor,
  sku: variant.sku,
  stockCount: variant.stockCount,
  title: variantTitle(product, variant),
  unit: variant.unit,
  unitPriceMinor: variant.priceMinor,
});

/** The offers of one projected product: its variants, or the product itself without variants. */
const feedOffersOf = (
  product: CatalogProduct,
  trailOf: (categoryId: string) => CategoryTrail,
  describe: DescribeSale,
): FeedOffer[] => {
  const { descriptionParagraphs } = product.detail;
  const paragraphs =
    descriptionParagraphs.length > 0 ? descriptionParagraphs : [product.description];
  const description =
    plainText(getProductDescriptionParagraphs(paragraphs).join(" ")) ??
    plainText(product.seoDescription);
  const trail = trailOf(product.categoryId);
  const shared: SharedFields = {
    brand: filled(product.brand),
    categoryTrail: trail.names,
    currency: product.currency,
    description,
    productName: product.name,
  };
  const offer = { categoryIds: trail.ids, productId: product.id };
  if (product.variantSummary.count === 0) {
    return [
      {
        ...offer,
        content: Result.map(lotPrice(product), (priceMinor) => ({
          ...shared,
          ...describe(product, product.currency, description ?? product.name),
          id: product.id,
          imageSrc: realImage(product.imageSrc),
          minimumQuantity: product.minimumQuantity,
          path: productPath(product),
          priceMinor,
          sku: product.sku,
          stockCount: product.stockCount,
          title: product.name,
          unit: product.unit,
          unitPriceMinor: product.priceMinor,
        })),
        name: product.name,
        sku: product.sku,
      },
    ];
  }
  return product.detail.variants.map((variant) => ({
    ...offer,
    content: Result.map(lotPrice(variant), (priceMinor) =>
      variantItem(product, variant, priceMinor, shared, describe),
    ),
    name: variantTitle(product, variant),
    sku: variant.sku,
    variantId: variant.id,
  }));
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
  const pages = Math.ceil((await cards(1)) / CARD_PAGE_SIZE);
  // Each waits for its own turn (`ownerRead`), so they are read one after another.
  await Promise.all(
    Array.from({ length: Math.max(0, pages - 1) }, async (_, index) => await cards(index + 2)),
  );
};

/** The shared projection drops inactive variants but does not carry publication flags. */
const unpublished = Schema.is(
  Schema.Struct({ id: Schema.String, published: Schema.Literal(false) }),
);
const withVariants = Schema.is(Schema.Struct({ variantRecords: Schema.Array(Schema.Unknown) }));
const withId = Schema.is(Schema.Struct({ id: Schema.String }));
/** The products in pieces to write in one go; a large product is cut into parts of its variants. */
const piecesOf = (rows: readonly unknown[]) => {
  let piece: unknown[] = [];
  let room = WRITE_VARIANTS;
  const pieces = [piece];
  for (const row of rows) {
    if (room <= 0) {
      piece = [];
      pieces.push(piece);
      room = WRITE_VARIANTS;
    }
    if (!withVariants(row) || row.variantRecords.length <= room) {
      piece.push(row);
      // A product without variants is written as one.
      room -= withVariants(row) ? Math.max(1, row.variantRecords.length) : 1;
    } else {
      for (let from = 0; from < row.variantRecords.length; from += WRITE_VARIANTS) {
        piece = [{ ...row, variantRecords: row.variantRecords.slice(from, from + WRITE_VARIANTS) }];
        pieces.push(piece);
      }
      room = 0;
    }
  }
  return pieces.filter((rowsOfPiece) => rowsOfPiece.length > 0);
};
const productIds = (page: Schema.JsonObject) => {
  const products: readonly unknown[] = Array.isArray(page.products) ? page.products : [];
  return products.flatMap((product) => (withId(product) ? [product.id] : []));
};
const hiddenVariants = (products: readonly unknown[]) =>
  new Set(
    products.flatMap((product) =>
      withVariants(product)
        ? product.variantRecords.flatMap((variant) => (unpublished(variant) ? [variant.id] : []))
        : [],
    ),
  );

/** Times a walk starts again when products moved between its pages. */
const WALKS = 3;
const WALK_PAGE = { fields: "full", pageSize: WALK_PAGE_SIZE } as const;

/**
 * Every sellable offer of the market, handed to `emit` page by page (never the whole catalogue at once), and after the
 * last page the offers no feed can carry. The owner cuts a page by its variant budget and names the next offset, so a
 * full walk is about ten reads, one after another.
 *
 * A product removed during the walk moves the rows behind it, and the next offset would then skip one. Each page
 * therefore starts at the last product of the page before it: another product there means the rows moved, and the walk
 * starts again, adding only offers it has not written. A catalogue that keeps moving fails the walk.
 */
export const walkCatalog = async (
  market: FeedMarket,
  emit: (offers: FeedOffer[]) => void,
): Promise<WalkTotals> => {
  const { locale, marketId } = market;
  const seen = new Set<string>();
  /** By offer id: a later pass may still find one of them sellable. */
  const unsellable = new Map<string, FeedOffer>();
  const products = new Set<string>();
  let variants = 0;
  const describe = saleDescription(locale);
  const trailOf = trailsOf(await readCategories(market));

  const write = (page: Schema.JsonObject, rows: readonly unknown[]) => {
    const hidden = hiddenVariants(rows);
    const fresh: FeedOffer[] = [];
    for (const product of projectProducts(Struct.assign(page, { products: rows }), locale)
      .products) {
      if (!products.has(product.id)) {
        products.add(product.id);
        variants += product.variantSummary.count;
      }
      for (const offer of feedOffersOf(product, trailOf, describe)) {
        const id = offer.variantId ?? offer.productId;
        if (seen.has(id) || hidden.has(id)) {
          continue;
        }
        if (Result.isFailure(offer.content)) {
          unsellable.set(id, offer);
        } else {
          seen.add(id);
          unsellable.delete(id);
          fresh.push(offer);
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
    const pieces = piecesOf(rows);
    let written = 0;
    while (written < pieces.length) {
      write(page, pieces[written]);
      written += 1;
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
      emit([...unsellable.values()]);
      return { items: seen.size, products: products.size, variants };
    }
  }
  throw new Error("The catalogue kept moving while the feeds were read");
};
