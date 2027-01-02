import { OrderEmailsSchema, defaultOrderEmails } from '@app/shared-contracts/order-email-policy';
// Merchandise catalog, pricing, inventory and order domain model.
// Money is integer CZK minor units. Order lines snapshot name, sku, price and VAT at creation and never
// re-read the current product afterwards (brief requirement 7d).
import {
  AkrosOnlinePaymentSchema,
  AkrosParcelSettingsSchema,
  AkrosPickupBranchSchema,
  defaultAkrosOnlinePayment,
  defaultAkrosParcelSettings,
} from './akros-shipping.ts';
import type { AkrosOnlinePayment } from './akros-shipping.ts';
import { DealerDiscountSchema } from '@app/shared-contracts/order-line-amounts';
import { PrincipalRefSchema } from '@app/core-runtime/permissions/principal-ref';
import { CzVatClassificationCodeSchema } from '@app/shared-contracts/cz-vat-classifications';
import { Effect, Option, Schema, SchemaGetter } from 'effect';
import {
  FormerSlugsSchema,
  LocalizedNamesSchema,
  LocalizedVariantNamesSchema,
  TranslatedLocaleSchema,
} from './localized-names.ts';
import { currencyOf, MarketCurrencySchema, MarketIdSchema, OrderMarketSchema } from './market-offers.ts';
import type { MarketCurrency } from './market-offers.ts';
import { PRODUCT_PHOTO_LIBRARY_LIMIT } from './product-images.ts';
import { SearchRulesSchema } from './search-rules.ts';
import { StorefrontVisibilitySchema } from './storefront-visibility.ts';

/** A dealer discount needs a positive ERP opt-in. AKROS metal stock is never discountable, even on a misflagged card. */
export const dealerDiscountAllowed = (
  card: { readonly discountsExcluded?: boolean | undefined; readonly sku?: string | undefined },
  akros: boolean,
): boolean => card.discountsExcluded === false && !(akros && card.sku?.trim().startsWith('3') === true);

const identifierLengthChecks = [Schema.isMinLength(1), Schema.isMaxLength(300)] as const;

/** Legacy read projections accept opaque strings; writes also enforce the owner's identifier bounds. */
export const ProductIdReferenceSchema = Schema.String.pipe(Schema.brand('ProductId'));
export const VariantIdReferenceSchema = Schema.String.pipe(Schema.brand('VariantId'));
export const OrderIdReferenceSchema = Schema.String.pipe(Schema.brand('OrderId'));
export const ProductIdSchema = ProductIdReferenceSchema.check(...identifierLengthChecks);
export type ProductId = typeof ProductIdSchema.Type;
export const StockMovementIdSchema = Schema.String.pipe(Schema.brand('StockMovementId')).check(
  ...identifierLengthChecks,
);
export type StockMovementId = typeof StockMovementIdSchema.Type;
export const OrderIdSchema = OrderIdReferenceSchema.check(...identifierLengthChecks);
export type OrderId = typeof OrderIdSchema.Type;
/** Opaque reference to a party owned by party-registry. Never joined here. */
export const PartyIdSchema = Schema.String.pipe(Schema.brand('PartyId')).check(...identifierLengthChecks);
export type PartyId = typeof PartyIdSchema.Type;
/** Opaque reference to a sales-pipeline opportunity. Never joined here. */
export const OpportunityIdSchema = Schema.String.pipe(Schema.brand('OpportunityId')).check(...identifierLengthChecks);
export type OpportunityId = typeof OpportunityIdSchema.Type;

export const CatalogCategoryIdSchema = Schema.String.pipe(Schema.brand('MerchandiseCatalogCategoryId'));
export type CatalogCategoryId = typeof CatalogCategoryIdSchema.Type;
/** Opaque source-catalog references retained in legacy shop snapshots (not native Catalog ResourceRefs). */
export const CatalogProductIdReferenceSchema = Schema.String.pipe(Schema.brand('CatalogProductId'));
export const CatalogVariantIdReferenceSchema = Schema.String.pipe(Schema.brand('CatalogVariantId'));
/** Historical customer-price attribution, not a live Price Group ResourceRef. */
export const PriceGroupIdReferenceSchema = Schema.String.pipe(Schema.brand('MerchandisePriceGroupId'));
export const CatalogSourceIdSchema = Schema.String.pipe(Schema.brand('MerchandiseCatalogSourceId'));
export const SourceGroupIdSchema = Schema.String.pipe(Schema.brand('MerchandiseSourceGroupId'));
export const SourceProductIdSchema = Schema.String.pipe(Schema.brand('MerchandiseSourceProductId'));
export const ClientRequestIdSchema = Schema.String.pipe(Schema.brand('MerchandiseClientRequestId'));
export const CustomerAccountIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
  Schema.brand('MerchandiseCustomerAccountId'),
);

export const ProductUnitSchema = Schema.Literals([
  'ks',
  'bal',
  'hod',
  'lic',
  'm',
  'tab',
  'set',
  'kg',
  'l',
  'pár',
  'sada',
  '0',
  '1',
]);
export type ProductUnit = typeof ProductUnitSchema.Type;
/**
 * A VAT percentage as an order snapshots it. Rates themselves come only from Tax (`commerce.tax`): a product names
 * its VAT classification, never a rate.
 */
export const VatPercentSchema = Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 0 }));
/** The Tax rule revision (`commerce.tax.tax-rule-revision`) an order line's rate came from; never shown to people. */
export const TaxRuleRevisionIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
  Schema.brand('MerchandiseTaxRuleRevisionId'),
);
export type TaxRuleRevisionId = typeof TaxRuleRevisionIdSchema.Type;
export type VatPercent = typeof VatPercentSchema.Type;
export const StockMovementReasonSchema = Schema.Literals(['RECEIPT', 'ISSUE', 'ADJUSTMENT', 'ORDER']);
export type StockMovementReason = typeof StockMovementReasonSchema.Type;
/** Order workflow states recorded by staff. No carrier tracking or delivery ETA is implied. */
export const OrderStatusSchema = Schema.Literals(['NEW', 'CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'CANCELLED']);
export type OrderStatus = typeof OrderStatusSchema.Type;

/** Non-negative integer amount in CZK minor units (haléře). */
export const EntityIdSchema = Schema.String.pipe(Schema.brand('MerchandiseEntityId')).check(...identifierLengthChecks);
export type EntityId = typeof EntityIdSchema.Type;

export const MinorAmountSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const TextSchema = (maximum: number) => Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));

export const PriceHistoryEntrySchema = Schema.Struct({
  /** Snapshot before the edit; optional for legacy and initial-price entries. */
  changedBy: Schema.optionalKey(PrincipalRefSchema),
  effectiveFrom: Schema.DateTimeUtcFromString,
  previousPriceMinor: Schema.optionalKey(MinorAmountSchema),
  priceMinor: MinorAmountSchema,
});
export type PriceHistoryEntry = typeof PriceHistoryEntrySchema.Type;

export const VariantIdSchema = VariantIdReferenceSchema.check(...identifierLengthChecks);
export type VariantId = typeof VariantIdSchema.Type;

/**
 * Product variant. Legacy informational variants carry only name/attributes. A „real“ variant has its own
 * identity (`id`), SKU, net price (`priceMinor`), stock (ledger movements with `variantId`) and `active` flag.
 * `name` is the customer-facing label, e.g. „250 g / zrnková“.
 */
