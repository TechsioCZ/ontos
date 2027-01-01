import {
  foldSearchText,
  readSearchQuery,
  technicalSearchText,
} from "@app/merchandise-storefront-contracts/search-text";
import { catalogNetMinor } from "@/lib/product-price";
import type { PublishedTitle } from "./articles";
import type { ProductGridItem } from "@/components/product-grid";
import type { Dictionary } from "@/i18n";
import type { StoreCurrency } from "@/lib/format";
import {
  getProductStockStatus,
  itemStockLabel,
  productStockTone,
  stockStatusLabel,
} from "@/lib/product-stock";
import { buildVariantSelectionHref } from "@/lib/product-variant-links";
import type {
  CatalogCategory,
  CatalogParameter,
  CatalogProduct,
  CatalogProductCard,
  CatalogProductVariant,
  CatalogSearchMatch,
  CatalogSearchVariantOffer,
} from "@/ontos/catalog-types";
import { matchesProductVariantSearch } from "@/lib/product-variant-search";
import { Struct } from "effect";

/** One header-search product suggestion returned by POST /api/ontos/search from live OntOS catalog records. */
export interface RemoteSearchSuggestion {
  currency: StoreCurrency;
  /** A variant group: the detail page pre-filters its variant table with the query. */
  hasVariants: boolean;
  imageSrc: string;
  name: string;
  /** AKROS keeps the detail link but advertises no amount for a backorder. */
  onOrder?: true;
  /** Unprefixed detail path: an exact variant hit opens `?variantIds=`, several hits the query-filtered table. */
  path?: string;
  /** The amount is net (an ERP PRE_TAX price) and is shown „bez DPH“; catalogue amounts include VAT. */
  priceExcludesVat?: true;
  priceIsFrom: boolean;
  priceMinor: number;
  /** Set when the price is missing, zero or in another currency; the suggestion then shows no amount. */
  priceUnavailableReason?: string;
  /** A signed-in customer's own price is not known (yet): no amount is shown, never the public one. */
  priceWithheld?: true;
  productId: string;
  slug: string;
  /** The stock line of the product's card by the shop's one stock rule, in the market language. */
  stockLabel: string;
  stockTone: ReturnType<typeof productStockTone>;
  /** The one concrete variant this suggestion stands for (single exact hit or a one-variant group). */
  variantLabel?: string;
  variantSku?: string;
}
/** One header-search category suggestion; the browser no longer holds the whole category tree. */
export interface RemoteCategorySuggestion {
  id: string;
  name: string;
  slug: string;
  /** Parent names, e.g. "Nerezový spojovací materiál › Šrouby". */
  trail: string;
}
export interface RemoteContentSuggestion {
  kind: "article" | "page";
  name: string;
  path: string;
}
export interface RemoteSearchResponse {
  categories?: RemoteCategorySuggestion[];
  content?: RemoteContentSuggestion[];
  items: RemoteSearchSuggestion[];
  /** Own prices of a signed-in customer are still to be read: the header asks once more with `prices`. */
  pricesPending?: true;
  total: number;
}

/** Kai's placeholder groups (a product literally named "AKCE") are not real goods. */
const isPlaceholderGroup = (name: string) => name.trim().toLocaleUpperCase("cs-CZ") === "AKCE";

/** Real products first; placeholder groups keep their place in the total but move to the end. */
export const placeholdersLast = <T extends { name: string }>(products: T[]): T[] => [
  ...products.filter((product) => !isPlaceholderGroup(product.name)),
  ...products.filter((product) => isPlaceholderGroup(product.name)),
];

/** Same matching and ranking as Kai's header search: exact name, then prefix, then substring. */
export const matchCategories = (
  categories: CatalogCategory[],
  getTrail: (category: CatalogCategory) => CatalogCategory[],
  query: string,
  limit = 4,
): RemoteCategorySuggestion[] => {
  const { needle } = readSearchQuery(query);
  if (needle === "") {
    return [];
  }
  const rank = (normalizedName: string) => {
    if (normalizedName === needle) {
      return 0;
    }
    return normalizedName.startsWith(needle) ? 1 : 2;
  };
  const matches: { category: CatalogCategory; normalizedName: string }[] = [];
  for (const category of categories) {
    const normalizedName = technicalSearchText(category.name);
    if (normalizedName.includes(needle)) {
      matches.push({ category, normalizedName });
    }
  }
  return matches
    .toSorted((left, right) => rank(left.normalizedName) - rank(right.normalizedName))
    .slice(0, limit)
    .map(({ category }) => ({
      id: category.id,
      name: category.name,
      slug: category.slug,
      trail: getTrail(category)
        .slice(0, -1)
        .map((parent) => parent.name)
        .join(" › "),
    }));
};

