import type { StoreCurrency } from "@/lib/format";
import type { ProductStockStatus, StockBelowPackage } from "@/lib/product-stock";

export interface CatalogCategory {
  id: string;
  parentId: string | null;
  hasChildren: boolean;
  slug: string;
  name: string;
  position: number;
  heading?: string;
  description?: string;
  longDescription?: string;
  imageSrc?: string;
  imageAlt?: string;
}

/**
 * The signed-in customer's own Price Group price of a unit imported or linked through Symmy, read from Pricing for this
 * request (`customer-prices.ts`). The unit's `priceMinor` and `priceTiers` already are this price; the base is the
 * price every other shopper sees.
 */
export interface CatalogCustomerPrice {
  catalogVariantId: string;
  priceGroupId: string;
  /** The group price without VAT (PRE_TAX, as Pricing stores it). */
  netMinor: number;
  basePriceMinor: number;
  basePriceExcludingVatMinor?: number;
}

export interface CatalogProductVariant {
  vatRate?: number;
  id: string;
  /** The main Catalog variant this variant is linked to through Symmy (its prices come from Pricing). */
  catalogVariantId?: string;
  customerPrice?: CatalogCustomerPrice;
  sourceId: string;
  sku: string;
  label: string;
  description?: string;
  /** kg per sales unit (kg/ks or kg/m) from the AKROS source feed index (`src/ontos/variant-weights.ts`); absent = unknown. */
  sourceNetWeight?: number;
  minimumQuantity: number;
  /** Owner `packageQuantity`: mandatory selling multiple, kept separate from the supplier box below. */
  orderQuantityStep?: number;
  packageQuantity?: number;
  quantityStep?: number;
  priceMinor: number;
  originalPriceMinor?: number;
  stockCount: number;
  /** OntOS reports availability UNKNOWN (or untracked stock): shown as „nelze ověřit“, never sold. */
  availabilityUnknown?: boolean;
  /** OntOS holds stock it does not sell (less than one first order); `stockCount` is then 0. */
  belowPackage?: StockBelowPackage;
  /** Set when the OntOS price is missing, zero or in an unsupported currency: „cena není dostupná“ + reason. */
  priceUnavailableReason?: string;
  unit: string;
  priceTiers: CatalogPriceTier[];
  parameters: CatalogParameter[];
  imageSrc?: string;
  isAction: boolean;
  isRecommended: boolean;
  isSale: boolean;
  isNew: boolean;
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
  | { kind: "multiple"; count: number }
  | { kind: "product" | "unattributed"; onlyVariant?: CatalogSearchVariantOffer };

export interface CatalogPriceTier {
  minimumQuantity: number;
  priceMinor: number;
  priceExcludingVatMinor: number;
}

export interface CatalogDocument {
  label: string;
  url: string;
}

export interface CatalogParameter {
  label: string;
  value: string;
  unit: string;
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
  vatRate?: number;
  id: string;
  /** The main Catalog product and (for a product without variants) variant of a product imported or linked through Symmy. */
  catalogProductId?: string;
  catalogVariantId?: string;
  customerPrice?: CatalogCustomerPrice;
  slug: string;
  categoryId: string;
  name: string;
  sku: string;
  description: string;
  priceMinor: number;
  originalPriceMinor?: number;
  /** Manufacturer / brand name set in OntOS. */
  brand?: string;
  seoTitle?: string;
  seoDescription?: string;
  /** Downloadable documents (only https:// or same-origin "/" URLs). */
  documents?: CatalogDocument[];
  /** Staff-picked related products, in the stored order. */
  relatedProductIds?: string[];
  /** The market currency every price of this product is in. */
  currency: StoreCurrency;
  unit: string;
  minimumQuantity: number;
  /** Owner `packageQuantity`: mandatory selling multiple, kept separate from the supplier box below. */
  orderQuantityStep?: number;
  packageQuantity?: number;
  quantityStep?: number;
  /** kg per sales unit of a product without variants (source feed index); absent = unknown. */
  netWeight?: number;
  /** Staff-entered length × width × height in mm (only the filled ones), e.g. "120 × 80 mm". */
  dimensionsText?: string;
  stockCount: number;
  /** OntOS reports availability UNKNOWN (or untracked stock): shown as „nelze ověřit“, never sold. */
  availabilityUnknown?: boolean;
  /** OntOS holds stock it does not sell (less than one first order); `stockCount` is then 0. */
  belowPackage?: StockBelowPackage;
  /** Set when the OntOS price is missing, zero or in an unsupported currency: „cena není dostupná“ + reason. */
  priceUnavailableReason?: string;

  imageSrc: string;
  imageAlt: string;
  secondaryImageSrc?: string;
  /** Every gallery image after the main one, in the order staff set in OntOS (OntOS mode only). */
  additionalImageSrcs?: string[];
  featuredPosition: number | null;
  isAction: boolean;
  isRecommended: boolean;
  isSale: boolean;
  isNew: boolean;
  variantSummary: CatalogVariantSummary;
  /** Present on nonblank owner search responses; absent on unrelated catalog reads. */
  searchMatch?: CatalogSearchMatch;
  /** Variant records, parameters and paragraphs are filled only by product detail (`fields: "full"`) reads. */
  detail: CatalogProductDetail;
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
  product: CatalogProduct;
  kind: "action" | "sale";
}

type CatalogProductSummaryStock =
  | {
      kind: "quantity";
      minimumQuantity: number;
      packageQuantity?: number;
      quantityStep?: number;
      status: ProductStockStatus;
      stockCount: number;
      belowPackage?: StockBelowPackage;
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
  priceExcludingVatMinor?: number;
  hasVariants: boolean;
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