/** Source catalog gross tiers; legacy priceMinor remains net. */
export const CatalogParameterSchema = Schema.Struct({
  label: Schema.String,
  unit: Schema.String,
  value: Schema.String,
});
export const PriceTierSchema = Schema.Struct({
  minimumQuantity: Schema.Finite,
  priceExcludingVatMinor: MinorAmountSchema,
  priceMinor: MinorAmountSchema,
});
/** Explicit adoption; absence retains the existing minimum/mandatory-package contract. */
export const OrderQuantityModeSchema = Schema.Literals(['MINIMUM_MULTIPLE', 'LEGACY_PACKAGES']);
export type OrderQuantityMode = typeof OrderQuantityModeSchema.Type;
export const CatalogFieldsSchema = Schema.Struct({
  imageSrc: Schema.optionalKey(Schema.String),
  minimumQuantity: Schema.optionalKey(Schema.Finite),
  orderQuantityMode: Schema.optionalKey(OrderQuantityModeSchema),
  /** Strike-through gross price (VAT included). A patch cannot delete a key, so 0 means none. */
  originalPriceMinor: Schema.optionalKey(MinorAmountSchema),
  packageQuantity: Schema.optionalKey(Schema.Finite),
  parameters: CatalogParameterSchema.pipe(Schema.Array, Schema.optionalKey),
  priceTiers: PriceTierSchema.pipe(Schema.Array, Schema.optionalKey),
  sourceId: Schema.optionalKey(CatalogSourceIdSchema),
  sourceUnit: Schema.optionalKey(Schema.String),
});
/** Storefront labels: akce / doporučujeme / výprodej / novinka. Absent means false. */
export const CatalogFlagsSchema = Schema.Struct({
  isAction: Schema.optionalKey(Schema.Boolean),
  isNew: Schema.optionalKey(Schema.Boolean),
  isRecommended: Schema.optionalKey(Schema.Boolean),
  isSale: Schema.optionalKey(Schema.Boolean),
});
export const MAX_CUT_LENGTH_MM = 100_000;
export const MAX_CUT_PIECES = 100;
export const CutLengthMmSchema = Schema.Int.check(Schema.isBetween({ maximum: MAX_CUT_LENGTH_MM, minimum: 1 }));

/** Nominal finished lengths, spot price per physical cut and the allowance of this bar type. */
export const ProfileCuttingSchema = Schema.Struct({
  cuttingNetMinorPerCut: MinorAmountSchema.check(Schema.isLessThanOrEqualTo(9_999_999)),
  enabled: Schema.Boolean,
  freeCutsPerBar: Schema.Literals([0, 1]),
  kerfMm: Schema.Int.check(Schema.isBetween({ maximum: 25, minimum: 0 })),
  minimumLengthMm: CutLengthMmSchema,
  productionLengthMm: CutLengthMmSchema,
  stepMm: CutLengthMmSchema,
}).check(
  Schema.makeFilter(({ kerfMm, minimumLengthMm, productionLengthMm, stepMm }) =>
    minimumLengthMm <= productionLengthMm && stepMm <= productionLengthMm && kerfMm < productionLengthMm
      ? undefined
      : 'Cutting limits must fit the production length',
  ),
);
export type ProfileCutting = typeof ProfileCuttingSchema.Type;

export const DimensionMmSchema = Schema.Int.check(Schema.isBetween({ maximum: 1_000_000_000, minimum: 1 }));
/** A weight in grams; the ERP holds decimals (7.07 g). */
export const PositiveGramsSchema = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(1_000_000_000),
);

export const ProductVariantSchema = Schema.Struct({
  ...CatalogFieldsSchema.fields,
  ...CatalogFlagsSchema.fields,
  active: Schema.optionalKey(Schema.Boolean),
  attributes: Schema.Trim.check(Schema.isMaxLength(1000)),
  cutting: Schema.optionalKey(ProfileCuttingSchema),
  /** Variant description for the storefront variant detail; '' means none. */
  description: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(2000))),
  /** Length of one piece of the variant; without it the product's own length holds. */
  lengthMm: Schema.optionalKey(DimensionMmSchema),
  /** Variant weight in grams per sales unit; 0 means none. */
  weightGrams: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ maximum: 1_000_000_000, minimum: 0 }))),
  /**
   * The stored gross unit price (VAT included) when the variant has no tiers: set by the server when the price is
   * entered, at the rate Tax gives the classification then. A later rate change never moves it; a value a client sends
   * is ignored.
   */
  grossPriceMinor: Schema.optionalKey(MinorAmountSchema),
  id: Schema.optionalKey(VariantIdSchema),
  /** The label in the other shop languages, where the source has one; `name` is the Czech label. */
  localized: Schema.optionalKey(LocalizedVariantNamesSchema),
  name: TextSchema(100),
  priceHistory: PriceHistoryEntrySchema.pipe(Schema.Array, Schema.optionalKey),
  priceMinor: Schema.optionalKey(MinorAmountSchema),
  sku: Schema.optionalKey(TextSchema(64)),
  unit: Schema.optionalKey(Schema.String),
  /** Server-owned: the main Catalog variant a Symmy import maps here. A value a client sends is ignored. */
  catalogVariantId: Schema.optionalKey(CatalogVariantIdReferenceSchema),
  /**
   * Server-owned: the order multiple the ERP sets through Symmy (Abra's indivisible quantity; absent when it holds
   * none). The ERP owns this zero-based step and the separate minimum. Staff edits keep both; client values are ignored.
   */
  sourceOrderMultiple: Schema.optionalKey(Schema.Finite),
  /** ABRA storecards.discountsexcluded. Only an explicit false allows dealer discounts. */
  discountsExcluded: Schema.optionalKey(Schema.Boolean),
  /** Server-owned: `lengthMm` / `weightGrams` is the ERP's; a staff edit keeps it. A client value is ignored. */
  sourceLength: Schema.optionalKey(Schema.Literal(true)),
  sourceWeight: Schema.optionalKey(Schema.Literal(true)),
  /** Server-owned: `packageQuantity` is the ERP's pack; a staff edit keeps it. A client value is ignored. */
  sourcePackaging: Schema.optionalKey(Schema.Literal(true)),
  /** Server-owned: the ERP owns `unit` (and the storefront unit is cleared); a staff edit keeps both. A client value is ignored. */
  sourceUnitOwned: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Server-owned: the ERP set the variant's quantity tiers through Symmy, so they are shown read-only and a staff edit
   * keeps them. A client value is ignored.
   */
  sourcePriceTiers: Schema.optionalKey(Schema.Literal(true)),
});
export type ProductVariant = typeof ProductVariantSchema.Type;

/** A variant with an identity and a price is a real sellable variant. */
const RealVariantSchema = Schema.Struct({
  ...ProductVariantSchema.fields,
  id: VariantIdSchema,
  priceMinor: MinorAmountSchema,
});
export const isRealVariant = Schema.is(RealVariantSchema);

export const AvailabilitySchema = Schema.Literals(['IN_STOCK', 'LOW_STOCK', 'OUT_OF_STOCK', 'UNKNOWN']);
export type Availability = typeof AvailabilitySchema.Type;

/** Image reference: relative storefront path (`/img/<slug>.svg`) or absolute http(s) URL. */
export const ImageRefSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500));

/** Optional keys preserve old JSONB snapshots; null and empty values explicitly clear metadata. */
const MeasurementSchema = Schema.OptionFromNullOr(DimensionMmSchema);
/** One audited catalog-content change; `fields` are Czech field labels, `before`/`after` Czech summaries. */
export const CatalogChangeSchema = Schema.Struct({
  actor: PrincipalRefSchema,
  after: Schema.String,
  at: Schema.DateTimeUtcFromString,
  before: Schema.String,
  fields: Schema.Array(Schema.String),
});
export type CatalogChange = typeof CatalogChangeSchema.Type;
/** Storefront category (AKROS source shape + optional audit history). `position` orders siblings ascending. */
export const CatalogCategorySchema = Schema.Struct({
  description: Schema.String,
  hasChildren: Schema.Boolean,
  heading: Schema.String,
  history: CatalogChangeSchema.pipe(Schema.Array, Schema.optionalKey),
  id: CatalogCategoryIdSchema,
  imageAlt: Schema.String,
  imageSrc: Schema.String,
  /** Server-kept: the other-language slugs it answered to before (an old URL moves to the current one). */
  formerSlugs: Schema.optionalKey(FormerSlugsSchema),
  /** Name and slug in the other shop languages, where the source has them; `name` and `slug` are Czech. */
  localized: Schema.optionalKey(LocalizedNamesSchema),
  longDescription: Schema.String,
  name: TextSchema(200),
  parentId: Schema.OptionFromNullOr(CatalogCategoryIdSchema),
  position: Schema.Finite,
  published: Schema.optionalKey(Schema.Boolean),
  /** Manual SEO; absent or '' means automatic (`storefront-seo`). */
  seoDescription: Schema.optionalKey(Schema.String),
  seoTitle: Schema.optionalKey(Schema.String),
  slug: TextSchema(200),
});
export type CatalogCategory = typeof CatalogCategorySchema.Type;