/** Articles and pages whose title, or an article's perex, holds the query; title matches come first. */
export const matchContent = (
  titles: readonly PublishedTitle[],
  query: string,
  limit = 4,
): RemoteContentSuggestion[] => {
  const { needle } = readSearchQuery(query);
  if (needle === "") {
    return [];
  }
  const holds = (text: string) => technicalSearchText(text).includes(needle);
  const byTitle = titles.filter(({ title }) => holds(title));
  const byPerex = titles.filter(
    ({ perex, title }) => perex !== undefined && !holds(title) && holds(perex),
  );
  return [...byTitle, ...byPerex]
    .slice(0, limit)
    .map(({ kind, path, title }) => ({ kind, name: title, path }));
};

/** Variants of one search hit, from a full OntOS product read (cards carry no variant records). */
export interface SearchVariantMatch {
  /** Kai's rule: exact SKU hits win, a product-level match needs no variant, else every matching variant. */
  matching: CatalogProductVariant[];
  /** The product's only variant, when it has exactly one. */
  only?: CatalogProductVariant;
}

const parameterText = (parameters: CatalogParameter[]) =>
  parameters.map(({ label, unit, value }) => `${label} ${value} ${unit}`).join(" ");

/** Which variants of a full product record a search query points at (same rule as Kai's catalog search). */
export const matchSearchVariants = (product: CatalogProduct, query: string): SearchVariantMatch => {
  const read = readSearchQuery(query);
  const { variants } = product.detail;
  const only = variants.length === 1 ? variants[0] : undefined;
  if (read.words.length === 0) {
    return { matching: [], only };
  }
  const matchingVariants = variants.filter((variant) => matchesProductVariantSearch(variant, read));
  const exactSkuMatches = matchingVariants.filter(
    (variant) => foldSearchText(variant.sku) === read.literal,
  );
  if (exactSkuMatches.length > 0) {
    return { matching: exactSkuMatches, only };
  }
  const productMatches = technicalSearchText(
    `${product.name} ${product.sku} ${product.description} ${parameterText(product.detail.parameters)}`,
  ).includes(read.needle);
  return { matching: productMatches ? [] : matchingVariants, only };
};

type SearchHitMatch = SearchVariantMatch | CatalogSearchMatch;
type SearchPresentationVariant = CatalogProductVariant | CatalogSearchVariantOffer;
const matchCount = (match: SearchHitMatch): number => {
  if ("matching" in match) {
    return match.matching.length;
  }
  if (match.kind === "single") {
    return 1;
  }
  return match.kind === "multiple" ? match.count : 0;
};
const singleVariant = (match: SearchHitMatch): SearchPresentationVariant | undefined => {
  if ("matching" in match) {
    return match.matching.length === 1 ? match.matching[0] : undefined;
  }
  return match.kind === "single" ? match.variant : undefined;
};
const onlyVariant = (match: SearchHitMatch): SearchPresentationVariant | undefined => {
  if ("matching" in match) {
    return match.only;
  }
  return match.kind === "product" || match.kind === "unattributed" ? match.onlyVariant : undefined;
};

/**
 * One verified match opens exactly that variant; several open the query-filtered table. Known product and
 * unattributed matches open base detail. The absent-evidence filter fallback is only for legacy callers;
 * server search rejects missing compact evidence before building presentation.
 */
export const searchHitPath = (
  slug: string,
  query: string,
  hasVariants: boolean,
  match?: SearchHitMatch,
): string => {
  const filtered = `/produkt/${slug}?${new URLSearchParams({ variant: query.trim() })}#product-variants`;
  if (!match) {
    return hasVariants ? filtered : `/produkt/${slug}`;
  }
  const variant = singleVariant(match);
  if (variant) {
    return buildVariantSelectionHref(slug, [variant.id]);
  }
  return matchCount(match) > 1 ? filtered : `/produkt/${slug}`;
};

const variantNetMinor = (variant: SearchPresentationVariant) =>
  "priceTiers" in variant
    ? variant.priceTiers.find((tier) => tier.priceMinor === variant.priceMinor)
        ?.priceExcludingVatMinor
    : variant.priceExcludingVatMinor;

const suggestionAmounts = (
  product: CatalogProduct,
  variant: SearchPresentationVariant | undefined,
  akros: { readonly business: boolean } | undefined,
  stock: ReturnType<typeof getProductStockStatus>,
) => {
  const gross = variant?.priceMinor ?? product.priceMinor;
  if (akros && gross > 0 && (stock === "out-of-stock" || stock === "below-package")) {
    return { onOrder: true as const, priceMinor: 0 };
  }
  if (akros?.business === true && gross > 0) {
    const net = variant ? variantNetMinor(variant) : catalogNetMinor(product);
    if (net !== undefined) {
      return { priceExcludesVat: true as const, priceMinor: net };
    }
  }
  return { priceMinor: gross };
};

