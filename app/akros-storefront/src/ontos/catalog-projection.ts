import {
  currencyOf,
  MarketCurrencySchema,
} from "@app/merchandise-storefront-contracts/market-offers";
import {
  ProfileCuttingSchema,
  WarehouseDisplaySchema,
} from "@app/merchandise-storefront-contracts/merchandise-model";
import {
  displayNameOf,
  isTranslatedLocale,
  LocalizedNamesSchema,
  LocalizedVariantNamesSchema,
  slugOf,
  TRANSLATED_LOCALES,
} from "@app/merchandise-storefront-contracts/localized-names";
import type { LocalizedNames } from "@app/merchandise-storefront-contracts/localized-names";
import { Option, Predicate, Schema, SchemaTransformation } from "effect";
import { flow, identity } from "effect/Function";
import { priceUnavailableCode } from "@/lib/format";
import type { MoneyFormat, StoreCurrency } from "@/lib/format";
import { imagePlaceholder, isImagePlaceholder, productMediaPath } from "./media-path";
import { purchaseConstraints } from "./purchase-constraints";
import {
  isStraightMetreGoods,
  variantParcelWeightGrams,
} from "@app/merchandise-storefront-contracts/akros-shipping";
import { sourceUnitWeightKg } from "./variant-weights";
import { assertCategoryForest } from "@app/merchandise/domain/category-forest";
import { firstOrderableQuantity } from "@app/merchandise-storefront-contracts/order-quantity";
import type {
  CatalogVariantSummary,
  CatalogData,
  CategoryData,
  CatalogCategory,
  CatalogParameter,
  CatalogPriceTier,
  CatalogProduct,
  CatalogProductVariant,
  CatalogPurchaseProduct,
  CatalogPageVariant,
  CatalogPurchaseVariant,
  CatalogSearchMatch,
  CatalogSearchVariantOffer,
  LocaleSlugs,
} from "@/ontos/catalog-types";

const parseNumber = flow(Schema.decodeUnknownOption(Schema.Finite), Option.getOrUndefined);
const parseText = flow(Schema.decodeUnknownOption(Schema.String), Option.getOrUndefined);
const parsedNumber = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.UndefinedOr(Schema.Finite),
    SchemaTransformation.transform<number | undefined, unknown>({
      decode: parseNumber,
      encode: identity,
    }),
  ),
);
const parsedText = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.UndefinedOr(Schema.String),
    SchemaTransformation.transform<string | undefined, unknown>({
      decode: parseText,
      encode: identity,
    }),
  ),
);
const orderQuantityModeOf = flow(
  Schema.decodeUnknownOption(Schema.Literals(["MINIMUM_MULTIPLE", "LEGACY_PACKAGES"])),
  Option.getOrUndefined,
);

/** The market a storefront catalog read was answered for. */
export interface CatalogMarket {
  /** false: the market has no offer yet, so the read carries no products. */
  configured: boolean;
  currency: StoreCurrency;
  marketCode: string;
  marketId: string;
}
const marketSchema = Schema.Struct({
  configured: Schema.optional(Schema.Unknown),
  currency: MarketCurrencySchema,
  marketCode: Schema.optionalKey(parsedText),
  marketId: Schema.String,
});
/** A bounded client payload: do not serialize product.detail.variants through the product prop too. */
export const purchaseProductOf = (product: CatalogProduct): CatalogPurchaseProduct => {
  const purchase: CatalogPurchaseProduct = {
    availabilityUnknown: product.availabilityUnknown,
    belowPackage: product.belowPackage,
    detail: { priceTiers: product.detail.priceTiers },
    id: product.id,
    imageAlt: product.imageAlt,
    imageSrc: product.imageSrc,
    minimumQuantity: product.minimumQuantity,
    name: product.name,
    netWeight: product.netWeight,
    packageQuantity: product.packageQuantity,
    priceMinor: product.priceMinor,
    priceUnavailableReason: product.priceUnavailableReason,
    quantityStep: product.quantityStep,
    sku: product.sku,
    slug: product.slug,
    stockCount: product.stockCount,
    unit: product.unit,
    vatRate: product.vatRate,
  };
  if (product.customerPrice) {
    purchase.customerPrice = product.customerPrice;
  }
  return purchase;
};

export const purchaseVariantOf = ({
  isAction: _isAction,
  isNew: _isNew,
  isRecommended: _isRecommended,
  isSale: _isSale,
  sourceId: _sourceId,
  vatRate: _vatRate,
  ...purchase
}: CatalogProductVariant): CatalogPageVariant => purchase;

/** The row as the price action sends it, after its price and its stock were looked up by the Catalog id. */
export const sentVariantOf = ({
  catalogVariantId: _catalogVariantId,
  customerPrice,
  discountsExcluded: _discountsExcluded,
  ...sent
}: CatalogPageVariant): CatalogPurchaseVariant => {
  if (customerPrice === undefined) {
    return sent;
  }
  const { catalogVariantId: _pricedVariantId, ...price } = customerPrice;
  return { ...sent, customerPrice: price };
};