/**
 * Category as reads return it. Trees carry only the navigation fields (id, parent, name, slug, position,
 * children flag, published); the content fields are present for the category a read asks about in detail.
 */
export const CategoryNodeSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  hasChildren: Schema.Boolean,
  heading: Schema.optionalKey(Schema.String),
  history: CatalogChangeSchema.pipe(Schema.Array, Schema.optionalKey),
  id: CatalogCategoryIdSchema,
  imageAlt: Schema.optionalKey(Schema.String),
  imageSrc: Schema.optionalKey(Schema.String),
  localized: Schema.optionalKey(LocalizedNamesSchema),
  longDescription: Schema.optionalKey(Schema.String),
  name: Schema.String,
  parentId: Schema.OptionFromNullOr(CatalogCategoryIdSchema),
  position: Schema.Finite,
  published: Schema.optionalKey(Schema.Boolean),
  /** Manual SEO; absent or '' means automatic (`storefront-seo`). */
  seoDescription: Schema.optionalKey(Schema.String),
  seoTitle: Schema.optionalKey(Schema.String),
  slug: Schema.String,
});
export type CategoryNode = typeof CategoryNodeSchema.Type;

export const StorefrontAppIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(/^[a-z][a-z0-9-]*$/u),
).pipe(Schema.brand('MerchandiseStorefrontAppId'));
export const FeedNameSchema = Schema.Literals(['google.xml', 'heureka.xml', 'zbozi.xml']);
export const FeedTokenDigestSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const FeedAccessSchema = Schema.Union([Schema.Literal('public'), FeedTokenDigestSchema]);
export const FeedLockSchema = Schema.Struct({
  feed: FeedNameSchema,
  marketId: Schema.optionalKey(MarketIdSchema),
  tokenDigest: FeedTokenDigestSchema,
});
export const WarehouseDisplaySchema = Schema.Literals(['availability', 'quantity', 'hidden']);
export type WarehouseDisplay = typeof WarehouseDisplaySchema.Type;
export const WarehouseDisplayReadSchema = WarehouseDisplaySchema.pipe(
  Schema.catchDecoding(() => Effect.succeedSome('availability' as const)),
);

/** Catalog presentation settings, scoped to this company and keyed by registered storefront application id. */
export const StorefrontCatalogSettingsSchema = Schema.Record(
  StorefrontAppIdSchema,
  Schema.Struct({
    feedLocks: FeedLockSchema.pipe(Schema.Array, Schema.optionalKey),
    mainSourceProductsOnly: Schema.Boolean,
    onlinePaymentByShipping: Schema.optionalKey(AkrosOnlinePaymentSchema),
    orderEmails: Schema.optionalKey(OrderEmailsSchema),
    parcelTariffs: Schema.optionalKey(AkrosParcelSettingsSchema),
    searchRules: Schema.optionalKey(SearchRulesSchema),
    warehouseDisplay: Schema.optionalKey(WarehouseDisplayReadSchema),
  }),
);
export type StorefrontCatalogSettings = typeof StorefrontCatalogSettingsSchema.Type;
export const orderEmailsFor = (settings: StorefrontCatalogSettings, appId: string) =>
  Option.match(Schema.decodeUnknownOption(StorefrontAppIdSchema)(appId), {
    onNone: () => [],
    onSome: (id) => settings[id]?.orderEmails ?? defaultOrderEmails(id),
  });
const akrosShopId = StorefrontAppIdSchema.make('akros-storefront');
export const akrosOnlinePaymentOf = (settings: StorefrontCatalogSettings) =>
  settings[akrosShopId]?.onlinePaymentByShipping ?? defaultAkrosOnlinePayment;
/** Both AKROS channels use the company's current CZK parcel settings. */
export const akrosParcelSettingsOf = (settings: StorefrontCatalogSettings) =>
  settings[akrosShopId]?.parcelTariffs ?? defaultAkrosParcelSettings;
/** Both AKROS channels search by the same rules. */
export const akrosSearchRulesOf = (settings: StorefrontCatalogSettings) => settings[akrosShopId]?.searchRules ?? [];
/** Both stage shops sell the imported AKROS source catalogue, so they list only its main products by default. */
const MAIN_SOURCE_PRODUCTS_ONLY_STOREFRONTS: ReadonlySet<string> = new Set([
  'akros-storefront',
  'sroubshop-storefront',
]);
export const mainSourceProductsOnlyFor = (settings: StorefrontCatalogSettings, storefrontAppId: string): boolean =>
  Option.match(Schema.decodeUnknownOption(StorefrontAppIdSchema)(storefrontAppId), {
    onNone: () => false,
    onSome: (id) => settings[id]?.mainSourceProductsOnly ?? MAIN_SOURCE_PRODUCTS_ONLY_STOREFRONTS.has(id),
  });
export const warehouseDisplayFor = (settings: StorefrontCatalogSettings, storefrontAppId: string): WarehouseDisplay =>
  Option.match(Schema.decodeUnknownOption(StorefrontAppIdSchema)(storefrontAppId), {
    onNone: () => 'availability',
    onSome: (id) => settings[id]?.warehouseDisplay ?? 'availability',
  });

export const ProductMetadataSchema = Schema.Struct({
  ...CatalogFieldsSchema.fields,
  /** Optional direct memberships in addition to the primary category; absent preserves legacy behavior. */
  additionalCategoryIds: Schema.optionalKey(Schema.Array(CatalogCategoryIdSchema).check(Schema.isMaxLength(100))),
  categoryId: Schema.optionalKey(CatalogCategoryIdSchema),
  /** Brand / manufacturer shown by storefronts; '' means none (a patch cannot delete a key). */
  brand: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(120))),
  /** Manual SEO; absent or '' means automatic (`storefront-seo`). */
  seoDescription: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(500))),
  seoTitle: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(200))),
  /** Downloadable documents (datasheets, certificates); [] means none. */
  documents: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        label: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
        url: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
      }),
    ).check(Schema.isMaxLength(20)),
  ),
  /** Hand-picked related products in display order; [] means none. */
  relatedProductIds: Schema.optionalKey(Schema.Array(ProductIdReferenceSchema).check(Schema.isMaxLength(12))),
  /** Owner-derived membership closure: primary leaf-to-root first, then additional paths without duplicates. */
  categoryPathIds: CatalogCategoryIdSchema.pipe(Schema.Array, Schema.optionalKey),
  description: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(20_000))),
  featuredPosition: Schema.Finite.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  heightMm: Schema.optionalKey(MeasurementSchema),
  /** Alt text of the main image (storefront `imageAlt`). The gallery is `images`; paragraphs derive from `description`. */
  imageAlt: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(300))),
  images: Schema.optionalKey(Schema.Array(ImageRefSchema).check(Schema.isMaxLength(20))),
  isAction: Schema.optionalKey(Schema.Boolean),
  isNew: Schema.optionalKey(Schema.Boolean),
  isRecommended: Schema.optionalKey(Schema.Boolean),
  isSale: Schema.optionalKey(Schema.Boolean),
  lengthMm: Schema.optionalKey(MeasurementSchema),
  /**
   * Name and URL slug in the other shop languages, where the source has them; `name` and `slug` are Czech. A patch
   * replaces the whole set; a name without a slug gets one derived from it.
   */
  localized: Schema.optionalKey(LocalizedNamesSchema),
  sourceGroupId: Schema.optionalKey(SourceGroupIdSchema),
  /** Imported main catalog item. False keeps orphan source variants out of lists, but not direct reads. */
  sourceBaseProduct: Schema.optionalKey(Schema.Boolean),
  sourceProductId: Schema.optionalKey(SourceProductIdSchema),
  /** Storefront visibility; absent means published when active. */
  published: Schema.optionalKey(Schema.Boolean),
  shortDescription: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(500))),
  slug: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  /** `false` means stock is not tracked here, so availability is reported as UNKNOWN („nelze ověřit“). */
  stockTracked: Schema.optionalKey(Schema.Boolean),
  variants: Schema.optionalKey(Schema.Array(ProductVariantSchema).check(Schema.isMaxLength(1000))),
  weightGrams: PositiveGramsSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  widthMm: Schema.optionalKey(MeasurementSchema),
});
export type ProductMetadata = typeof ProductMetadataSchema.Type;