/** One card plus owner evidence; a true only-variant fallback changes header presentation, not routing. */
export const toRemoteSuggestion = (
  product: CatalogProduct,
  query: string,
  dictionary: Dictionary,
  match?: SearchHitMatch,
  /** AKROS only: whether the visitor buys for a company. */
  akros?: { readonly business: boolean },
  formatLocale = "cs-CZ",
): RemoteSearchSuggestion => {
  const hasVariants = product.variantSummary.count > 0;
  const variant = match
    ? (singleVariant(match) ?? (matchCount(match) === 0 ? onlyVariant(match) : undefined))
    : undefined;
  const priceUnavailableReason = variant
    ? variant.priceUnavailableReason
    : product.priceUnavailableReason;
  // The suggestion's own unit: the variant it stands for, else the product (a group's owner aggregate).
  const unit = variant ?? product;
  const stock = getProductStockStatus(unit);
  const amounts = suggestionAmounts(product, variant, akros, stock);
  let stockLabel: string;
  if (amounts.onOrder === true) {
    stockLabel = dictionary.product.onOrder;
  } else if (akros?.business === true) {
    stockLabel = itemStockLabel(dictionary, unit, {
      brand: "akros",
      business: true,
      formatLocale,
    });
  } else {
    stockLabel = stockStatusLabel(dictionary, stock, unit.belowPackage, unit.unit);
  }
  const suggestion: RemoteSearchSuggestion = {
    ...amounts,
    currency: product.currency,
    hasVariants,
    imageSrc: variant?.imageSrc ?? product.imageSrc,
    name: product.name,
    // A group of several variants has no single price: the suggestion shows the variant-price prompt.
    priceIsFrom: !variant && product.variantSummary.count > 1,
    productId: product.id,
    slug: product.slug,
    stockLabel,
    stockTone: productStockTone(stock),
  };
  if (priceUnavailableReason !== undefined && priceUnavailableReason !== "") {
    suggestion.priceUnavailableReason = priceUnavailableReason;
  }
  if (variant) {
    suggestion.variantLabel = variant.label;
    suggestion.variantSku = variant.sku;
  }
  if (query.trim()) {
    suggestion.path = searchHitPath(product.slug, query, hasVariants, match);
  }
  return suggestion;
};

/** The suggestion without its public amount: a signed-in customer's own price is still to be read, or cannot be. */
export const withheldPrice = (
  suggestion: RemoteSearchSuggestion,
  state: "pending" | "unavailable",
): RemoteSearchSuggestion =>
  suggestion.onOrder === true || suggestion.priceUnavailableReason !== undefined
    ? suggestion
    : {
        ...Struct.omit(suggestion, ["priceExcludesVat", "priceWithheld"]),
        priceMinor: 0,
        ...(state === "pending"
          ? { priceWithheld: true }
          : { priceUnavailableReason: "missing-price" }),
      };

/**
 * One search-results card. A single matching variant shows that variant's image, price and stock and opens it
 * exactly; several matching variants open the query-filtered table. Without `match` a group keeps the filter link.
 */
export const toSearchGridItem = (
  summary: CatalogProductCard,
  query: string,
  dictionary: Dictionary,
  match?: SearchHitMatch,
): ProductGridItem => {
  if (!summary.hasVariants) {
    return summary;
  }
  const detailHref = searchHitPath(summary.slug, query, true, match);
  if (!match || matchCount(match) === 0) {
    return { ...summary, detailHref };
  }
  if (matchCount(match) > 1) {
    return {
      ...summary,
      detailHref,
      searchMatchLabel: dictionary.search.matchingVariants(matchCount(match)),
    };
  }
  const variant = singleVariant(match);
  if (!variant) {
    throw new TypeError("A single search match must identify its variant.");
  }
  const rest = Struct.omit(summary, [
    "originalPriceMinor",
    "priceExcludingVatMinor",
    "priceUnavailableReason",
  ]);
  const stock: Extract<ProductGridItem["stock"], { kind: "quantity" }> = {
    kind: "quantity",
    minimumQuantity: variant.minimumQuantity,
    status: getProductStockStatus(variant),
    stockCount: variant.stockCount,
    unit: variant.unit,
  };
  if (variant.packageQuantity !== undefined) {
    stock.packageQuantity = variant.packageQuantity;
  }
  if (variant.quantityStep !== undefined) {
    stock.quantityStep = variant.quantityStep;
  }
  if (variant.belowPackage) {
    stock.belowPackage = variant.belowPackage;
  }
  const item: ProductGridItem = {
    ...rest,
    detailHref,
    imageSrc: variant.imageSrc ?? summary.imageSrc,
    priceIsFrom: false,
    priceMinor: variant.priceMinor,
    productName: summary.name,
    searchMatchLabel: dictionary.search.variantMatch(variant.label, variant.sku),
    stock,
    variantId: variant.id,
    variantLabel: variant.label,
  };
  if (variant.originalPriceMinor !== undefined) {
    item.originalPriceMinor = variant.originalPriceMinor;
  }
  const netMinor = variantNetMinor(variant);
  if (netMinor !== undefined) {
    item.priceExcludingVatMinor = netMinor;
  }
  if (variant.priceUnavailableReason !== undefined && variant.priceUnavailableReason !== "") {
    item.priceUnavailableReason = variant.priceUnavailableReason;
  }
  return item;
};