/** Parse each optional owner field independently: one malformed field must not discard its row. */
const sourceSchema = Schema.Struct({
  active: Schema.optionalKey(Schema.Unknown),
  availability: Schema.optionalKey(parsedText),
  brand: Schema.optionalKey(parsedText),
  catalogProductId: Schema.optionalKey(parsedText),
  catalogVariantId: Schema.optionalKey(parsedText),
  categories: Schema.optionalKey(Schema.Unknown),
  categoryId: Schema.optionalKey(parsedText),
  configured: Schema.optionalKey(Schema.Unknown),
  count: Schema.optionalKey(parsedNumber),
  currency: Schema.optionalKey(parsedText),
  currentPriceMinor: Schema.optionalKey(parsedNumber),
  cutting: Schema.optionalKey(Schema.Unknown),
  description: Schema.optionalKey(parsedText),
  descriptionParagraphs: Schema.optionalKey(Schema.Unknown),
  detail: Schema.optionalKey(Schema.Unknown),
  discountsExcluded: Schema.optionalKey(Schema.Boolean),
  documents: Schema.optionalKey(Schema.Unknown),
  featuredPosition: Schema.optionalKey(parsedNumber),
  firstOrderableQuantity: Schema.optionalKey(parsedNumber),
  flags: Schema.optionalKey(Schema.Unknown),
  gallery: Schema.optionalKey(Schema.Unknown),
  grossPriceMinor: Schema.optionalKey(parsedNumber),
  heading: Schema.optionalKey(parsedText),
  heightMm: Schema.optionalKey(parsedNumber),
  homepageFeaturedProductIds: Schema.optionalKey(Schema.Unknown),
  id: Schema.optionalKey(parsedText),
  imageAlt: Schema.optionalKey(parsedText),
  imageSrc: Schema.optionalKey(parsedText),
  isAction: Schema.optionalKey(Schema.Unknown),
  isNew: Schema.optionalKey(Schema.Unknown),
  isRecommended: Schema.optionalKey(Schema.Unknown),
  isSale: Schema.optionalKey(Schema.Unknown),
  label: Schema.optionalKey(parsedText),
  labels: Schema.optionalKey(Schema.Unknown),
  lengthMm: Schema.optionalKey(parsedNumber),
  localized: Schema.optionalKey(Schema.Unknown),
  longDescription: Schema.optionalKey(parsedText),
  market: Schema.optionalKey(Schema.Unknown),
  marketCode: Schema.optionalKey(parsedText),
  marketId: Schema.optionalKey(parsedText),
  minGrossPriceMinor: Schema.optionalKey(parsedNumber),
  minimumQuantity: Schema.optionalKey(parsedNumber),
  minNetPriceMinor: Schema.optionalKey(parsedNumber),
  name: Schema.optionalKey(parsedText),
  orderQuantityMode: Schema.optionalKey(Schema.Unknown),
  originalPriceMinor: Schema.optionalKey(parsedNumber),
  packageQuantity: Schema.optionalKey(parsedNumber),
  page: Schema.optionalKey(parsedNumber),
  pageSize: Schema.optionalKey(parsedNumber),
  parameters: Schema.optionalKey(Schema.Unknown),
  parentId: Schema.optionalKey(parsedText),
  position: Schema.optionalKey(parsedNumber),
  priceExcludingVatMinor: Schema.optionalKey(parsedNumber),
  priceMinor: Schema.optionalKey(parsedNumber),
  priceTiers: Schema.optionalKey(Schema.Unknown),
  products: Schema.optionalKey(Schema.Unknown),
  productsNextOffset: Schema.optionalKey(parsedNumber),
  published: Schema.optionalKey(Schema.Unknown),
  relatedProductIds: Schema.optionalKey(Schema.Unknown),
  revision: Schema.optionalKey(parsedNumber),
  searchMatch: Schema.optionalKey(Schema.Unknown),
  seoDescription: Schema.optionalKey(parsedText),
  seoTitle: Schema.optionalKey(parsedText),
  shortDescription: Schema.optionalKey(parsedText),
  sku: Schema.optionalKey(parsedText),
  slug: Schema.optionalKey(parsedText),
  sourceId: Schema.optionalKey(parsedText),
  sourceOrderMultiple: Schema.optionalKey(parsedNumber),
  sourceUnit: Schema.optionalKey(parsedText),
  stockOnHand: Schema.optionalKey(parsedNumber),
  stockTracked: Schema.optionalKey(Schema.Unknown),
  title: Schema.optionalKey(parsedText),
  total: Schema.optionalKey(parsedNumber),
  unit: Schema.optionalKey(parsedText),
  units: Schema.optionalKey(Schema.Unknown),
  url: Schema.optionalKey(parsedText),
  value: Schema.optionalKey(parsedText),
  variantRecords: Schema.optionalKey(Schema.Unknown),
  variantSummary: Schema.optionalKey(Schema.Unknown),
  vatRate: Schema.optionalKey(parsedNumber),
  warehouseDisplay: Schema.optionalKey(Schema.Unknown),
  weightGrams: Schema.optionalKey(parsedNumber),
  widthMm: Schema.optionalKey(parsedNumber),
});
type CatalogSource = typeof sourceSchema.Type;
const sourceInputSchema = Schema.StructWithRest(sourceSchema, [
  Schema.Record(Schema.String, Schema.Unknown),
]);
type CatalogInput = typeof sourceInputSchema.Encoded;
const flagFields = new Set(["isAction", "isNew", "isRecommended", "isSale", "labels"]);
const decodeSource = Schema.decodeUnknownOption(sourceInputSchema);
// Owner rows may be arrays with named fields; flag spreads read only own enumerable fields.
const recordOf = flow(
  Schema.decodeUnknownOption(Schema.declare(Predicate.isObjectOrArray)),
  Option.flatMap((source) =>
    decodeSource(
      Object.fromEntries(
        Object.keys(sourceSchema.fields).flatMap((key) => {
          if (
            flagFields.has(key) &&
            Object.getOwnPropertyDescriptor(source, key)?.enumerable !== true
          ) {
            return [];
          }
          return Predicate.hasProperty(source, key) ? [[key, source[key]]] : [];
        }),
      ),
    ),
  ),
  Option.getOrElse((): CatalogSource => ({})),
);
const marketOf = flow(
  recordOf,
  Schema.decodeUnknownOption(marketSchema),
  Option.map((raw): CatalogMarket => ({
    configured: raw.configured !== false,
    currency: raw.currency,
    marketCode: raw.marketCode ?? "",
    marketId: raw.marketId,
  })),
  Option.getOrUndefined,
);

