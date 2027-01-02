import { ProfileCuttingSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import { Schema, Struct } from "effect";
import { isStoreCurrency } from "@/lib/format";
import type { StoreCurrency } from "@/lib/format";
import type { ProductStockStatus, StockBelowPackage } from "@/lib/product-stock";
import type { OrderQuantityMode } from "@app/merchandise-storefront-contracts/merchandise-model";

/**
 * The URL slug of a page in every shop language (`cs` always; `en`, `sk` where the record has its own name there,
 * otherwise its Czech slug): hreflang alternates and the redirect from another language's slug.
 */
export type LocaleSlugs = Readonly<Record<string, string>>;

export interface CatalogCategory {
  /** Absent on navigation-only nodes that never render a page of their own. */
  alternateSlugs?: LocaleSlugs;
  description?: string;
  hasChildren: boolean;
  heading?: string;
  id: string;
  imageAlt?: string;
  imageSrc?: string;
  longDescription?: string;
  name: string;
  parentId: string | null;
  position: number;
  seoDescription?: string;
  seoTitle?: string;
  slug: string;
}

/**
 * The signed-in customer's own Price Group price of a unit imported or linked through Symmy, read from Pricing for this
 * request (`customer-prices.ts`). The unit's `priceMinor` and `priceTiers` already are this price; the base is the
 * price every other shopper sees.
 */
const catalogCustomerPrice = Schema.Struct({
  basePriceExcludingVatMinor: Schema.optional(Schema.Number),
  basePriceMinor: Schema.Number,
  catalogVariantId: Schema.String,
  /** The session rate applied to each eligible price break. */
  dealerDiscountBps: Schema.optional(Schema.Number),
  groupNetMinor: Schema.optional(Schema.Number),
  netMinor: Schema.Number,
  priceGroupId: Schema.optional(Schema.String),
}).mapFields(Struct.map(Schema.mutableKey));
export type CatalogCustomerPrice = typeof catalogCustomerPrice.Type;

const stockBelowPackage = Schema.Struct({
  firstOrderableQuantity: Schema.optional(Schema.Number),
  stockOnHand: Schema.Number,
}).mapFields(Struct.map(Schema.mutableKey)) satisfies Schema.Codec<StockBelowPackage>;
const catalogParameter = Schema.Struct({
  label: Schema.String,
  unit: Schema.String,
  value: Schema.String,
}).mapFields(Struct.map(Schema.mutableKey));
const catalogPriceTier = Schema.Struct({
  beforeDiscountMinor: Schema.optional(Schema.Number),
  minimumQuantity: Schema.Number,
  priceExcludingVatMinor: Schema.Number,
  priceMinor: Schema.Number,
}).mapFields(Struct.map(Schema.mutableKey));
const catalogStockLocation = Schema.Struct({
  name: Schema.String,
  quantity: Schema.optional(Schema.String),
}).mapFields(Struct.map(Schema.mutableKey));
export type CatalogStockLocation = typeof catalogStockLocation.Type;
/** The warehouses of a unit on a page that renders before Inventory has answered. */
export interface PendingStockLocations {
  /** Names the read: a later page answer brings another one. */
  id: string;
  /** Lines to hold free for the list; 0 holds no place. */
  lines: number;
  /** Never rejects: empty when no warehouse is known or the read failed. */
  locations: Promise<CatalogStockLocation[]>;
}
interface PendingStock {
  /** Instead of `stockLocations`, on a page render only: it never travels in a JSON answer. */
  pendingStockLocations?: PendingStockLocations;
}
const catalogFlags = {
  isAction: Schema.Boolean,
  isNew: Schema.Boolean,
  isRecommended: Schema.Boolean,
  isSale: Schema.Boolean,
};
const catalogPrices = {
  /** OntOS reports availability UNKNOWN (or untracked stock): shown as „nelze ověřit“, never sold. */
  availabilityUnknown: Schema.optional(Schema.Boolean),
  customerPrice: Schema.optional(catalogCustomerPrice),
  originalPriceMinor: Schema.optional(Schema.Number),
  priceMinor: Schema.Number,
  /** Set when the OntOS price is missing, zero or in an unsupported currency: „cena není dostupná“ + reason. */
  priceUnavailableReason: Schema.optional(Schema.String),
};
// Keep this browser DTO contract free of the merchandise model's server-side imports.
const orderQuantityMode = Schema.Literals([
  "MINIMUM_MULTIPLE",
  "LEGACY_PACKAGES",
]) satisfies Schema.Codec<OrderQuantityMode>;

export const CatalogProductVariantSchema = Schema.Struct({
  ...catalogFlags,
  ...catalogPrices,
  /** OntOS holds stock it does not sell (less than one first order); `stockCount` is then 0. */
  belowPackage: Schema.optional(stockBelowPackage),
  cutting: Schema.optional(ProfileCuttingSchema),
  /** The main Catalog variant this variant is linked to through Symmy (its prices come from Pricing). */
  catalogVariantId: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  discountsExcluded: Schema.optional(Schema.Boolean),
  id: Schema.String,
  imageSrc: Schema.optional(Schema.String),
  label: Schema.String,
  minimumQuantity: Schema.Number,
  orderQuantityMode: Schema.optional(orderQuantityMode),
  packageQuantity: Schema.optional(Schema.Number),
  parameters: Schema.mutable(Schema.Array(catalogParameter)),
  priceTiers: Schema.mutable(Schema.Array(catalogPriceTier)),
  quantityStep: Schema.optional(Schema.Number),
  sku: Schema.String,
  sourceId: Schema.String,
  /** Length of one piece of the variant; without it the product's length holds. */
  lengthMm: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** Sold by the metre and not coiled: an uncut line is one piece as long as its metres. */
  straightMetres: Schema.optionalKey(Schema.Literal(true)),
  /** kg per sales unit (kg/ks or kg/m) from the AKROS source feed index (`src/ontos/variant-weights.ts`); absent = unknown. */
  parcelWeightGrams: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  sourceNetWeight: Schema.optional(Schema.Number),
  stockCount: Schema.Number,
  stockLocations: Schema.optional(Schema.mutable(Schema.Array(catalogStockLocation))),
  unit: Schema.String,
  vatRate: Schema.optional(Schema.Number),
}).mapFields(Struct.map(Schema.mutableKey));
export type CatalogProductVariant = typeof CatalogProductVariantSchema.Type & PendingStock;

/** One owner-verified search leaf, already priced in the response market; presentation only, not a quote. */
const catalogSearchVariantOffer = Schema.Struct({
  ...Struct.pick(CatalogProductVariantSchema.fields, [
    "availabilityUnknown",
    "belowPackage",
    "id",
    "imageSrc",
    "label",
    "minimumQuantity",
    "orderQuantityMode",
    "originalPriceMinor",
    "packageQuantity",
    "priceMinor",
    "priceUnavailableReason",
    "quantityStep",
    "sku",
    "stockCount",
    "unit",
  ]),
  currency: Schema.declare(isStoreCurrency),
  /** Owner-selected net display amount after market conversion and tier deduplication. */
  priceExcludingVatMinor: Schema.optional(Schema.Number),
}).mapFields(Struct.map(Schema.mutableKey));
export type CatalogSearchVariantOffer = typeof catalogSearchVariantOffer.Type;

/** Complete owner attribution for one search hit; never a sampled array of variant records. */
const catalogSearchMatch = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("single"),
    variant: catalogSearchVariantOffer,
  }).mapFields(Struct.map(Schema.mutableKey)),
  Schema.Struct({ count: Schema.Number, kind: Schema.Literal("multiple") }).mapFields(
    Struct.map(Schema.mutableKey),
  ),
  Schema.Struct({
    kind: Schema.Literals(["product", "unattributed"]),
    onlyVariant: Schema.optional(catalogSearchVariantOffer),
  }).mapFields(Struct.map(Schema.mutableKey)),
]);
export type CatalogSearchMatch = typeof catalogSearchMatch.Type;