export const StockObservationsSchema = Schema.Record(Schema.String, Schema.DateTimeUtcFromString);

export const ProductSchema = Schema.Struct({
  demoArchive: Schema.optionalKey(
    Schema.Struct({
      actor: PrincipalRefSchema,
      at: Schema.DateTimeUtcFromString,
      reason: Schema.String,
    }),
  ),
  /** Catalog-content audit (name, descriptions, images, category, parameters, labels…), oldest first, max 50. */
  contentHistory: CatalogChangeSchema.pipe(Schema.Array, Schema.optionalKey),
  /**
   * Server-kept: every photo the gallery, the main image or a variant has shown (`photoLibraryAfter`), so staff can
   * give a variant an earlier photo again. Never part of a patch; storefront reads drop it.
   */
  photoLibrary: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(PRODUCT_PHOTO_LIBRARY_LIMIT))),
  /**
   * Server-owned provenance of a product the ERP connector Symmy imported ("Importováno přes Symmy"). Outside
   * ProductMetadataSchema, so no product command can set, change or erase it; only UpsertSourceProduct writes it.
   */
  importedVia: Schema.optionalKey(Schema.Literal('symmy')),
  /** The Symmy product code (also the product's SKU). */
  erpCode: Schema.optionalKey(Schema.String),
  /** The main Catalog product this row mirrors. */
  catalogProductId: Schema.optionalKey(CatalogProductIdReferenceSchema),
  /**
   * Server-owned: the shop languages whose product name the ERP owns (UpsertSourceProduct named them). Staff edit the
   * name only in the other languages; an ERP payload without a language leaves its stored name as it is.
   */
  sourceLocales: TranslatedLocaleSchema.pipe(Schema.Array, Schema.optionalKey),
  /** Server-kept: the other-language slugs the product answered to before (an old URL moves to the current one). */
  formerSlugs: Schema.optionalKey(FormerSlugsSchema),
  /** The main Catalog variant of a product imported with exactly one variant (no merchandise variants). */
  catalogVariantId: Schema.optionalKey(CatalogVariantIdReferenceSchema),
  /**
   * Server-owned: the order multiple the ERP sets through Symmy for a product sold without variants (Abra's indivisible
   * quantity). The ERP owns this zero-based step and the separate minimum. Only UpsertSourceProduct writes them.
   */
  sourceOrderMultiple: Schema.optionalKey(Schema.Finite),
  /** ABRA storecards.discountsexcluded. Only an explicit false allows dealer discounts. */
  discountsExcluded: Schema.optionalKey(Schema.Boolean),
  /** Server-owned: `lengthMm` / `weightGrams` of a product sold without variants is the ERP's; a staff edit keeps it. */
  sourceLength: Schema.optionalKey(Schema.Literal(true)),
  sourceWeight: Schema.optionalKey(Schema.Literal(true)),
  /** Server-owned: `packageQuantity` of a product sold without variants is the ERP's pack; a staff edit keeps it. */
  sourcePackaging: Schema.optionalKey(Schema.Literal(true)),
  /** Server-owned: the ERP owns the unit of a product sold without variants (`unit`); a staff edit keeps it. */
  sourceUnitOwned: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Server-owned: the ERP set the quantity tiers of a product sold without variants through Symmy, so they are shown
   * read-only and a staff edit keeps them. A client value is ignored.
   */
  sourcePriceTiers: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Server-owned: when staff unlinked this shop product from Symmy ("Odpojit od Symmy"). The Symmy copy does not link
   * it by its SKU again until the ERP changes the source product after this moment, or staff allow the link again.
   */
  symmyLinkRefusedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  /**
   * Server-owned: who took the row off sale. STAFF's choice holds until staff change it; what the ERP's lifecycle took
   * off (SOURCE) it can bring back. A row hidden before this was recorded has none.
   */
  offSaleBy: Schema.optionalKey(Schema.Literals(['STAFF', 'SOURCE'])),
  /**
   * Server-owned: Catalog variants of the row whose price the shop may not use, because Pricing ended it, or that have
   * none yet while no other has. AKROS hides just those variants, and the row once none of its variants has a price; in
   * any other shop the row is off sale while there is one. Nobody can overrule it; `publish` is what the shop wants
   * besides that, and holds again once the price is back.
   */
  priceHold: Schema.optionalKey(
    Schema.Struct({ catalogVariantIds: Schema.Array(CatalogVariantIdReferenceSchema), publish: Schema.Boolean }),
  ),
  /** Last accepted Inventory balance per native stock target, independent of subsequent shop movements. */
  symmyStock: Schema.Struct({
    catalogVariantId: CatalogVariantIdReferenceSchema,
    observations: Schema.optionalKey(StockObservationsSchema),
    onHand: Schema.Finite,
    variantId: Schema.optionalKey(VariantIdSchema),
  }).pipe(Schema.Array, Schema.optionalKey),
  ...ProductMetadataSchema.fields,
  active: Schema.Boolean,
  category: TextSchema(120),
  createdAt: Schema.DateTimeUtcFromString,
  currentPriceMinor: MinorAmountSchema,
  /**
   * The stored gross unit price (VAT included) of a product without variants or tiers: set by the server when the
   * price is entered, at the rate Tax gives the classification then. A later rate change never moves it.
   */
  grossPriceMinor: Schema.optionalKey(MinorAmountSchema),
  id: ProductIdSchema,
  lowStockThreshold: MinorAmountSchema,
  name: TextSchema(200),
  priceHistory: Schema.Array(PriceHistoryEntrySchema),
  sku: TextSchema(64),
  unit: ProductUnitSchema,
  updatedAt: Schema.DateTimeUtcFromString,
  /** The VAT classification; its rate is the company's rule in Tax at the instant of sale. */
  taxClassificationCode: CzVatClassificationCodeSchema,
});
export type Product = typeof ProductSchema.Type;

/** SKUs match case-insensitively and ignore surrounding spaces, so "ms-ergo" and "MS-ERGO" are one product. */
export const sameSku = (left: string, right: string): boolean =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

/** Unit price including VAT shown next to the net one (information only, never multiplied by a quantity). */
export {
  discountedNetMinor,
  grossUnitPriceMinor,
  quantityTierForQuantity,
} from '@app/shared-contracts/order-line-amounts';

/** Variant plus derived stock, availability and gross price. */
export const VariantRecordSchema = Schema.Struct({
  ...CatalogFieldsSchema.fields,
  ...CatalogFlagsSchema.fields,
  active: Schema.Boolean,
  attributes: Schema.String,
  availability: AvailabilitySchema,
  cutting: Schema.optionalKey(ProfileCuttingSchema),
  description: Schema.optionalKey(Schema.String),
  lengthMm: Schema.optionalKey(Schema.Finite),
  weightGrams: Schema.optionalKey(Schema.Finite),
  /** Absent when the product's classification is not sellable now (staff reads only). */
  grossPriceMinor: Schema.optionalKey(MinorAmountSchema),
  id: VariantIdSchema,
  localized: Schema.optionalKey(LocalizedVariantNamesSchema),
  name: Schema.String,
  priceHistory: Schema.Array(PriceHistoryEntrySchema),
  priceMinor: MinorAmountSchema,
  sku: Schema.String,
  stockOnHand: Schema.Finite,
  unit: Schema.optionalKey(Schema.String),
  /** Storefront reads only: the main Catalog variant a variant linked through Symmy is priced by (customer prices). */
  catalogVariantId: Schema.optionalKey(CatalogVariantIdReferenceSchema),
  /** The ERP's order multiple when the ERP owns the variant's order rule (see ProductVariantSchema). */
  sourceOrderMultiple: Schema.optionalKey(Schema.Finite),
  /** ABRA storecards.discountsexcluded. Only an explicit false allows dealer discounts. */
  discountsExcluded: Schema.optionalKey(Schema.Boolean),
  /** The ERP owns the variant's pack (see ProductVariantSchema). */
  sourcePackaging: Schema.optionalKey(Schema.Literal(true)),
});
export type VariantRecord = typeof VariantRecordSchema.Type;