const rows = flow(
  Schema.decodeUnknownOption(Schema.Array(Schema.Unknown)),
  Option.getOrElse(() => []),
  (values) =>
    values.flatMap((value) => (Predicate.isObjectOrArray(value) ? [recordOf(value)] : [])),
);
const text = (value: string | undefined, fallback = ""): string => value ?? fallback;

// Other-language names: a malformed set is read as none, so the Czech name shows (never a broken row).
const localizedNamesOf = flow(
  Schema.decodeUnknownOption(LocalizedNamesSchema),
  Option.getOrUndefined,
);
const localizedVariantNamesOf = flow(
  Schema.decodeUnknownOption(LocalizedVariantNamesSchema),
  Option.getOrUndefined,
);
/**
 * The name of a product, variant or category in the request language. A record without its own name in that language
 * shows its Czech name: the honest fallback for a name the ERP does not hold, never a translation.
 */
const nameIn = (record: CatalogSource, fallback: string, locale: string | undefined): string =>
  displayNameOf(
    { localized: localizedVariantNamesOf(record.localized), name: text(record.name, fallback) },
    locale,
  );
/** Whether the record has its own name in the request language (then its alt text and heading follow it). */
const hasOwnName = (localized: LocalizedNames | undefined, locale: string | undefined) =>
  isTranslatedLocale(locale) && localized?.[locale] !== undefined;
/** Every shop language's slug; a language without the record's own name keeps the Czech slug. */
const alternateSlugsOf = (slug: string, localized: LocalizedNames | undefined): LocaleSlugs => ({
  cs: slug,
  ...Object.fromEntries(
    TRANSLATED_LOCALES.map((locale) => [locale, slugOf({ localized, slug }, locale)] as const),
  ),
});
const strings = flow(
  Schema.decodeUnknownOption(Schema.Array(Schema.Unknown)),
  Option.getOrElse(() => []),
  (values): string[] => values.flatMap((value) => (Predicate.isString(value) ? [value] : [])),
);
/** Trimmed non-empty text, else undefined (blank owner fields fall through). */
const filled = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? undefined : trimmed;
};
const documentsOf = (documents: CatalogSource[]): { label: string; url: string }[] =>
  documents.flatMap((document) => {
    const url = text(document.url).trim();
    if (!url.startsWith("https://") && !(url.startsWith("/") && !url.startsWith("//"))) {
      return [];
    }
    return [
      {
        label: filled(document.label) ?? filled(document.name) ?? filled(document.title) ?? url,
        url,
      },
    ];
  });
const parameters = (records: CatalogSource[]): CatalogParameter[] =>
  records.flatMap((parameter) =>
    (parameter.label?.trim() ?? "") === ""
      ? []
      : [
          {
            label: text(parameter.label),
            unit: text(parameter.unit),
            value: text(parameter.value),
          },
        ],
  );

const imageHosts = (): Set<string> =>
  new Set([
    "www.akros.cz",
    ...(process.env.STOREFRONT_IMAGE_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean),
  ]);
/** Only images next/image can serve: same-origin "/…" paths or https on a configured host. */
export const safeImage = (v: string | undefined): string | undefined => {
  const src = text(v).trim();
  if (!src) {
    return undefined;
  }
  // Product data may still store the placeholder's original path; serve the brand-neutral one.
  if (isImagePlaceholder(src)) {
    return imagePlaceholder;
  }
  if (src.startsWith("/") && !src.startsWith("//")) {
    return src;
  }
  try {
    const url = new URL(src);
    if (url.protocol !== "https:" || !imageHosts().has(url.hostname)) {
      return undefined;
    }
    if (url.hostname === "www.akros.cz" && !url.pathname.startsWith("/data/")) {
      return undefined;
    }
    return src;
  } catch {
    return undefined;
  }
};
const flags = (record: CatalogSource) => {
  const nested = recordOf(record.flags);
  const p = { ...record, ...nested };
  const labels = strings(p.labels);
  return {
    isAction: p.isAction === true || labels.includes("action"),
    isNew: p.isNew === true || labels.includes("new"),
    isRecommended: p.isRecommended === true || labels.includes("recommended"),
    isSale: p.isSale === true || labels.includes("sale"),
  };
};
/** `description` is the owner's authoritative text; paragraphs are only a fallback when it is empty. */
const paragraphsOf = (record: CatalogSource): string[] => {
  const description = text(record.description).trim();
  if (description) {
    return description
      .split(/\n\s*\n/u)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean);
  }
  const detail = recordOf(record.detail);
  return strings(record.descriptionParagraphs ?? detail.descriptionParagraphs).flatMap(
    (paragraph) => {
      const trimmed = paragraph.trim();
      return trimmed === "" ? [] : [trimmed];
    },
  );
};

/**
 * Prices are sold only in the market currency (`storefrontCatalog.market.currency`, CZK without a market);
 * a product priced in anything else is shown as „cena není dostupná“. The reason is a language-neutral code
 * (`priceUnavailableCode`), worded at render time in the request's language (`priceUnavailableText`).
 */
const priceUnavailableReason = priceUnavailableCode;
/** Owner availability: UNKNOWN, untracked stock or a missing value is never shown as „skladem“. */
const isAvailabilityUnknown = (availability: string | undefined, stockTracked: boolean): boolean =>
  !stockTracked || !["IN_STOCK", "LOW_STOCK", "OUT_OF_STOCK"].includes(text(availability));
