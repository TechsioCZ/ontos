import type { StoreCurrency } from "@/lib/format";
import type { ProductStockStatus, StockBelowPackage } from "@/lib/product-stock";
import type { OrderQuantityMode } from "@app/merchandise/domain/merchandise-model";

export interface CatalogCategory {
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
  slug: string;
}

/**
 * The signed-in customer's own Price Group price of a unit imported or linked through Symmy, read from Pricing for this
 * request (`customer-prices.ts`). The unit's `priceMinor` and `priceTiers` already are this price; the base is the
 * price every other shopper sees.
 */
export interface CatalogCustomerPrice {
  basePriceExcludingVatMinor?: number;
  basePriceMinor: number;
  catalogVariantId: string;
  /** The group price without VAT (PRE_TAX, as Pricing stores it). */
  netMinor: number;
  priceGroupId: string;
}

export interface CatalogProductVariant {
  /** OntOS reports availability UNKNOWN (or untracked stock): shown as „nelze ověřit“, never sold. */
  availabilityUnknown?: boolean;
  /** OntOS holds stock it does not sell (less than one first order); `stockCount` is then 0. */
  belowPackage?: StockBelowPackage;
  /** The main Catalog variant this variant is linked to through Symmy (its prices come from Pricing). */
  catalogVariantId?: string;
  customerPrice?: CatalogCustomerPrice;
  description?: string;
  id: string;
  imageSrc?: string;
  isAction: boolean;
  isNew: boolean;
  isRecommended: boolean;
  isSale: boolean;
  label: string;
  minimumQuantity: number;
  orderQuantityMode?: OrderQuantityMode;
  originalPriceMinor?: number;
  packageQuantity?: number;
  parameters: CatalogParameter[];
  priceMinor: number;
  priceTiers: CatalogPriceTier[];
  /** Set when the OntOS price is missing, zero or in an unsupported currency: „cena není dostupná“ + reason. */
  priceUnavailableReason?: string;
  quantityStep?: number;
  sku: string;
  sourceId: string;
  /** kg per sales unit (kg/ks or kg/m) from the AKROS source feed index (`src/ontos/variant-weights.ts`); absent = unknown. */
  sourceNetWeight?: number;
  stockCount: number;
  unit: string;
  vatRate?: number;
}

/** One owner-verified search leaf, already priced in the response market; presentation only, not a quote. */
export type CatalogSearchVariantOffer = Pick<
  CatalogProductVariant,
  | "id"
  | "sku"
  | "label"
  | "imageSrc"
  | "priceMinor"
  | "priceUnavailableReason"
  | "stockCount"
  | "availabilityUnknown"
  | "belowPackage"
  | "minimumQuantity"
  | "orderQuantityMode"
  | "packageQuantity"
  | "quantityStep"
  | "unit"
  | "originalPriceMinor"
> & {
  currency: StoreCurrency;
  /** Owner-selected net display amount after market conversion and tier deduplication. */
  priceExcludingVatMinor?: number;
};

/** Complete owner attribution for one search hit; never a sampled array of variant records. */
export type CatalogSearchMatch =
  | { kind: "single"; variant: CatalogSearchVariantOffer }
  | { count: number; kind: "multiple" }
  | { kind: "product" | "unattributed"; onlyVariant?: CatalogSearchVariantOffer };

export interface CatalogPriceTier {
  minimumQuantity: number;
  priceExcludingVatMinor: number;
  priceMinor: number;
}

export interface CatalogDocument {
  label: string;
  url: string;
}

export interface CatalogParameter {
  label: string;
  unit: string;
  value: string;
}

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
  stockOnHand: number;
  units: string[];
}

export interface CatalogProduct {
  /** Every gallery image after the main one, in the order staff set in OntOS (OntOS mode only). */
  additionalImageSrcs?: string[];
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
  minimumQuantity: number;
  name: string;
  /** kg per sales unit of a product without variants (source feed index); absent = unknown. */
  netWeight?: number;
  orderQuantityMode?: OrderQuantityMode;
  originalPriceMinor?: number;
  packageQuantity?: number;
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
export type CatalogPurchaseVariant = Omit<
  CatalogProductVariant,
  "sourceId" | "vatRate" | "isAction" | "isRecommended" | "isSale" | "isNew"
>;

export interface CatalogPromotionItem {
  kind: "action" | "sale";
  product: CatalogProduct;
}

type CatalogProductSummaryStock =
  | {
      belowPackage?: StockBelowPackage;
      kind: "quantity";
      minimumQuantity: number;
      packageQuantity?: number;
      quantityStep?: number;
      status: ProductStockStatus;
      stockCount: number;
      unit: string;
    }
  | {
      kind: "variants";
      status: ProductStockStatus;
    };

export type CatalogProductSummary = Omit<
  CatalogProduct,
  | "additionalImageSrcs"
  | "belowPackage"
  | "detail"
  | "minimumQuantity"
  | "packageQuantity"
  | "secondaryImageSrc"
  | "stockCount"
  | "unit"
  | "variantSummary"
> & {
  hasVariants: boolean;
  priceExcludingVatMinor?: number;
  priceIsFrom: boolean;
  stock: CatalogProductSummaryStock;
};

export interface CatalogData {
  homepageFeaturedProductIds: string[];
  products: CatalogProduct[];
}

export interface CategoryData {
  categories: CatalogCategory[];
}