export const VariantSummarySchema = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The smallest first orderable quantity among the variants (minimum rounded up to whole packages); null without any. */
  firstOrderableQuantity: Schema.OptionFromNullOr(Schema.Finite),
  /** The lowest CZK gross of the orderable variants at their first orderable quantity (the CZK „from“ price). */
  minGrossPriceMinor: Schema.OptionFromNullOr(MinorAmountSchema),
  /**
   * The lowest CZK net of the orderable variants at their first orderable quantity (the net of the quantity break it
   * reaches, else the variant's net): a market's „from“ price is this net in the market plus VAT (`marketGrossMinor`).
   */
  minNetPriceMinor: MinorAmountSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  stockOnHand: Schema.Finite,
  units: Schema.Array(Schema.String),
});

/** One verified leaf's current presentation, never a quote or a new purchase authority. All amounts use currency. */
export const SearchVariantOfferSchema = Schema.Struct({
  availability: AvailabilitySchema,
  currency: MarketCurrencySchema,
  displayPriceExcludingVatMinor: Schema.optionalKey(MinorAmountSchema),
  grossPriceMinor: MinorAmountSchema,
  id: VariantIdSchema,
  imageSrc: Schema.optionalKey(Schema.String),
  localized: Schema.optionalKey(LocalizedVariantNamesSchema),
  minimumQuantity: Schema.optionalKey(Schema.Finite),
  name: Schema.String,
  orderQuantityMode: Schema.optionalKey(OrderQuantityModeSchema),
  originalPriceMinor: Schema.optionalKey(MinorAmountSchema),
  packageQuantity: Schema.optionalKey(Schema.Finite),
  /** Market-converted net display amount, not an unconverted seller/base price. */
  priceMinor: MinorAmountSchema,
  sku: Schema.String,
  sourceUnit: Schema.optionalKey(Schema.String),
  stockOnHand: Schema.Finite,
  unit: Schema.String,
});
export type SearchVariantOffer = typeof SearchVariantOfferSchema.Type;

/** Attribution is whole-substring leaf matching, separate from catalog all-word inclusion. No variant arrays. */
export const SearchMatchSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('single'), variant: SearchVariantOfferSchema }),
  Schema.Struct({ count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)), kind: Schema.Literal('multiple') }),
  Schema.Struct({
    kind: Schema.Literals(['product', 'unattributed']),
    /** Header presentation fallback only: the entire active sellable set has exactly one leaf. */
    onlyVariant: Schema.optionalKey(SearchVariantOfferSchema),
  }),
]);
export type SearchMatch = typeof SearchMatchSchema.Type;

/** Bounded storefront-only size labels; the total includes variants beyond the three-name preview. */
export const StorefrontVariantPreviewSchema = Schema.Struct({
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  variants: Schema.Array(
    Schema.Struct({
      id: VariantIdSchema,
      localized: Schema.optionalKey(LocalizedVariantNamesSchema),
      name: TextSchema(100),
    }),
  ).check(Schema.isMaxLength(3)),
});

const { offSaleBy: _offSaleBy, priceHold: _priceHold, ...shownProductFields } = ProductSchema.fields;
/** Product plus values derived from the stock ledger and current price at read time. */
export const ProductRecordSchema = Schema.Struct({
  ...shownProductFields,
  availability: Schema.optionalKey(AvailabilitySchema),
  grossPriceMinor: Schema.optionalKey(MinorAmountSchema),
  lowStock: Schema.Boolean,
  stockOnHand: Schema.Finite,
  stockValueMinor: Schema.Int,
  /** Staff reads; storefront reads replace it with `vatRate`. */
  taxClassificationCode: Schema.optionalKey(CzVatClassificationCodeSchema),
  /** Storefront reads: the rate the product's prices include. Unsellable products are never on the storefront. */
  vatRate: Schema.optionalKey(VatPercentSchema),
  /** Nonblank storefront search only; verified on current owner rows within the governed read. */
  searchMatch: Schema.optionalKey(SearchMatchSchema),
  variantRecords: VariantRecordSchema.pipe(Schema.Array, Schema.optionalKey),
  /**
   * Storefront reads: the product's active sellable variants in aggregate (count, lowest gross price, summed stock,
   * distinct units). Listing cards read only this; detail reads `variantRecords`.
   */
  /** Staff list rows: number of sellable variants (active or not), counted in SQL; detail reads `variantRecords`. */
  variantCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  variantSummary: Schema.optionalKey(VariantSummarySchema),
  /** Storefront cards: first three active sellable names in owner order and the total number of those variants. */
  storefrontVariantPreview: Schema.optionalKey(StorefrontVariantPreviewSchema),
  /** Storefront-only derived fields: `description` split on blank lines, and `images` (or `[imageSrc]`). */
  descriptionParagraphs: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  gallery: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  /** Staff reads of a company with an e-shop: the facts the storefront read filters the product on. */
  storefrontVisibility: Schema.optionalKey(StorefrontVisibilitySchema),
});
export type ProductRecord = typeof ProductRecordSchema.Type;

/** Signed quantity: positive for receipts, negative for issues. */
export const WholeBarCountSchema = Schema.Int.check(Schema.isBetween({ maximum: 100_000_000, minimum: 0 }));

export const StockMovementSchema = Schema.Struct({
  at: Schema.DateTimeUtcFromString,
  delta: Schema.Finite,
  id: StockMovementIdSchema,
  note: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(2000))),
  productId: ProductIdSchema,
  reason: StockMovementReasonSchema,
  reference: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(200))),
  variantId: Schema.optionalKey(VariantIdSchema),
  wholeBarCount: Schema.optionalKey(WholeBarCountSchema),
  wholeBarLengthMm: Schema.optionalKey(CutLengthMmSchema),
});
export type StockMovement = typeof StockMovementSchema.Type;

/**
 * The signed-in customer's own Price Group price of one unit imported or linked through Symmy (the unit's main Catalog
 * variant), as the storefront server read it from Pricing through Commerce's portal for that customer: the net (PRE_TAX)
 * amount and the group. A storefront order line priced with it charges its gross at the line's rate, for every quantity.
 */
export const CustomerGroupPriceSchema = Schema.Struct({
  catalogVariantId: CatalogVariantIdReferenceSchema.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  netMinor: MinorAmountSchema,
  priceGroupId: PriceGroupIdReferenceSchema.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});
export type CustomerGroupPrice = typeof CustomerGroupPriceSchema.Type;

/** Local checkout fixture. Inventory for this variant consists exclusively of whole bars. */
export const AKROS_CUT_PILOT = {
  // AKROS tariff for welded tubes Ø 6–12 mm. The pilot treats the first cut on each bar as free.
  cuttingNetMinorPerCut: 3000,
  freeCutsPerBar: 1,
  maximumPieces: 100,
  minimumLengthMm: 1000,
  productionLengthMm: 6000,
  sku: 'AKROS-CUT-PILOT-6M',
  stepMm: 1000,
} as const;

export const OrderCutRequestSchema = Schema.Struct({
  cutLengthMm: CutLengthMmSchema,
  pieceCount: Schema.Int.check(Schema.isBetween({ maximum: MAX_CUT_PIECES, minimum: 1 })),
});