/** Sellable quantity from the owner ledger; OUT_OF_STOCK is 0 whatever the raw count says. */
const stockOf = (stockOnHand: number | undefined, availability: string | undefined): number =>
  text(availability) === "OUT_OF_STOCK" ? 0 : Math.max(0, stockOnHand ?? 0);
/**
 * Stock OntOS holds but does not sell (OUT_OF_STOCK): less than the unit's first orderable quantity,
 * its minimum rounded up to whole packages (the owner's own rule). Shown „Skladem 6 ks, prodej po
 * 10 ks“, never bought (its `stockOf` stays 0). A group of several variants has no one first order;
 * any other OUT_OF_STOCK stays „Není skladem“.
 */
const belowPackageOf = (
  availability: string | undefined,
  stockOnHand: number | undefined,
  firstOrderable: number | undefined,
): Pick<CatalogProduct, "belowPackage"> => {
  const stock = stockOnHand ?? 0;
  if (text(availability) !== "OUT_OF_STOCK" || stock <= 0) {
    return {};
  }
  if (firstOrderable === undefined) {
    return { belowPackage: { stockOnHand: stock } };
  }
  return stock < firstOrderable
    ? { belowPackage: { firstOrderableQuantity: firstOrderable, stockOnHand: stock } }
    : {};
};
const inventoryOf = (
  availability: string | undefined,
  stockOnHand: number | undefined,
  stockTracked: boolean,
  firstOrderable: number | undefined,
): Pick<CatalogProduct, "stockCount" | "availabilityUnknown" | "belowPackage"> => {
  if (isAvailabilityUnknown(availability, stockTracked)) {
    return { availabilityUnknown: true, stockCount: 0 };
  }
  return {
    stockCount: stockOf(stockOnHand, availability),
    ...belowPackageOf(availability, stockOnHand, firstOrderable),
  };
};
const dedupeTiers = (tiers: CatalogPriceTier[]): CatalogPriceTier[] =>
  [...new Map(tiers.map((tier) => [tier.minimumQuantity, tier] as const)).values()].toSorted(
    (a, b) => a.minimumQuantity - b.minimumQuantity,
  );

/** A broken search contract must become an outage, never a guessed identity or market price. */
export class CatalogSearchMatchError extends Error {
  readonly code = "catalog_search_match_malformed";
  constructor() {
    super("OntOS search match evidence is missing or malformed");
    this.name = "CatalogSearchMatchError";
  }
}
const invalidSearchMatch = (): never => {
  throw new CatalogSearchMatchError();
};
const searchMinorSchema = Schema.Finite.check(
  Schema.makeFilter(Number.isSafeInteger),
  Schema.isGreaterThanOrEqualTo(0),
);
const searchOfferSchema = Schema.Struct({
  availability: Schema.Literals(["IN_STOCK", "LOW_STOCK", "OUT_OF_STOCK", "UNKNOWN"]),
  currency: MarketCurrencySchema,
  displayPriceExcludingVatMinor: Schema.optional(searchMinorSchema),
  grossPriceMinor: searchMinorSchema,
  id: Schema.String.check(Schema.makeFilter((id) => id.trim() !== "")),
  imageSrc: Schema.optional(Schema.String),
  localized: Schema.optional(Schema.Unknown),
  minimumQuantity: Schema.optional(Schema.Finite),
  name: Schema.String,
  orderQuantityMode: Schema.optional(Schema.Literals(["MINIMUM_MULTIPLE", "LEGACY_PACKAGES"])),
  originalPriceMinor: Schema.optional(searchMinorSchema),
  packageQuantity: Schema.optional(Schema.Finite),
  priceMinor: searchMinorSchema,
  sku: Schema.String,
  sourceUnit: Schema.optional(Schema.String),
  stockOnHand: Schema.Finite,
  unit: Schema.String,
});
// The owner contract rejects extra enumerable string keys, not symbols or inherited fields.
const searchRecordSchema = (fields: ReadonlySet<string>) =>
  Schema.declare(Predicate.isObject).check(
    Schema.makeFilter((source) => Object.keys(source).every((key) => fields.has(key))),
  );
const readSearchOffer = flow(
  Schema.decodeUnknownOption(
    searchRecordSchema(new Set(Object.keys(searchOfferSchema.fields))).pipe(
      Schema.decodeTo(searchOfferSchema),
    ),
  ),
  Option.getOrElse(invalidSearchMatch),
);
const searchMatchSchema = Schema.Struct({
  count: Schema.optional(Schema.Finite),
  kind: Schema.Literals(["single", "multiple", "product", "unattributed"]),
  onlyVariant: Schema.optionalKey(Schema.Unknown),
  variant: Schema.optionalKey(Schema.Unknown),
});
const readSearchMatch = flow(
  Schema.decodeUnknownOption(
    searchRecordSchema(new Set(Object.keys(searchMatchSchema.fields))).pipe(
      Schema.decodeTo(searchMatchSchema),
    ),
  ),
  Option.getOrElse(invalidSearchMatch),
);

const positive = (value: number | undefined): number | undefined =>
  value !== undefined && value > 0 ? value : undefined;