export type CatalogPriceTier = typeof catalogPriceTier.Type;

const catalogDocument = Schema.Struct({
  label: Schema.String,
  url: Schema.String,
}).mapFields(Struct.map(Schema.mutableKey));
export type CatalogDocument = typeof catalogDocument.Type;

export type CatalogParameter = typeof catalogParameter.Type;

interface CatalogProductDetail {
  descriptionParagraphs: string[];
  parameters: CatalogParameter[];
  priceTiers: CatalogPriceTier[];
  variants: CatalogProductVariant[];
}

/** The owner's aggregate of a product's active, sellable variants (listing cards carry no variant records). */
export interface CatalogVariantSummary {
  count: number;
  /** The smallest first orderable quantity of the variants (minimum rounded up to whole packages). */
  firstOrderableQuantity?: number;
  minGrossPriceMinor: number | null;
  minNetPriceMinor?: number;
  stockOnHand: number;
  units: string[];
}

export interface CatalogProduct extends PendingStock {
  /** Every gallery image after the main one, in the order staff set in OntOS (OntOS mode only). */
  additionalImageSrcs?: string[];
  /** The product's slug in every shop language (`name` and `slug` are already the request language's). */
  alternateSlugs: LocaleSlugs;
  /** OntOS reports availability UNKNOWN (or untracked stock): shown as „nelze ověřit“, never sold. */
  availabilityUnknown?: boolean;
  /** OntOS holds stock it does not sell (less than one first order); `stockCount` is then 0. */
  belowPackage?: StockBelowPackage;
  /** Manufacturer / brand name set in OntOS. */
  brand?: string;
  /** The main Catalog product and (for a product without variants) variant of a product imported or linked through Symmy. */
  catalogProductId?: string;
  catalogVariantId?: string;
  categoryId: string;
  /** The market currency every price of this product is in. */
  currency: StoreCurrency;
  customerPrice?: CatalogCustomerPrice;
  description: string;
  /** Variant records, parameters and paragraphs are filled only by product detail (`fields: "full"`) reads. */
  detail: CatalogProductDetail;
  /** Staff-entered length × width × height in mm (only the filled ones), e.g. "120 × 80 mm". */
  dimensionsText?: string;
  discountsExcluded?: boolean;
  /** Downloadable documents (only https:// or same-origin "/" URLs). */
  documents?: CatalogDocument[];
  featuredPosition: number | null;
  id: string;
  imageAlt: string;
  imageSrc: string;
  isAction: boolean;
  isNew: boolean;
  isRecommended: boolean;
  isSale: boolean;
  lengthMm?: number;
  minimumQuantity: number;
  name: string;
  /** kg per sales unit of a product without variants (source feed index); absent = unknown. */
  netWeight?: number;
  orderQuantityMode?: OrderQuantityMode;
  originalPriceMinor?: number;
  packageQuantity?: number;
  parcelWeightGrams?: number;
  priceMinor: number;
  /** Set when the OntOS price is missing, zero or in an unsupported currency: „cena není dostupná“ + reason. */
  priceUnavailableReason?: string;
  quantityStep?: number;