export const OrderCutSnapshotSchema = Schema.Struct({
  ...OrderCutRequestSchema.fields,
  bars: Schema.Int.check(Schema.isGreaterThan(0)),
  billableCutCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  cutCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cuttingGrossMinor: MinorAmountSchema,
  cuttingVatMinor: MinorAmountSchema,
  kerfMm: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  materialGrossMinor: Schema.optionalKey(MinorAmountSchema),
  materialNetMinor: Schema.optionalKey(MinorAmountSchema),
  productionLengthMm: Schema.Int.check(Schema.isGreaterThan(0)),
  profile: Schema.optionalKey(ProfileCuttingSchema),
});

export const CommercialOrderLineSchema = Schema.Struct({
  cut: Schema.optionalKey(OrderCutSnapshotSchema),
  productId: ProductIdSchema,
  productName: TextSchema(200),
  quantity: Schema.Finite.check(Schema.isGreaterThan(0)),
  sku: TextSchema(64),
  /** Sales unit snapshot at order time (e.g. ks, m); absent on lines older than unit snapshots. */
  unit: Schema.optionalKey(TextSchema(40)),
  unitPriceMinor: MinorAmountSchema,
  variantId: Schema.optionalKey(VariantIdSchema),
  variantName: Schema.optionalKey(Schema.String),
  /** The rate in force when the line was created; history keeps it whatever Tax says later. */
  vatRate: VatPercentSchema,
  /** The product's classification then; absent only on lines older than classifications that carried 0 %. */
  taxClassificationCode: Schema.optionalKey(CzVatClassificationCodeSchema),
  /** The Tax rule revision the rate came from; absent for a non-payer and for lines older than Tax. */
  taxRuleRevisionId: Schema.optionalKey(TaxRuleRevisionIdSchema),
  /** A storefront line charged at the customer's own Price Group price: that price (its net) and the group. */
  customerGroupPrice: Schema.optionalKey(CustomerGroupPriceSchema),
  dealerDiscount: Schema.optionalKey(DealerDiscountSchema),
});

export const OrderLineSchema = Schema.Struct({
  ...CommercialOrderLineSchema.fields,
  /** Original AKROS quantities in the line's sales unit, independent of later stock and staff edits. */
  availabilityAtOrder: Schema.optionalKey(
    Schema.Struct({
      backordered: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      inStock: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
});
export type OrderLine = typeof OrderLineSchema.Type;

export const ShippingMethodSchema = Schema.Literals([
  'ZASILKOVNA',
  'PPL',
  'DPD',
  'TOPTRANS',
  'CESKA_POSTA',
  'OSOBNI_ODBER',
]);
export type ShippingMethod = typeof ShippingMethodSchema.Type;

/**
 * Owner shipping tariffs, gross (VAT at the standard rate included). OntOS books no carrier: the order carries the
 * method code and its Czech name to the ERP, which orders the pickup. DPD and Toptrans (pallet and bulky freight) are
 * flat demo tariffs until the shop owner's price list replaces them.
 */
export const shippingMethods = {
  CESKA_POSTA: { grossPriceMinor: 11_900, label: 'Česká pošta – doručení na adresu' },
  DPD: { grossPriceMinor: 13_900, label: 'DPD – doručení na adresu' },
  OSOBNI_ODBER: { grossPriceMinor: 0, label: 'Osobní odběr' },
  PPL: { grossPriceMinor: 12_900, label: 'PPL – doručení na adresu' },
  TOPTRANS: { grossPriceMinor: 59_000, label: 'Toptrans – doručení na adresu (paletová a nadrozměrná zásilka)' },
  ZASILKOVNA: { grossPriceMinor: 7900, label: 'Zásilkovna – výdejní místo' },
} satisfies Readonly<Record<ShippingMethod, { readonly grossPriceMinor: number; readonly label: string }>>;

/**
 * Payment methods offered by the storefront. Online gateway is Comgate where the storefront has a merchant, or the
 * hosted mock gateway in the demo. Cash on delivery is collected by the carrier; cash at the store is paid at the
 * e-shop's own store when the shopper picks the order up.
 */
export const StorefrontPaymentMethodSchema = Schema.Literals([
  'BANK_TRANSFER_ADVANCE',
  'CASH_ON_DELIVERY',
  'CASH_AT_STORE',
  'ONLINE_GATEWAY',
]);
export type StorefrontPaymentMethod = typeof StorefrontPaymentMethodSchema.Type;
export const storefrontPaymentMethods = {
  BANK_TRANSFER_ADVANCE: { label: 'Bankovní převod', priceMinor: 0 },
  CASH_AT_STORE: { label: 'Platba v prodejně při převzetí', priceMinor: 0 },
  CASH_ON_DELIVERY: { label: 'Dobírka (platba při převzetí)', priceMinor: 0 },
  ONLINE_GATEWAY: { label: 'Platba kartou', priceMinor: 0 },
} satisfies Readonly<Record<StorefrontPaymentMethod, { readonly label: string; readonly priceMinor: number }>>;

/**
 * Which shipping a payment goes with: cash at the store only with personal pickup, cash on delivery only with a
 * carrier (the carrier collects it), and online card payment never with Toptrans (AKROS restricts that pairing);
 * online payment otherwise goes with every shipping, as does a bank-transfer invoice.
 */
export const paymentFitsShipping = (
  payment: StorefrontPaymentMethod,
  shipping: ShippingMethod,
  online?: AkrosOnlinePayment,
): boolean => {
  if (payment === 'CASH_AT_STORE') {
    return shipping === 'OSOBNI_ODBER';
  }
  if (payment === 'CASH_ON_DELIVERY') {
    return shipping !== 'OSOBNI_ODBER';
  }
  if (payment === 'ONLINE_GATEWAY') {
    if (shipping === 'PPL' || shipping === 'DPD' || shipping === 'OSOBNI_ODBER') {
      return online?.[shipping] ?? true;
    }
    return shipping !== 'TOPTRANS';
  }
  return true;
};

/** The hosted gateway that owns an online payment attempt. `MOCK_HOSTED` is the demo simulation only. */
export const StorefrontPaymentProviderSchema = Schema.Literals(['MOCK_HOSTED', 'COMGATE']);
export type StorefrontPaymentProvider = typeof StorefrontPaymentProviderSchema.Type;

export const OrderPaymentStatusSchema = Schema.Literals(['UNPAID', 'PENDING', 'PAID', 'FAILED', 'CANCELLED']);
export type OrderPaymentStatus = typeof OrderPaymentStatusSchema.Type;

/** The ERP document number the integrator created for the order, e.g. ABRA `OPP-37/2025`. */
export const ErpDocumentNumberSchema = TextSchema(80);

/**
 * The money the ERP holds for a bank-transfer, cash-on-delivery or cash-at-the-store order, as the integrator last reported it from the
 * ERP's paid amount. It is the only writer of PAID for those methods; the card gateway owns card payments.
 */
export const OrderPaymentErpSchema = Schema.Struct({
  /** The ERP document the payment was matched to (advance invoice, invoice), or the order's own ERP document. */
  documentNumber: ErpDocumentNumberSchema,
  paidAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  /** Paid in the order's currency; PAID once it reaches the order total. */
  paidMinor: MinorAmountSchema,
  reportedAt: Schema.DateTimeUtcFromString,
});
export type OrderPaymentErp = typeof OrderPaymentErpSchema.Type;

export const OrderPaymentSchema = Schema.Struct({
  /** Bank transfer, cash on delivery and cash at the store: what the ERP reported as paid. Absent until it reports a payment. */
  erp: Schema.optionalKey(OrderPaymentErpSchema),
  label: Schema.String,
  method: StorefrontPaymentMethodSchema,
  priceMinor: MinorAmountSchema,
  provider: Schema.optionalKey(StorefrontPaymentProviderSchema),
  providerRef: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  /** Absent only on orders recorded before payment outcomes existed; those orders are unpaid. */
  status: Schema.optionalKey(OrderPaymentStatusSchema),
  updatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
});
export type OrderPayment = typeof OrderPaymentSchema.Type;

/**
 * Keep pickup identity consistent across storefront placement, staff editing and audit snapshots. A branded e-shop
 * (`storefrontBrandOf`) names its own pickup point; without a brand pickup stays unnamed.
 */
export const shippingMethodFor = (method: ShippingMethod, brand?: string) =>
  method === 'OSOBNI_ODBER' && brand !== undefined
    ? { ...shippingMethods[method], label: `Osobní odběr – ${brand}` }
    : shippingMethods[method];

export const OrderShippingSchema = Schema.Struct({
  /** Indicative minimum only. While present, priceMinor is zero and order totals exclude freight. */
  fromMinor: Schema.optionalKey(MinorAmountSchema.check(Schema.isGreaterThan(0))),
  label: Schema.String,
  method: ShippingMethodSchema,
  pickupBranch: Schema.optionalKey(AkrosPickupBranchSchema),
  /** The booked gross shipping charge (incl. VAT), never an estimate. */
  priceMinor: MinorAmountSchema,
  /** Not all physical measurements were available: check this parcel before dispatch. */
  requiresReview: Schema.optionalKey(Schema.Literal(true)),
  /** The standard rate in force when the order was placed (0 for a non-payer). */
  vatRate: VatPercentSchema,
});
export type OrderShipping = typeof OrderShippingSchema.Type;

export const OrderContactSchema = Schema.Struct({
  /** Stored lower case, as accounts are: the ERP integrator matches a returning guest by this address. */
  email: Schema.Trim.pipe(
    Schema.decode({ decode: SchemaGetter.toLowerCase(), encode: SchemaGetter.passthrough() }),
  ).check(Schema.isMinLength(3), Schema.isMaxLength(200), Schema.isPattern(/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u)),
  name: TextSchema(200),
  phone: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(40))),
});
export type OrderContact = typeof OrderContactSchema.Type;

/** Person receiving the delivery, independent of the billing/customer contact. */
export const OrderDeliveryRecipientSchema = Schema.Struct({
  firstName: TextSchema(200),
  lastName: TextSchema(200),
  phone: TextSchema(40),
});
export type OrderDeliveryRecipient = typeof OrderDeliveryRecipientSchema.Type;

export const OrderAddressSchema = Schema.Struct({
  city: TextSchema(120),
  country: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(80))),
  postalCode: Schema.Trim.check(Schema.isMinLength(3), Schema.isMaxLength(12)),
  street: TextSchema(200),
});
export type OrderAddress = typeof OrderAddressSchema.Type;