/** Project only the approved singleton fields, with the same presentation rules as full variants. */
const searchOfferOf = (
  raw: typeof searchOfferSchema.Type,
  product: CatalogSource,
  money: MoneyFormat,
  locale: string | undefined,
): CatalogSearchVariantOffer => {
  if (raw.currency !== money.currency) {
    return invalidSearchMatch();
  }
  const minimum = raw.minimumQuantity ?? 1;
  const packageQuantity = positive(raw.packageQuantity);
  const priceIssue = priceUnavailableReason(
    raw.grossPriceMinor,
    raw.priceMinor,
    raw.currency,
    money,
  );
  const offer: CatalogSearchVariantOffer = {
    currency: raw.currency,
    id: raw.id,
    imageSrc: productMediaPath(text(product.id), raw.imageSrc ?? "") ?? safeImage(raw.imageSrc),
    label: displayNameOf(
      { localized: localizedVariantNamesOf(raw.localized), name: raw.name },
      locale,
    ),
    packageQuantity,
    priceMinor: priceIssue === undefined ? raw.grossPriceMinor : 0,
    sku: raw.sku,
    unit: raw.sourceUnit ?? raw.unit,
    ...inventoryOf(
      raw.availability,
      raw.stockOnHand,
      product.stockTracked !== false,
      firstOrderableQuantity({
        minimumQuantity: minimum,
        orderQuantityMode: raw.orderQuantityMode,
        packageQuantity,
      }),
    ),
    ...purchaseConstraints(minimum, packageQuantity, raw.orderQuantityMode),
  };
  if (priceIssue === undefined) {
    if (raw.displayPriceExcludingVatMinor !== undefined) {
      offer.priceExcludingVatMinor = raw.displayPriceExcludingVatMinor;
    }
    if (raw.originalPriceMinor !== undefined && raw.originalPriceMinor > raw.grossPriceMinor) {
      offer.originalPriceMinor = raw.originalPriceMinor;
    }
  } else {
    offer.priceUnavailableReason = priceIssue;
  }
  if (raw.orderQuantityMode === "MINIMUM_MULTIPLE") {
    offer.orderQuantityMode = raw.orderQuantityMode;
  }
  return offer;
};

const validateProductMatch = (raw: typeof searchMatchSchema.Type, count: number): void => {
  if (
    raw.variant !== undefined ||
    raw.count !== undefined ||
    (raw.onlyVariant !== undefined && count !== 1) ||
    (count === 1 && raw.onlyVariant === undefined)
  ) {
    invalidSearchMatch();
  }
};

const searchMatchOf = (
  raw: typeof searchMatchSchema.Type,
  product: CatalogSource,
  money: MoneyFormat,
  count: number,
  locale: string | undefined,
): CatalogSearchMatch => {
  if (!Number.isSafeInteger(count) || count < 0) {
    return invalidSearchMatch();
  }
  switch (raw.kind) {
    case "single": {
      if (count < 1 || raw.count !== undefined || raw.onlyVariant !== undefined) {
        return invalidSearchMatch();
      }
      return {
        kind: "single",
        variant: searchOfferOf(readSearchOffer(raw.variant), product, money, locale),
      };
    }
    case "multiple": {
      const matching = raw.count ?? invalidSearchMatch();
      if (
        !Number.isSafeInteger(matching) ||
        matching < 2 ||
        matching > count ||
        raw.variant !== undefined ||
        raw.onlyVariant !== undefined
      ) {
        return invalidSearchMatch();
      }
      return { count: matching, kind: "multiple" };
    }
    case "product":
    case "unattributed": {
      validateProductMatch(raw, count);
      const match: CatalogSearchMatch = { kind: raw.kind };
      if (raw.onlyVariant !== undefined) {
        match.onlyVariant = searchOfferOf(readSearchOffer(raw.onlyVariant), product, money, locale);
      }
      return match;
    }
    default: {
      return invalidSearchMatch();
    }
  }
};

/** One owner product read (`includeCategories: false`): one page of products plus the catalog revision. */
export interface ProductPage {
  homepageFeaturedProductIds: string[];
  /** merchandise `storefrontCatalog.market` (absent only for reads without a market). */
  market?: CatalogMarket;
  /** A `full` read by variant budget: the `offset` of the next page, when products remain after this one. */
  nextOffset?: number;
  page: number;
  pageSize: number;
  products: CatalogProduct[];
  revision: number;
  /** The visitor's session was refused while pricing the page, so it shows a guest's prices. */
  sessionRefused?: true;
  total: number;
  warehouseDisplay?: typeof WarehouseDisplaySchema.Type;
}

/** Products and navigation merged for Kai's model (`createCatalog`). */
export interface CatalogSnapshot {
  catalog: CatalogData;
  categories: CategoryData;
}

const variantSummaryOf = (raw: CatalogSource): CatalogVariantSummary => {
  const minGross = raw.minGrossPriceMinor;
  const firstOrder = raw.firstOrderableQuantity;
  const summary: CatalogVariantSummary = {
    count: Math.max(0, raw.count ?? 0),

    minGrossPriceMinor: minGross ?? null,
    stockOnHand: Math.max(0, raw.stockOnHand ?? 0),
    units: strings(raw.units),
  };
  if (raw.minNetPriceMinor !== undefined) {
    summary.minNetPriceMinor = raw.minNetPriceMinor;
  }
  if (firstOrder !== undefined) {
    summary.firstOrderableQuantity = firstOrder;
  }
  return summary;
};

const tiersOf = (records: CatalogSource[]): CatalogPriceTier[] =>
  records.flatMap((tier) => {
    const { minimumQuantity, priceExcludingVatMinor, priceMinor } = tier;
    if (
      minimumQuantity === undefined ||
      priceExcludingVatMinor === undefined ||
      priceMinor === undefined ||
      priceMinor <= 0
    ) {
      return [];
    }
    return [{ minimumQuantity, priceExcludingVatMinor, priceMinor }];
  });