  /** Staff-picked related products, in the stored order. */
  relatedProductIds?: string[];
  /** Present on nonblank owner search responses; absent on unrelated catalog reads. */
  searchMatch?: CatalogSearchMatch;
  secondaryImageSrc?: string;
  seoDescription?: string;
  seoTitle?: string;
  sku: string;
  slug: string;
  stockCount: number;
  stockLocations?: CatalogStockLocation[];
  /** Sold by the metre and not coiled: an uncut line is one piece as long as its metres. */
  straightMetres?: true;
  unit: string;
  variantSummary: CatalogVariantSummary;
  vatRate?: number;
}

/** The purchase form needs prices, constraints and cart identity, not descriptions or listing metadata. */
export type CatalogPurchaseProduct = Pick<
  CatalogProduct,
  | "vatRate"
  | "id"
  | "slug"
  | "name"
  | "sku"
  | "imageSrc"
  | "imageAlt"
  | "unit"
  | "minimumQuantity"
  | "packageQuantity"
  | "quantityStep"
  | "stockCount"
  | "priceMinor"
  | "availabilityUnknown"
  | "belowPackage"
  | "priceUnavailableReason"
  | "netWeight"
  | "customerPrice"
> & { detail: Pick<CatalogProductDetail, "priceTiers"> };
export type CatalogPageVariant = Omit<
  CatalogProductVariant,
  "sourceId" | "vatRate" | "isAction" | "isRecommended" | "isSale" | "isNew"