/** Buyer-supplied billing snapshot, not a verified Party identity. IČO keeps leading zeroes. */
export const OrderBillingCompanySchema = Schema.Struct({
  dic: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1)).pipe(Schema.brand('OrderBillingDic'))),
  ico: Schema.optionalKey(Schema.Trim.check(Schema.isPattern(/^\d{8}$/u)).pipe(Schema.brand('OrderBillingIco'))),
  name: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1))),
}).check(Schema.isMinProperties(1));

/** The integrator's own explanation why the ERP refused the order. */
export const ErpImportRejectionReasonSchema = TextSchema(1000);

/** Why the ERP refused one order line: a closed set, so staff know what to change. */
export const ErpImportRejectedLineCodeSchema = Schema.Literals([
  'QUANTITY_NOT_MULTIPLE',
  'UNKNOWN_ITEM',
  'PRICE_MISMATCH',
  'OTHER',
]);
export type ErpImportRejectedLineCode = typeof ErpImportRejectedLineCodeSchema.Type;

/** One refused order line, by the order line's `sku`; only the sku and the code are required. */
export const ErpImportRejectedLineSchema = Schema.Struct({
  code: ErpImportRejectedLineCodeSchema,
  detail: Schema.optionalKey(TextSchema(500)),
  orderedQuantity: Schema.optionalKey(TextSchema(40)),
  requiredMultiple: Schema.optionalKey(TextSchema(40)),
  sku: TextSchema(64),
});
export type ErpImportRejectedLine = typeof ErpImportRejectedLineSchema.Type;
/** The refused lines of one report: at most 50, and absent when the ERP names none. */
export const ErpImportRejectedLinesSchema = Schema.Array(ErpImportRejectedLineSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(50),
);

/**
 * What the ERP integrator last reported about importing the order. Absent: nothing reported yet, the order waits.
 * `rejectedSince` is the first rejection of the current failure streak; repeated reports keep it, and a new reason
 * or new lines replace the old ones.
 */
export const OrderErpImportedSchema = Schema.TaggedStruct('Imported', {
  documentNumber: ErpDocumentNumberSchema,
  reportedAt: Schema.DateTimeUtcFromString,
});
export const OrderErpRejectedSchema = Schema.TaggedStruct('Rejected', {
  lines: Schema.optionalKey(ErpImportRejectedLinesSchema),
  reason: ErpImportRejectionReasonSchema,
  rejectedSince: Schema.DateTimeUtcFromString,
});
export const OrderErpImportSchema = Schema.Union([OrderErpImportedSchema, OrderErpRejectedSchema]);
export type OrderErpImport = typeof OrderErpImportSchema.Type;

/** The ERP's own id of a record (ABRA object id), the idempotency key of what the integrator reports. */
export const ErpRecordIdSchema = TextSchema(80);

/** The order states the ERP may report; NEW is OntOS's own and never comes back from the ERP. */
export const OrderErpReportedStatusSchema = Schema.Literals([
  'CONFIRMED',
  'PACKING',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
]);
export type OrderErpReportedStatus = typeof OrderErpReportedStatusSchema.Type;

/** One parcel of the order as the ERP knows it. A carrier tracking link is https only. */
export const OrderErpShipmentSchema = Schema.Struct({
  carrier: Schema.optionalKey(TextSchema(80)),
  /** When the shopper took this part over; absent means the receipt date is not known. */
  deliveredAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  /** The ERP's package state as text (ABRA `X_PD_Status` label), shown as reported. */
  packageState: Schema.optionalKey(TextSchema(80)),
  shippedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  trackingNumber: Schema.optionalKey(TextSchema(80)),
  trackingUrl: Schema.optionalKey(TextSchema(500).check(Schema.isPattern(/^https:\/\/\S+$/u))),
});
export type OrderErpShipment = typeof OrderErpShipmentSchema.Type;

export const OrderErpDocumentKindSchema = Schema.Literals([
  'DEPOSIT_INVOICE',
  'INVOICE',
  'CREDIT_NOTE',
  'DELIVERY_NOTE',
]);
export type OrderErpDocumentKind = typeof OrderErpDocumentKindSchema.Type;

/** A follow-up ERP document of the order as the integrator reports it (invoice, advance invoice, credit note, delivery note). */
export const OrderErpDocumentReportSchema = Schema.Struct({
  dueAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  issuedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  kind: OrderErpDocumentKindSchema,
  number: ErpDocumentNumberSchema,
  /** Amounts in the order's currency. */
  paidMinor: Schema.optionalKey(MinorAmountSchema),
  totalMinor: Schema.optionalKey(MinorAmountSchema),
  variableSymbol: Schema.optionalKey(TextSchema(20)),
});
export type OrderErpDocumentReport = typeof OrderErpDocumentReportSchema.Type;

/** A Core Media Asset of the company: the identity Core stored a file under. */
export const MediaAssetIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('MediaAssetId'));

/** The ERP's PDF of a document, stored in Core Media and linked to the order (`POST …/orders/{id}/erp-documents`). */
export const OrderErpDocumentFileSchema = Schema.Struct({
  byteSize: Schema.Int.check(Schema.isGreaterThan(0)),
  contentSha256: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  filename: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  mediaAssetId: MediaAssetIdSchema,
});
export type OrderErpDocumentFile = typeof OrderErpDocumentFileSchema.Type;