const priceOf = (
  gross: number | undefined,
  net: number | undefined,
  currency: string | undefined,
  money: MoneyFormat,
) => ({
  gross: gross ?? 0,
  issue: priceUnavailableReason(gross, net, currency, money),
  net: net ?? 0,
});
type ProjectedPrice = ReturnType<typeof priceOf>;
const priceTiersOf = (
  price: ProjectedPrice,
  minimum: number,
  records: CatalogSource[],
): CatalogPriceTier[] => {
  if (price.issue !== undefined) {
    return [];
  }
  const tiers = tiersOf(records);
  // The owner's displayed gross already includes a break reached at the minimum. Adding a synthetic
  // base here would pair that gross with a different net and override the actual break in the cart.
  if (tiers.some((tier) => tier.minimumQuantity <= minimum && tier.priceMinor === price.gross)) {
    return dedupeTiers(tiers);
  }
  return dedupeTiers([
    { minimumQuantity: minimum, priceExcludingVatMinor: price.net, priceMinor: price.gross },
    ...tiers,
  ]);
};
const salesUnitOf = (item: CatalogSource) => filled(item.sourceUnit) ?? filled(item.unit);
const weightOf = (grams: number | undefined, sku: string, unit: string): number | undefined =>
  grams === undefined ? sourceUnitWeightKg(sku, unit) : grams / 1000;