>;

/** What the browser reads of it. Pricing and the stock lookup have used the Catalog id and discount scope by then. */
export type CatalogPurchaseVariant = Omit<
  CatalogPageVariant,
  "catalogVariantId" | "customerPrice" | "discountsExcluded"
> & {
  customerPrice?: Omit<CatalogCustomerPrice, "catalogVariantId">;
};

export interface CatalogPromotionItem {
  kind: "action" | "sale";
  product: CatalogProduct;
}

const productStockStatus = Schema.Literals([
  "in-stock",
  "below-package",
  "out-of-stock",
  "unknown",
]) satisfies Schema.Codec<ProductStockStatus>;
const catalogProductSummaryStock = Schema.Union([
  Schema.Struct({
    belowPackage: Schema.optional(stockBelowPackage),
    kind: Schema.Literal("quantity"),
    minimumQuantity: Schema.Number,
    packageQuantity: Schema.optional(Schema.Number),
    quantityStep: Schema.optional(Schema.Number),
    status: productStockStatus,
    stockCount: Schema.Number,
    unit: Schema.String,
  }).mapFields(Struct.map(Schema.mutableKey)),
  Schema.Struct({ kind: Schema.Literal("variants"), status: productStockStatus }).mapFields(
    Struct.map(Schema.mutableKey),
  ),
]);

export const CatalogProductSummarySchema = Schema.Struct({
  ...catalogFlags,
  ...catalogPrices,
  brand: Schema.optional(Schema.String),
  catalogProductId: Schema.optional(Schema.String),
  catalogVariantId: Schema.optional(Schema.String),
  categoryId: Schema.String,
  currency: Schema.declare(isStoreCurrency),
  description: Schema.String,
  dimensionsText: Schema.optional(Schema.String),
  discountsExcluded: Schema.optional(Schema.Boolean),
  documents: Schema.optional(Schema.mutable(Schema.Array(catalogDocument))),
  featuredPosition: Schema.NullOr(Schema.Number),
  hasVariants: Schema.Boolean,
  id: Schema.String,
  imageAlt: Schema.String,
  imageSrc: Schema.String,
  lengthMm: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  name: Schema.String,
  netWeight: Schema.optional(Schema.Number),
  orderQuantityMode: Schema.optional(orderQuantityMode),
  parcelWeightGrams: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  priceExcludingVatMinor: Schema.optional(Schema.Number),
  priceIsFrom: Schema.Boolean,
  quantityStep: Schema.optional(Schema.Number),
  relatedProductIds: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  searchMatch: Schema.optional(catalogSearchMatch),
  seoDescription: Schema.optional(Schema.String),
  seoTitle: Schema.optional(Schema.String),
  sku: Schema.String,
  slug: Schema.String,
  stock: catalogProductSummaryStock,
  vatRate: Schema.optional(Schema.Number),
}).mapFields(Struct.map(Schema.mutableKey));
export type CatalogProductSummary = typeof CatalogProductSummarySchema.Type;
/** What a listing page hands to the browser for one card: nothing the card never reads. */
export type CatalogProductCard = Omit<CatalogProductSummary, "categoryId" | "featuredPosition">;

export interface CatalogData {
  homepageFeaturedProductIds: string[];
  products: CatalogProduct[];
}

export interface CategoryData {
  categories: CatalogCategory[];
}