/**
 * A follow-up ERP document of the order: what the integrator reported, and its PDF once the integrator delivered it.
 * A document is identified by its kind and number.
 */
export const OrderErpDocumentSchema = Schema.Struct({
  ...OrderErpDocumentReportSchema.fields,
  file: Schema.optionalKey(OrderErpDocumentFileSchema),
});
export type OrderErpDocument = typeof OrderErpDocumentSchema.Type;

/** Most documents one order keeps. */
export const ORDER_ERP_DOCUMENTS_MAX = 50;
export const OrderErpShipmentsSchema = Schema.Array(OrderErpShipmentSchema).check(Schema.isMaxLength(20));
export const OrderErpDocumentReportsSchema = Schema.Array(OrderErpDocumentReportSchema).check(
  Schema.isMaxLength(ORDER_ERP_DOCUMENTS_MAX),
);
export const OrderErpDocumentsSchema = Schema.Array(OrderErpDocumentSchema).check(
  Schema.isMaxLength(ORDER_ERP_DOCUMENTS_MAX),
);

/** The key a document is downloaded by: `<kind>~<number>`, URL-safe once encoded. */
export const orderErpDocumentKey = (document: { readonly kind: OrderErpDocumentKind; readonly number: string }) =>
  `${document.kind}~${document.number}`;
/** The ERP's own state text (ABRA header `X_Status`), kept as reported; nothing is derived from it. */
export const ErpAbraStatusSchema = TextSchema(80);

/**
 * What the ERP last reported about the imported order (`POST /api/symmy/v1/orders/{id}/erp-state`). The reported status
 * and payment are applied to the order itself; this keeps the ERP's view, its shipments and its documents. `shipments`
 * and `documents` are replaced as a whole when a report carries them and kept when it leaves them out.
 */
export const OrderErpStateSchema = Schema.Struct({
  abraStatus: Schema.optionalKey(ErpAbraStatusSchema),
  documents: Schema.optionalKey(OrderErpDocumentsSchema),
  /** The ERP's id of the order document; its number is `erpImport.documentNumber`. */
  erpDocumentId: ErpRecordIdSchema,
  /** When the integrator read the ERP; an older report than the stored one is stale. */
  observedAt: Schema.DateTimeUtcFromString,
  shipments: Schema.optionalKey(OrderErpShipmentsSchema),
  /** The order state the ERP reported last. */
  status: Schema.optionalKey(OrderErpReportedStatusSchema),
});
export type OrderErpState = typeof OrderErpStateSchema.Type;

export const OrderHistoryKindSchema = Schema.Literals([
  'CREATED',
  'STATUS',
  'LINES',
  'SHIPPING',
  'PAYMENT',
  'ADDRESS',
  'CONTACT',
  'NOTE',
]);
export type OrderHistoryKind = typeof OrderHistoryKindSchema.Type;

/** One audited change of an order; `before`/`after` are human-readable Czech summaries. */
export const OrderHistoryEntrySchema = Schema.Struct({
  actor: Schema.optionalKey(PrincipalRefSchema),
  actorLabel: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.String),
  at: Schema.DateTimeUtcFromString,
  before: Schema.optionalKey(Schema.String),
  kind: OrderHistoryKindSchema,
  reason: Schema.optionalKey(Schema.String),
});
export type OrderHistoryEntry = typeof OrderHistoryEntrySchema.Type;

export const OrderChannelSchema = Schema.Literals(['STAFF', 'STOREFRONT']);
export type OrderChannel = typeof OrderChannelSchema.Type;

/** Who of the staff placed an order on the shop on behalf of its customer, and whether it is only a test order. */
export const OrderPlacedByStaffSchema = Schema.Struct({
  staffName: TextSchema(300),
  staffPrincipalId: PrincipalRefSchema.fields.principalId,
  testOrders: Schema.Boolean,
});
export type OrderPlacedByStaff = typeof OrderPlacedByStaffSchema.Type;

export const OrderSchema = Schema.Struct({
  billingAddress: Schema.optionalKey(OrderAddressSchema),
  billingCompany: Schema.optionalKey(OrderBillingCompanySchema),
  vies: Schema.optionalKey(
    Schema.Struct({
      checkedAt: Schema.DateTimeUtcFromString,
      status: Schema.Literals(['VALID', 'UNAVAILABLE']),
    }),
  ),
  /** Verified commerce-portal subject, supplied only by the trusted storefront server. */
  channel: Schema.optionalKey(OrderChannelSchema),
  customerAccountId: Schema.optionalKey(TextSchema(300)),
  storefrontAppId: Schema.optionalKey(StorefrontAppIdSchema),
  /** The staff member who placed this storefront order acting as the customer; absent on the customer's own order. */
  placedByStaff: Schema.optionalKey(OrderPlacedByStaffSchema),
  /** Caller-supplied storefront submission id; one id maps to exactly one order. */
  clientRequestId: Schema.optionalKey(ClientRequestIdSchema),
  contact: Schema.optionalKey(OrderContactSchema),
  createdAt: Schema.DateTimeUtcFromString,
  /** DEMO marker: a presentation order, never paid, reserved or shipped. */
  demo: Schema.optionalKey(Schema.Boolean),
  /** Soft removal preserves the receipt, audit history and clientRequestId replay identity. */
  deliveryAddress: Schema.optionalKey(OrderAddressSchema),
  deliveryRecipient: Schema.optionalKey(OrderDeliveryRecipientSchema),
  demoCleanup: Schema.optionalKey(
    Schema.Struct({
      actor: PrincipalRefSchema,
      at: Schema.DateTimeUtcFromString,
      reason: TextSchema(500),
    }),
  ),
  /** Reported by the ERP integrator through `POST /api/symmy/v1/orders/{id}/erp-import`; absent while it waits. */
  erpImport: Schema.optionalKey(OrderErpImportSchema),
  /** Reported by the ERP integrator through `POST /api/symmy/v1/orders/{id}/erp-state` once the order is imported. */
  erpState: Schema.optionalKey(OrderErpStateSchema),
  history: OrderHistoryEntrySchema.pipe(Schema.Array, Schema.optionalKey),
  id: OrderIdSchema,
  lines: Schema.Array(OrderLineSchema).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  /** Storefront market of the order: every amount of the order is in its currency. Absent = CZK. */
  market: Schema.optionalKey(OrderMarketSchema),
  note: Schema.optionalKey(Schema.String),
  number: TextSchema(40),
  opportunityId: Schema.optionalKey(OpportunityIdSchema),
  partyId: PartyIdSchema,
  /** Storefront payment selection captured when the order was placed. */
  payment: Schema.optionalKey(OrderPaymentSchema),
  /**
   * Which rule produced the order's amounts. `false`: net first (`@app/shared-contracts/order-line-amounts`), line
   * `unitPriceMinor` is net, VAT once per rate; every order placed, created or re-priced since 2026-12-17. `true`: a
   * storefront order stored gross first before then: `unitPriceMinor` is gross and the totals were summed from gross
   * lines. Absent: a staff order stored before then: net unit prices, VAT rounded per line. Stored totals are facts and
   * are shown as stored; only `false` orders carry amounts this rule reproduces.
   */
  pricesIncludeVat: Schema.optionalKey(Schema.Boolean),
  /** AKROS complete delivery instruction, independent of any later change of carrier. */
  shipping: Schema.optionalKey(OrderShippingSchema),
  shipTogether: Schema.optionalKey(Schema.Boolean),
  status: OrderStatusSchema,
  totalMinor: MinorAmountSchema,
  totalVatMinor: MinorAmountSchema,
  updatedAt: Schema.DateTimeUtcFromString,
  /** Proven pre-contractual withdrawal instruction; absent means the shop does not prove it for § 1829(4). */
  withdrawalInstructionProvided: Schema.optionalKey(Schema.Boolean),
});
export type Order = typeof OrderSchema.Type;

/** Currency of every amount of an order; orders without a market are CZK. */
export const orderCurrency = (order: Pick<Order, 'market'>): MarketCurrency => currencyOf(order.market);