const variantOf = (
  v: CatalogSource,
  p: CatalogSource,
  money: MoneyFormat,
  singleVariantProductWeight: number | undefined,
  locale: string | undefined,
): CatalogProductVariant | null => {
  if (v.active === false || !text(v.id)) {
    return null;
  }
  const price = priceOf(v.grossPriceMinor, v.priceMinor, p.currency, money);
  const minimum = v.minimumQuantity ?? 1;
  const packageQuantity = positive(v.packageQuantity);
  const productUnit = salesUnitOf(p);
  const unit = salesUnitOf(v) ?? productUnit ?? "ks";
  const grams = variantParcelWeightGrams(
    v.weightGrams,
    unit,
    singleVariantProductWeight,
    productUnit,
  );
  const sourceNetWeight = weightOf(grams, text(v.sku), unit);
  const constraints = purchaseConstraints(
    minimum,
    packageQuantity,
    orderQuantityModeOf(v.orderQuantityMode),
    v.sourceOrderMultiple,
  );
  const variant: CatalogProductVariant = {
    cutting: Option.getOrUndefined(Schema.decodeUnknownOption(ProfileCuttingSchema)(v.cutting)),
    id: text(v.id),
    imageSrc: productMediaPath(text(p.id), text(v.imageSrc)) ?? safeImage(v.imageSrc),
    label: nameIn(v, text(v.label, text(v.sku)), locale),
    packageQuantity,
    parameters: parameters(rows(v.parameters)),
    priceMinor: price.issue === undefined ? price.gross : 0,
    priceTiers: priceTiersOf(price, constraints.minimumQuantity, rows(v.priceTiers)),
    sku: text(v.sku),
    sourceId: text(v.sourceId, text(v.id)),
    unit,
    vatRate: p.vatRate,
    ...inventoryOf(
      v.availability,
      v.stockOnHand,
      p.stockTracked !== false,
      constraints.minimumQuantity,
    ),
    ...constraints,
    ...flags(v),
  };
  const catalogVariantId = filled(v.catalogVariantId);
  const description = filled(v.description);
  if (catalogVariantId !== undefined) {
    variant.catalogVariantId = catalogVariantId;
    variant.discountsExcluded = v.discountsExcluded;
  }
  if (description !== undefined) {
    variant.description = description;
  }
  const lengthMm = positive(v.lengthMm);
  if (lengthMm !== undefined) {
    variant.lengthMm = lengthMm;
  }
  // By the Czech names: the request language may not say "lanko" or "řetěz".
  if (isStraightMetreGoods(unit, [p.name, v.name])) {
    variant.straightMetres = true;
  }
  // The legacy display index is not evidence for a carrier's eligibility check.
  if (grams !== undefined) {
    variant.parcelWeightGrams = grams;
  }
  if (sourceNetWeight !== undefined) {
    variant.sourceNetWeight = sourceNetWeight;
  }
  if (price.issue !== undefined) {
    variant.priceUnavailableReason = price.issue;
  }
  if (
    price.issue === undefined &&
    v.originalPriceMinor !== undefined &&
    v.originalPriceMinor > price.gross
  ) {
    variant.originalPriceMinor = v.originalPriceMinor;
  }
  if (v.orderQuantityMode === "MINIMUM_MULTIPLE") {
    variant.orderQuantityMode = v.orderQuantityMode;
  }
  return variant;
};
const cheapestVariant = (variants: CatalogProductVariant[]): CatalogProductVariant | undefined => {
  let first: CatalogProductVariant | undefined;
  for (const variant of variants) {
    if (
      variant.priceUnavailableReason === undefined &&
      (first === undefined || variant.priceMinor < first.priceMinor)
    ) {
      first = variant;
    }
  }
  return first;
};
const productInventoryOf = (
  p: CatalogSource,
  summary: CatalogVariantSummary,
  packageQuantity: number | undefined,
) => {
  if (summary.count > 0) {
    return inventoryOf(
      p.availability,
      summary.stockOnHand,
      p.stockTracked !== false,
      summary.count === 1 ? summary.firstOrderableQuantity : undefined,
    );
  }
  return inventoryOf(
    p.availability,
    p.stockOnHand,
    p.stockTracked !== false,
    firstOrderableQuantity({
      minimumQuantity: p.minimumQuantity ?? 1,
      orderQuantityMode: orderQuantityModeOf(p.orderQuantityMode),
      packageQuantity,
      sourceOrderMultiple: p.sourceOrderMultiple,
    }),
  );
};
const productOriginalOf = (
  p: CatalogSource,
  price: ProjectedPrice,
  isGroup: boolean,
  first: CatalogProductVariant | undefined,
): number | undefined => {
  if (price.issue !== undefined) {
    return undefined;
  }
  if (isGroup && first?.originalPriceMinor !== undefined) {
    return first.originalPriceMinor;
  }
  return p.originalPriceMinor !== undefined && p.originalPriceMinor > price.gross
    ? p.originalPriceMinor
    : undefined;
};
const productSearchMatchOf = (
  p: CatalogSource,
  market: CatalogMarket | undefined,
  money: MoneyFormat,
  count: number,
  locale: string | undefined,
): CatalogSearchMatch | undefined => {
  if (p.searchMatch === undefined) {
    return undefined;
  }
  if (market?.configured === false) {
    return invalidSearchMatch();
  }
  return searchMatchOf(readSearchMatch(p.searchMatch), p, money, count, locale);
};
const addProductText = (product: CatalogProduct, p: CatalogSource): void => {
  const catalogProductId = filled(p.catalogProductId);
  const catalogVariantId = filled(p.catalogVariantId);
  const brand = filled(p.brand);
  const seoTitle = filled(p.seoTitle);
  const seoDescription = filled(p.seoDescription);
  if (catalogProductId !== undefined) {
    product.catalogProductId = catalogProductId;
  }
  if (catalogVariantId !== undefined) {
    product.catalogVariantId = catalogVariantId;
    if (p.discountsExcluded !== undefined) {
      product.discountsExcluded = p.discountsExcluded;
    }
  }
  if (brand !== undefined) {
    product.brand = brand;
  }
  if (seoTitle !== undefined) {
    product.seoTitle = seoTitle;
  }
  if (seoDescription !== undefined) {
    product.seoDescription = seoDescription;
  }
  if (p.lengthMm !== undefined && p.lengthMm > 0) {
    product.lengthMm = p.lengthMm;
  }
  const dimensions = [p.lengthMm, p.widthMm, p.heightMm].flatMap((mm) =>
    mm !== undefined && mm > 0 ? [mm.toLocaleString("cs-CZ")] : [],
  );
  if (dimensions.length > 0) {
    product.dimensionsText = `${dimensions.join(" × ")} mm`;
  }
};
const productContentOf = (
  p: CatalogSource,
  variants: CatalogProductVariant[],
  priceTiers: CatalogPriceTier[],
  locale: string | undefined,
) => {
  // Staff's ordered gallery owns the main image; imageSrc is only the import-time copy.
  const gallery = strings(p.gallery).flatMap(
    (src) => productMediaPath(text(p.id), src) ?? safeImage(src) ?? [],
  );
  const primaryImage =
    gallery[0] ??
    productMediaPath(text(p.id), text(p.imageSrc)) ??
    safeImage(p.imageSrc) ??
    imagePlaceholder;
  const paragraphs = paragraphsOf(p);
  const unit = salesUnitOf(p) ?? "ks";
  const detail = recordOf(p.detail);
  return {
    additionalImageSrcs: [...new Set(gallery.filter((src) => src !== primaryImage))],
    description: paragraphs[0] ?? text(p.shortDescription),
    detail: {
      descriptionParagraphs: paragraphs,
      parameters: parameters(rows(p.parameters ?? detail.parameters)),
      priceTiers,
      variants,
    },
    // The alt text is Czech copy; a product named in the request language is described by that name.
    imageAlt: hasOwnName(localizedNamesOf(p.localized), locale)
      ? nameIn(p, "", locale)
      : text(p.imageAlt, text(p.name)),
    imageSrc: primaryImage,
    secondaryImageSrc: gallery.find((src) => src !== primaryImage),
    unit,
  };
};
const addProductOffer = (
  product: CatalogProduct,
  p: CatalogSource,
  price: ProjectedPrice,
  summary: CatalogVariantSummary,
  first: CatalogProductVariant | undefined,
): void => {
  const original = productOriginalOf(p, price, summary.count > 0, first);
  if (original !== undefined) {
    product.originalPriceMinor = original;
  }
  if (price.issue !== undefined) {
    product.priceUnavailableReason = price.issue;
  }
  if (summary.count === 0 && product.detail.variants.length === 0) {
    if (isStraightMetreGoods(product.unit, [p.name])) {
      product.straightMetres = true;
    }
    const grams = positive(p.weightGrams);
    if (grams !== undefined) {
      product.parcelWeightGrams = grams;
    }
    const netWeight = weightOf(grams, text(p.sku), product.unit);
    if (netWeight !== undefined) {
      product.netWeight = netWeight;
    }
  }
};
const isPublishedProduct = (p: CatalogSource): boolean =>
  p.active !== false && p.published !== false && text(p.id) !== "" && text(p.slug) !== "";
const productConstraints = (p: CatalogSource, first: CatalogProductVariant | undefined) => {
  const selected = first ?? p;
  const packageQuantity = positive(selected.packageQuantity);
  const mode = orderQuantityModeOf(selected.orderQuantityMode);
  const multiple = first === undefined ? p.sourceOrderMultiple : first.quantityStep;
  return {
    packageQuantity,
    ...purchaseConstraints(selected.minimumQuantity ?? 1, packageQuantity, mode, multiple),
  };
};
const productOf = (
  p: CatalogSource,
  market: CatalogMarket | undefined,
  money: MoneyFormat,
  locale: string | undefined,
): CatalogProduct | null => {
  if (!isPublishedProduct(p)) {
    return null;
  }
  const records = rows(p.variantRecords);
  const summary = variantSummaryOf(recordOf(p.variantSummary));
  // Cart reads can be filtered to one variant of a larger group.
  const singleWeight =
    records.length === 1 && summary.count === 1 ? positive(p.weightGrams) : undefined;
  const variants = records.flatMap((record) => {
    const variant = variantOf(record, p, money, singleWeight, locale);
    return variant === null ? [] : [variant];
  });
  if (records.length > 0 && variants.length === 0) {
    return null;
  }
  const searchMatch = productSearchMatchOf(p, market, money, summary.count, locale);
  const localized = localizedNamesOf(p.localized);
  const isGroup = summary.count > 0;
  const groupPrice = summary.minGrossPriceMinor ?? undefined;
  const price = priceOf(
    isGroup ? groupPrice : p.grossPriceMinor,
    isGroup ? groupPrice : p.currentPriceMinor,
    p.currency,
    money,
  );
  const productPackage = positive(p.packageQuantity);
  const first = cheapestVariant(variants);
  const constraints = productConstraints(p, first);
  const productTiers = isGroup
    ? []
    : priceTiersOf(price, constraints.minimumQuantity, rows(p.priceTiers));
  const orderQuantityMode = orderQuantityModeOf((first ?? p).orderQuantityMode);
  const product: CatalogProduct = {
    alternateSlugs: alternateSlugsOf(text(p.slug), localized),
    categoryId: text(p.categoryId),
    currency: money.currency,
    documents: documentsOf(rows(p.documents)),
    featuredPosition: p.featuredPosition ?? null,
    id: text(p.id),
    name: nameIn(p, "", locale),
    priceMinor: price.issue === undefined ? price.gross : 0,
    relatedProductIds: strings(p.relatedProductIds).filter((id) => id.trim() !== ""),
    sku: text(p.sku),
    slug: slugOf({ localized, slug: text(p.slug) }, locale),
    variantSummary: summary,
    vatRate: p.vatRate,
    ...productContentOf(p, variants, first?.priceTiers ?? productTiers, locale),
    ...productInventoryOf(p, summary, productPackage),
    ...constraints,
    ...flags(p),
  };
  addProductText(product, p);
  addProductOffer(product, p, price, summary, first);
  if (orderQuantityMode === "MINIMUM_MULTIPLE") {
    product.orderQuantityMode = orderQuantityMode;
  }
  if (searchMatch !== undefined) {
    product.searchMatch = searchMatch;
  }
  return product;
};

/**
 * Project only owner data; listing cards carry the owner's aggregate, never sampled variants. Names and slugs are those
 * of `locale` (the request's path language), Czech where a record has none in it.
 */
export const projectProducts = (input: CatalogInput, locale?: string): ProductPage => {
  const market = marketOf(input.market);
  const body = recordOf(input);
  if (input.market !== undefined && market === undefined) {
    if (rows(body.products).some((product) => product.searchMatch !== undefined)) {
      return invalidSearchMatch();
    }
    throw new Error("Invalid catalog market snapshot");
  }
  const money: MoneyFormat = { currency: currencyOf(market), locale: "cs-CZ" };
  const products = rows(body.products).flatMap((record) => {
    const product = productOf(record, market, money, locale);
    return product === null ? [] : [product];
  });
  const homepageFeaturedProductIds = Array.isArray(body.homepageFeaturedProductIds)
    ? strings(body.homepageFeaturedProductIds)
    : products
        .filter((product) => product.featuredPosition !== null || product.isRecommended)
        .toSorted(
          (a, b) =>
            (a.featuredPosition ?? Number.MAX_SAFE_INTEGER) -
            (b.featuredPosition ?? Number.MAX_SAFE_INTEGER),
        )
        .map((product) => product.id);
  const page: ProductPage = {
    homepageFeaturedProductIds,
    page: body.page ?? 1,
    pageSize: body.pageSize ?? products.length,
    products,
    revision: body.revision ?? 0,
    total: body.total ?? products.length,
    warehouseDisplay: Schema.is(WarehouseDisplaySchema)(body.warehouseDisplay)
      ? body.warehouseDisplay
      : "availability",
  };
  if (body.productsNextOffset !== undefined) {
    page.nextOffset = body.productsNextOffset;
  }
  if (market !== undefined) {
    page.market = market;
  }
  return page;
};

/**
 * Project the owner's navigation tree. Content fields (heading, descriptions, image) are present only for
 * root categories and for the category a read asks about in detail plus its direct children. Names and slugs are those
 * of `locale`; a category named in that language also heads its page and describes its image with that name.
 */
export const projectCategories = (input: CatalogInput, locale?: string): CatalogCategory[] => {
  const categories: CatalogCategory[] = rows(input.categories).flatMap((c) => {
    if (!text(c.id) || !text(c.slug) || c.published === false) {
      return [];
    }
    const localized = localizedNamesOf(c.localized);
    const own = hasOwnName(localized, locale);
    const name = nameIn(c, "", locale);
    return [
      {
        alternateSlugs: alternateSlugsOf(text(c.slug), localized),
        description: text(c.description) || undefined,
        hasChildren: false,
        heading: own && c.heading !== undefined ? name : text(c.heading) || undefined,
        id: text(c.id),
        imageAlt: own ? name : text(c.imageAlt, text(c.name)),
        imageSrc: safeImage(c.imageSrc),
        longDescription: text(c.longDescription) || undefined,
        name,
        parentId: text(c.parentId) || null,
        position: c.position ?? 0,
        seoDescription: filled(c.seoDescription),
        seoTitle: filled(c.seoTitle),
        slug: slugOf({ localized, slug: text(c.slug) }, locale),
      },
    ];
  });
  const parentIds = new Set(categories.map((category) => category.parentId));
  for (const category of categories) {
    category.hasChildren = parentIds.has(category.id);
  }
  assertCategoryForest(categories, "projection");
  return categories;
};
