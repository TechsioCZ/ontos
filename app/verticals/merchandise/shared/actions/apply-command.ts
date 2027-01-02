import { OrderEmailsSchema } from '@app/shared-contracts/order-email-policy';
import {
  AkrosOnlinePaymentSchema,
  AkrosParcelSettingsSchema,
  AkrosPickupBranchSchema,
} from '@app/merchandise-storefront-contracts/akros-shipping';
import { RecordFeedRunCommandSchema } from '@app/merchandise-storefront-contracts/feed-settings';
import { ConfigureFeedSettingsCommandSchema, RequestFeedRunCommandSchema } from '../domain/feed-administration.ts';
import { ImportImageUrlSchema } from '../domain/import-image-url.ts';
import { NativeNewVariantsSchema, UpdateNativeProductCommandSchema } from '../domain/native-product.ts';
import {
  hasQuantityPrecision,
  MAX_QUANTITY,
  QUANTITY_DECIMAL_PLACES,
} from '@app/merchandise-storefront-contracts/order-quantity';
import {
  isUsableSearchRule,
  searchRulesProblem,
  SearchRulesSchema,
} from '@app/merchandise-storefront-contracts/search-rules';
import { CzVatClassificationCodeSchema } from '@app/shared-contracts/cz-vat-classifications';
import { MediaDocumentUploadSchema } from '@app/core-runtime/media/document-contract';
import { MediaImageUploadSchema } from '@app/core-runtime/media/image-contract';
import { BigDecimal, Option, Schema } from 'effect';
import {
  AiBatchIdSchema,
  AiChangeIdSchema,
  AiRunIdSchema as OwnerAiRunIdSchema,
} from '@app/shared-contracts/ai-approvals';
import { CounterpartyRefSchema } from '@app/party-registry-contracts/resources/counterparty';
import {
  SaveCustomerCartsSchema,
  AbandonStorefrontSubmissionCommandSchema,
  QuantitySchema,
  ApplyPlaceStorefrontOrderCommandSchema,
  RecordStorefrontPaymentCommandSchema,
  StartStorefrontPaymentCommandSchema,
  ChangeStorefrontPaymentCommandSchema,
  StorefrontOrderResultSchema,
  StorefrontWithdrawalResultSchema,
  SubmitStorefrontWithdrawalCommandSchema,
} from '@app/merchandise-storefront-contracts/storefront-order';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { MerchandiseScopeMismatch } from '../errors/merchandise-scope-mismatch.ts';
import { MerchandiseNotFound } from '../errors/merchandise-not-found.ts';
import { MerchandiseLifecycleConflict } from '../errors/merchandise-lifecycle-conflict.ts';
import { MerchandiseOrderErpConflict } from '../errors/merchandise-order-erp-conflict.ts';
import { MerchandiseRevisionConflict } from '../errors/merchandise-revision-conflict.ts';
import { MerchandisePersistenceUnavailable } from '../errors/merchandise-persistence-unavailable.ts';
import { MerchandiseReferenceUnavailable } from '../errors/merchandise-reference-unavailable.ts';
import { MerchandiseReferenceIneligible } from '../errors/merchandise-reference-ineligible.ts';
import { MerchandisePermissionDenied } from '../errors/merchandise-permission-denied.ts';
import { MerchandiseNotImplemented } from '../errors/merchandise-not-implemented.ts';
import {
  DimensionMmSchema,
  CatalogCategoryIdSchema,
  CatalogProductIdReferenceSchema,
  CatalogVariantIdReferenceSchema,
  ProductIdReferenceSchema,
  EntityIdSchema,
  ErpAbraStatusSchema,
  ErpDocumentNumberSchema,
  ErpImportRejectedLinesSchema,
  ErpImportRejectionReasonSchema,
  ErpRecordIdSchema,
  ImageRefSchema,
  MinorAmountSchema,
  OpportunityIdSchema,
  OrderAddressSchema,
  OrderContactSchema,
  OrderErpReportedStatusSchema,
  OrderErpDocumentFileSchema,
  OrderErpDocumentReportSchema,
  OrderErpDocumentReportsSchema,
  OrderErpShipmentsSchema,
  OrderIdSchema,
  OrderPaymentStatusSchema,
  OrderStatusSchema,
  PartyIdSchema,
  PositiveGramsSchema,
  ProductIdSchema,
  ProductMetadataSchema,
  FeedNameSchema,
  FeedAccessSchema,
  StorefrontAppIdSchema,
  WarehouseDisplaySchema,
  ProductUnitSchema,
  ShippingMethodSchema,
  StockObservationsSchema,
  VariantIdSchema,
  WholeBarCountSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  LocalizedNameSchema,
  LocalizedNamesSchema,
  LocalizedVariantNameSchema,
} from '@app/merchandise-storefront-contracts/localized-names';
import {
  ExchangeRateSchema,
  MarketCodeSchema,
  MarketCurrencySchema,
  MarketIdSchema,
  MarketOfferModeSchema,
  RoundingMinorSchema,
} from '@app/merchandise-storefront-contracts/market-offers';

export const ProductPatchSchema = Schema.Struct({
  ...ProductMetadataSchema.fields,
  active: Schema.optionalKey(Schema.Boolean),
  category: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  lowStockThreshold: Schema.optionalKey(MinorAmountSchema),
  name: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  sku: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  taxClassificationCode: Schema.optionalKey(CzVatClassificationCodeSchema),
  unit: Schema.optionalKey(ProductUnitSchema),
});
export type ProductPatch = typeof ProductPatchSchema.Type;

/**
 * One change of a product's gallery: an uploaded picture (stored in Core Media), the whole gallery in a new order, a
 * removal, or the undo of a removal. Each of these applies to the current gallery, not to a revision.
 *
 * The admin's gallery draft uses the other two: `Stage` stores a picture for the product without putting it into the
 * public gallery, and `Set` saves the whole gallery the draft shows (staged pictures in, removed ones out, order and
 * main picture) against the catalog revision the draft was read at, so a save over someone else's change is refused.
 */
export const ProductImageChangeSchema = Schema.Union([
  Schema.TaggedStruct('Upload', { image: MediaImageUploadSchema }),
  Schema.TaggedStruct('Stage', { image: MediaImageUploadSchema }),
  Schema.TaggedStruct('Set', { images: Schema.Array(ImageRefSchema).check(Schema.isMaxLength(20)) }),
  Schema.TaggedStruct('Reorder', { images: Schema.Array(ImageRefSchema).check(Schema.isMaxLength(20)) }),
  Schema.TaggedStruct('Remove', { image: ImageRefSchema }),
  Schema.TaggedStruct('Restore', {
    image: ImageRefSchema,
    position: Schema.Int.check(Schema.isBetween({ maximum: 19, minimum: 0 })),
  }),
]);
export type ProductImageChange = typeof ProductImageChangeSchema.Type;

export const BulkProductPatchSchema = Schema.Struct({
  active: Schema.optionalKey(Schema.Boolean),
  /** Native category assignment is distinct from the legacy display-only `category` patch. */
  additionalCategoryIds: ProductMetadataSchema.fields.additionalCategoryIds,
  category: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  categoryId: ProductMetadataSchema.fields.categoryId,
  /** Whole-percent change applied to currentPriceMinor; each changed product appends a priceHistory entry. */
  priceChangePercent: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: -90 }))),
});
export type BulkProductPatch = typeof BulkProductPatchSchema.Type;

/** Editable storefront category content, its public URL slug and its place in the tree (parent; null = root). */
export const CategoryPatchSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(5000))),
  heading: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(300))),
  imageAlt: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(300))),
  imageSrc: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(500))),
  /** Replaces the whole set of other-language names; a name without a slug gets one derived from it. */
  localized: Schema.optionalKey(LocalizedNamesSchema),
  longDescription: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(50_000))),
  name: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  parentId: CatalogCategoryIdSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  position: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  published: Schema.optionalKey(Schema.Boolean),
  seoDescription: ProductMetadataSchema.fields.seoDescription,
  seoTitle: ProductMetadataSchema.fields.seoTitle,
  slug: Schema.optionalKey(
    Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200), Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
  ),
});
export type CategoryPatch = typeof CategoryPatchSchema.Type;

export const OrderLineRequestSchema = Schema.Struct({
  productId: ProductIdSchema,
  quantity: Schema.Finite.check(Schema.isGreaterThan(0)),
  variantId: Schema.optionalKey(VariantIdSchema),
});

/**
 * One edited order line (admin). An existing line is matched by product+variant and keeps its snapshot unless
 * `unitPriceMinor` overrides it; a new line snapshots the current product/variant. The unit price is in the
 * order's price mode (gross for storefront orders, net for staff orders).
 */
export const EditOrderLineSchema = Schema.Struct({
  /**
   * Marks a line this edit adds (also one removed and added again in the same edit): the unit price the editor offered
   * it at. The server prices the line as a new one and refuses the edit when that price is no longer the offered one;
   * `unitPriceMinor`, when sent, is the price staff typed instead.
   */
  offeredUnitPriceMinor: Schema.optionalKey(MinorAmountSchema),
  productId: ProductIdSchema,
  quantity: QuantitySchema,
  unitPriceMinor: Schema.optionalKey(MinorAmountSchema),
  variantId: Schema.optionalKey(VariantIdSchema),
});

const EditOrderShippingSchema = Schema.Struct({
  method: ShippingMethodSchema,
  /** AKROS personal pickup only: required there, unless the order already has a branch to keep. */
  pickupBranch: Schema.optionalKey(AkrosPickupBranchSchema),
  priceMinor: MinorAmountSchema,
});

/** Owner schema for order edits, shared by ingress and optimistic version checks. */
export const EditOrderCommandSchema = Schema.TaggedStruct('EditOrder', {
  contact: Schema.optionalKey(OrderContactSchema),
  deliveryAddress: Schema.optionalKey(OrderAddressSchema),
  id: OrderIdSchema,
  lines: Schema.optionalKey(Schema.Array(EditOrderLineSchema).check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  note: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(1000))),
  reason: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(500))),
  shipping: Schema.optionalKey(EditOrderShippingSchema),
});

/**
 * Commands. Server-assigned identities: CreateProduct and RecordStockMovement take the invocation id.
 * CreateOrder carries a caller-supplied id so seeds and retries can reference it deterministically.
 * The server snapshots name, SKU, unit price and VAT onto each order line at creation (req. 7d).
 * ORDER stock movements are written only by CreateOrder, so RecordStockMovement accepts manual reasons only.
 */
/** AI level C: the only order operations an agent may PROPOSE. A person approves each one in the app. */
export const MerchandiseAiOperationSchema = Schema.Union([
  Schema.TaggedStruct('ChangeOrderStatus', {
    id: OrderIdSchema,
    reason: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(500))),
    status: OrderStatusSchema,
  }),
  EditOrderCommandSchema,
]);
export type MerchandiseAiOperation = typeof MerchandiseAiOperationSchema.Type;

const AiReasonSchema = Schema.Trim.check(Schema.isMinLength(3), Schema.isMaxLength(2000));
const AiRunIdSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
  Schema.decodeTo(OwnerAiRunIdSchema),
);

/** AI approval commands (shared engine `@app/shared-contracts/ai-approvals`). Decide and revert are human-only. */
const ApplyAiProposeChangesCommandSchema = Schema.TaggedStruct('AiProposeChanges', {
  agentLabel: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  changes: Schema.Array(Schema.Struct({ operation: MerchandiseAiOperationSchema, reason: AiReasonSchema })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(20),
  ),
  instruction: AiReasonSchema,
  runId: Schema.optionalKey(AiRunIdSchema),
});

const ApplyAiDecideChangesCommandSchema = Schema.TaggedStruct('AiDecideChanges', {
  changeIds: Schema.Array(Schema.NonEmptyString.pipe(Schema.decodeTo(AiChangeIdSchema))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(50),
  ),
  decision: Schema.Literals(['approve', 'reject']),
  note: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(2000))),
});

const ApplyAiRevertBatchCommandSchema = Schema.TaggedStruct('AiRevertBatch', {
  batchId: Schema.NonEmptyString.pipe(Schema.decodeTo(AiBatchIdSchema)),
  note: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(2000))),
});

export const merchandiseAiCommandSchemas = [
  ApplyAiProposeChangesCommandSchema,
  ApplyAiDecideChangesCommandSchema,
  ApplyAiRevertBatchCommandSchema,
] as const;

/**
 * Market offer and price list commands (owner-local stand-in for Assortment/Pricing per commerce market). They ignore
 * the payload's catalog `expectedRevision`: ConfigureMarket guards the market's own revision, SetProductMarketOffer
 * guards the product's offer it replaces (`expectedOffered`), offer changes are idempotent set operations. A real
 * change advances the catalog revision by one, so cached catalog answers follow it; a repeated command does not.
 */
const ApplyConfigureMarketCommandSchema = Schema.TaggedStruct('ConfigureMarket', {
  currency: MarketCurrencySchema,
  exchangeRate: ExchangeRateSchema,
  expectedRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  marketCode: MarketCodeSchema,
  marketId: MarketIdSchema,
  offerMode: MarketOfferModeSchema,
  roundingMinor: RoundingMinorSchema,
});

const ApplySetProductMarketOfferCommandSchema = Schema.TaggedStruct('SetProductMarketOffer', {
  /**
   * The offer the caller read before this change (the market's offer mode with the product's exception). When given
   * and the market now offers something else, the save is refused as a revision conflict; omitted = not checked.
   */
  expectedOffered: Schema.optionalKey(Schema.Boolean),
  marketId: MarketIdSchema,
  offered: Schema.Boolean,
  productId: ProductIdSchema,
});

const ApplySetMarketProductOffersCommandSchema = Schema.TaggedStruct('SetMarketProductOffers', {
  marketId: MarketIdSchema,
  offered: Schema.Boolean,
  productIds: Schema.Array(ProductIdSchema).check(Schema.isMinLength(1), Schema.isMaxLength(250)),
});

const ApplyRemoveMarketCommandSchema = Schema.TaggedStruct('RemoveMarket', { marketId: MarketIdSchema });

export const merchandiseMarketCommandSchemas = [
  /** Creates or replaces the market's offer mode and price list. `expectedRevision`: 0 = must not exist yet. */
  ApplyConfigureMarketCommandSchema,
  /** Offers or withdraws one product in a market; stored only when it differs from the market's offer mode. */
  ApplySetProductMarketOfferCommandSchema,
  ApplySetMarketProductOffersCommandSchema,
  /** Deletes the market's settings and every product exception of it. */
  ApplyRemoveMarketCommandSchema,
] as const;

export const VersionedEditOrderCommandSchema = Schema.Struct({
  ...EditOrderCommandSchema.fields,
  expectedUpdatedAt: Schema.DateTimeUtcFromString,
});
export type VersionedEditOrderCommand = typeof VersionedEditOrderCommandSchema.Type;

const ApplyCreateProductCommandSchema = Schema.TaggedStruct('CreateProduct', {
  ...ProductMetadataSchema.fields,
  active: Schema.Boolean,
  category: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  lowStockThreshold: MinorAmountSchema,
  name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  priceMinor: MinorAmountSchema,
  sku: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  taxClassificationCode: CzVatClassificationCodeSchema,
  unit: ProductUnitSchema,
});

const ApplyUpdateCategoryCommandSchema = Schema.TaggedStruct('UpdateCategory', {
  id: CatalogCategoryIdSchema.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  patch: CategoryPatchSchema,
});

export const ApplyCreateCategoryCommandSchema = Schema.TaggedStruct('CreateCategory', {
  heading: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(300))),
  id: CatalogCategoryIdSchema.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  localized: Schema.optionalKey(LocalizedNamesSchema),
  name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  parentId: Schema.OptionFromNullOr(CatalogCategoryIdSchema.check(Schema.isMinLength(1), Schema.isMaxLength(300))),
  position: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  published: Schema.optionalKey(Schema.Boolean),
  /** Sent for a category that exists, the SEO texts are all that changes; without them it is refused. */
  seoDescription: ProductMetadataSchema.fields.seoDescription,
  seoTitle: ProductMetadataSchema.fields.seoTitle,
  slug: Schema.Trim.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(200),
    Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  ),
});

/** One row of a native catalog import: a new product, a versioned edit of one, or a new category. */
export const ImportNativeRowSchema = Schema.Union([
  Schema.TaggedStruct('CreateProduct', {
    ...ApplyCreateProductCommandSchema.fields,
    images: Schema.optionalKey(Schema.Array(ImportImageUrlSchema).check(Schema.isMaxLength(20))),
    imageSrc: Schema.optionalKey(ImportImageUrlSchema),
    variants: Schema.optionalKey(NativeNewVariantsSchema),
  }),
  UpdateNativeProductCommandSchema,
  ApplyCreateCategoryCommandSchema,
]);
export type ImportNativeRow = typeof ImportNativeRowSchema.Type;

/**
 * Applies native catalog rows in order in one transaction, each as if it were a command of its own at the revision the
 * row before it left. It stops at the first row that cannot be applied: the rows before it are saved and answered (one
 * result per saved row), and that row refuses the command only when it is the first one.
 */
export const ApplyImportNativeRowsCommandSchema = Schema.TaggedStruct('ImportNativeRows', {
  rows: Schema.NonEmptyArray(ImportNativeRowSchema),
});

const ApplyUpdateProductCommandSchema = Schema.TaggedStruct('UpdateProduct', {
  /**
   * The product's `updatedAt` the editor saw. When present the edit conflicts only if this product changed
   * meanwhile, not when another write (another product, a stock movement, an order) moved the catalogue revision.
   */
  expectedUpdatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  id: ProductIdSchema,
  patch: ProductPatchSchema,
});

const ApplyChangeProductImagesCommandSchema = Schema.TaggedStruct('ChangeProductImages', {
  change: ProductImageChangeSchema,
  /**
   * The product's `updatedAt` the editor saw. When present the gallery change conflicts only if this product changed
   * meanwhile, not when another write (another product, a stock movement, an order) moved the catalogue revision.
   */
  expectedUpdatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  id: ProductIdSchema,
});

const ApplyChangePriceCommandSchema = Schema.TaggedStruct('ChangePrice', {
  /**
   * The product's `updatedAt` the editor saw. When present the price change conflicts only if this product changed
   * meanwhile, not when another write (another product, a stock movement, an order) moved the catalogue revision.
   */
  expectedUpdatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  id: ProductIdSchema,
  priceMinor: MinorAmountSchema,
  /** When set, reprices only this variant (net price) and appends to the variant price history. */
  variantId: Schema.optionalKey(VariantIdSchema),
});

const ApplyBulkUpdateProductsCommandSchema = Schema.TaggedStruct('BulkUpdateProducts', {
  ids: Schema.Array(ProductIdSchema).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  patch: BulkProductPatchSchema,
});

const ApplyRecordStockMovementCommandSchema = Schema.TaggedStruct('RecordStockMovement', {
  delta: Schema.Finite.check(
    Schema.isBetween({ maximum: MAX_QUANTITY, minimum: -MAX_QUANTITY }),
    Schema.makeFilter(hasQuantityPrecision),
  ),
  note: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(2000))),
  productId: ProductIdSchema,
  reason: Schema.Literals(['RECEIPT', 'ISSUE', 'ADJUSTMENT']),
  variantId: Schema.optionalKey(VariantIdSchema),
  wholeBarCount: Schema.optionalKey(WholeBarCountSchema),
});

const ApplyCreateOrderCommandSchema = Schema.TaggedStruct('CreateOrder', {
  id: OrderIdSchema,
  lines: Schema.Array(OrderLineRequestSchema).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  opportunityId: Schema.optionalKey(OpportunityIdSchema),
  partyId: PartyIdSchema,
});

/**
 * Takes a product off the admin lists and the e-shop (inactive, hidden), keeping its stock ledger, orders and audit.
 * RestoreProduct brings it back to the lists, still inactive and hidden until someone publishes it again.
 */
const ApplyArchiveProductCommandSchema = Schema.TaggedStruct('ArchiveProduct', {
  /**
   * The product's `updatedAt` the operator saw. When present archiving conflicts only if this product changed
   * meanwhile, not when another write (another product, a stock movement, an order) moved the catalogue revision.
   */
  expectedUpdatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  id: ProductIdSchema,
  reason: Schema.Trim.check(Schema.isMinLength(5), Schema.isMaxLength(500)),
});

const ApplyRestoreProductCommandSchema = Schema.TaggedStruct('RestoreProduct', {
  /** The product's `updatedAt` the operator saw; as for ArchiveProduct. */
  expectedUpdatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  id: ProductIdSchema,
});

/**
 * Staff only, from the product editor. UNLINK ("Odpojit od Symmy") undoes the SKU link of a shop product to a Symmy
 * product: it removes the mark, the ERP code and the Catalog product and variant ids, changes nothing else (price,
 * stock, texts, pictures, publication stay), and records the refusal (`symmyLinkRefusedAt`) so the Symmy copy does not
 * link the product again until the ERP changes its source product. ALLOW drops the refusal: the next copy links again.
 */
const ApplySetSymmyLinkCommandSchema = Schema.TaggedStruct('SetSymmyLink', {
  action: Schema.Literals(['UNLINK', 'ALLOW']),
  /** The product's `updatedAt` the operator saw; as for ArchiveProduct. */
  expectedUpdatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  id: ProductIdSchema,
});

/** A product edit naming the product version (`expectedUpdatedAt`) it was made against. */
export const VersionedProductEditCommandSchema = Schema.Union([
  UpdateNativeProductCommandSchema,
  Schema.Struct({ ...ApplyUpdateProductCommandSchema.fields, expectedUpdatedAt: Schema.DateTimeUtcFromString }),
  Schema.Struct({ ...ApplyChangePriceCommandSchema.fields, expectedUpdatedAt: Schema.DateTimeUtcFromString }),
  Schema.Struct({ ...ApplyChangeProductImagesCommandSchema.fields, expectedUpdatedAt: Schema.DateTimeUtcFromString }),
  Schema.Struct({ ...ApplyArchiveProductCommandSchema.fields, expectedUpdatedAt: Schema.DateTimeUtcFromString }),
  Schema.Struct({ ...ApplyRestoreProductCommandSchema.fields, expectedUpdatedAt: Schema.DateTimeUtcFromString }),
  Schema.Struct({ ...ApplySetSymmyLinkCommandSchema.fields, expectedUpdatedAt: Schema.DateTimeUtcFromString }),
]);

/** Deletes a storefront category that has no subcategory and no live (not archived) product. */
const ApplyDeleteCategoryCommandSchema = Schema.TaggedStruct('DeleteCategory', {
  id: CatalogCategoryIdSchema.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
});

/** Reads the company's VAT rates from Tax now and reprices stored gross prices when they changed. */
const ApplySyncTaxRatesCommandSchema = Schema.TaggedStruct('SyncTaxRates', {});

const ApplyResetDemoDataCommandSchema = Schema.TaggedStruct('ResetDemoData', {
  confirmation: Schema.Literal('OBNOVIT'),
  reason: Schema.Trim.check(Schema.isMinLength(5), Schema.isMaxLength(500)),
});

const ApplyRemoveDemoOrderCommandSchema = Schema.TaggedStruct('RemoveDemoOrder', {
  id: OrderIdSchema,
  /** Explicit legacy repair only; ordinary cleanup replay never credits previously compensated records. */
  reason: Schema.Trim.check(Schema.isMinLength(5), Schema.isMaxLength(500)),
  repairStock: Schema.optionalKey(Schema.Boolean),
});

const ApplyChangeOrderStatusCommandSchema = Schema.TaggedStruct('ChangeOrderStatus', {
  id: OrderIdSchema,
  reason: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(500))),
  status: OrderStatusSchema,
});

/**
 * What the ERP holds for an order it imported, read by the integrator at `observedAt`. Applied to the order:
 * - `status` moves the order forward only (jumps allowed, e.g. NEW → SHIPPED); CANCELLED returns its stock and is refused
 *   once shipped. A status behind the order's is refused.
 * - `payment` (bank transfer and cash on delivery only, in the order's currency) is the amount the ERP holds as paid:
 *   it makes the payment PAID once it reaches the order total, never lowers a recorded amount, never pays a cancelled
 *   order.
 * - `shipments` and `documents` replace the stored ones when present and are kept when absent.
 * A report older than the stored one is stale and changes nothing; the same report again changes nothing.
 */
export const OrderErpStateReportSchema = Schema.TaggedStruct('StateReported', {
  abraStatus: Schema.optionalKey(ErpAbraStatusSchema),
  documents: Schema.optionalKey(OrderErpDocumentReportsSchema),
  /** The ERP order document: its id, and its number, which must be the one reported as imported. */
  erpDocument: Schema.Struct({ id: ErpRecordIdSchema, number: ErpDocumentNumberSchema }),
  observedAt: Schema.DateTimeUtcFromString,
  payment: Schema.optionalKey(
    Schema.Struct({
      currencyCode: MarketCurrencySchema,
      /** The ERP document the money was matched to; absent: the order's own ERP document. */
      documentNumber: Schema.optionalKey(ErpDocumentNumberSchema),
      paidAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
      paidMinor: MinorAmountSchema,
    }),
  ),
  shipments: Schema.optionalKey(OrderErpShipmentsSchema),
  status: Schema.optionalKey(OrderErpReportedStatusSchema),
});
export type OrderErpStateReport = typeof OrderErpStateReportSchema.Type;

/**
 * The ERP's PDF of one document of an order whose ERP state was reported (invoice, advance invoice, credit note,
 * delivery note). Core Media stores it (PDF only, by content) and links it to the order; the order's document of the
 * same kind and number takes the file and the metadata sent here, and is added when the order does not list it yet.
 * The same file again changes nothing; another file of the same document replaces it (a corrected document).
 */
export const OrderErpDocumentFiledSchema = Schema.TaggedStruct('DocumentFiled', {
  document: OrderErpDocumentReportSchema,
  file: MediaDocumentUploadSchema,
});
export type OrderErpDocumentFiled = typeof OrderErpDocumentFiledSchema.Type;

/**
 * The ERP integrator's report on one exported order: imported as an ERP document, refused with the ERP's reason, or,
 * once imported, the state the ERP holds for it (`StateReported`) and the PDFs of its documents (`DocumentFiled`).
 * Import reports change only the order's ERP import state; a state report also applies the ERP's status and payment to
 * the order.
 */
export const ApplyRecordOrderErpImportCommandSchema = Schema.TaggedStruct('RecordOrderErpImport', {
  orderId: OrderIdSchema,
  result: Schema.Union([
    Schema.TaggedStruct('Imported', { documentNumber: ErpDocumentNumberSchema }),
    Schema.TaggedStruct('Rejected', {
      lines: Schema.optionalKey(ErpImportRejectedLinesSchema),
      reason: ErpImportRejectionReasonSchema,
    }),
    OrderErpStateReportSchema,
    OrderErpDocumentFiledSchema,
  ]),
});

/** What a `DocumentFiled` did (`applied`, or `unchanged` for the file already stored) and the stored file. */
export const OrderErpDocumentOutcomeSchema = Schema.Struct({
  file: OrderErpDocumentFileSchema,
  outcome: Schema.Literals(['applied', 'unchanged']),
});
export type OrderErpDocumentOutcome = typeof OrderErpDocumentOutcomeSchema.Type;

/** What a `StateReported` did: applied, nothing new (`unchanged`), or older than the stored report (`stale`). */
export const OrderErpStateOutcomeSchema = Schema.Struct({
  outcome: Schema.Literals(['applied', 'unchanged', 'stale']),
  paymentStatus: Schema.optionalKey(OrderPaymentStatusSchema),
  status: OrderStatusSchema,
});
export type OrderErpStateOutcome = typeof OrderErpStateOutcomeSchema.Type;

const ApplyLinkOrderCustomerCommandSchema = Schema.TaggedStruct('LinkOrderCustomer', {
  counterpartyRef: CounterpartyRefSchema,
  expectedPartyId: PartyIdSchema,
  id: OrderIdSchema,
  partyRef: PartyRefSchema,
});

const ApplyEditOrderCommandSchema = Schema.TaggedStruct('EditOrder', {
  contact: Schema.optionalKey(OrderContactSchema),
  deliveryAddress: Schema.optionalKey(OrderAddressSchema),
  /**
   * The order's `updatedAt` the editor saw. When present the edit conflicts only if this order changed meanwhile,
   * not when any other part of the catalog (e.g. a storefront order) bumped the aggregate revision.
   */
  expectedUpdatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  id: OrderIdSchema,
  lines: Schema.optionalKey(Schema.Array(EditOrderLineSchema).check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  note: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(1000))),
  reason: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(500))),
  shipping: Schema.optionalKey(EditOrderShippingSchema),
});

const ConfigureFeedCommandSchema = Schema.TaggedStruct('ConfigureFeed', {
  access: FeedAccessSchema,
  feed: FeedNameSchema,
  marketId: Schema.optionalKey(MarketIdSchema),
  storefrontAppId: StorefrontAppIdSchema,
});

const ApplyConfigureStorefrontCatalogCommandSchema = Schema.TaggedStruct('ConfigureStorefrontCatalog', {
  mainSourceProductsOnly: Schema.Boolean,
  onlinePaymentByShipping: Schema.optionalKey(AkrosOnlinePaymentSchema),
  orderEmails: Schema.optionalKey(OrderEmailsSchema),
  parcelTariffs: Schema.optionalKey(AkrosParcelSettingsSchema),
  /** The whole list; it replaces the stored one. */
  searchRules: Schema.optionalKey(
    SearchRulesSchema.check(
      Schema.makeFilter((rules) => rules.every(isUsableSearchRule) && searchRulesProblem(rules) === undefined),
    ),
  ),
  storefrontAppId: StorefrontAppIdSchema,
  warehouseDisplay: Schema.optionalKey(WarehouseDisplaySchema),
});

const SourceIdTextSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120));
/** A source write's names per language: a name sets the language, `null` clears it, a language left out stays. */
const sourceNamesSchema = <Entry extends Schema.Top>(entry: Entry) =>
  Schema.Struct({
    // An external codec on purpose: `null` (clear) and a left-out key (keep) mean different things.
    en: Schema.optionalKey(Schema.Union([entry, Schema.Null])),
    sk: Schema.optionalKey(Schema.Union([entry, Schema.Null])),
  });
export const SourceLocalizedNamesSchema = sourceNamesSchema(Schema.Struct({ name: LocalizedNameSchema.fields.name }));
export type SourceLocalizedNames = typeof SourceLocalizedNamesSchema.Type;
export const SourceLocalizedVariantNamesSchema = sourceNamesSchema(LocalizedVariantNameSchema);
export type SourceLocalizedVariantNames = typeof SourceLocalizedVariantNamesSchema.Type;

/** An SEO text with when the ERP stated it. The shop takes a statement once, so a later copy never undoes a staff edit. */
const sourceSeoTextSchema = (maximum: number) =>
  Schema.Struct({
    statedAt: Schema.DateTimeUtcFromString,
    text: Schema.Trim.check(Schema.isMaxLength(maximum)).pipe(Schema.OptionFromNullOr),
  });

/** A positive quantity of at most six decimal places, no larger than one order line takes. */
const SourceOrderQuantitySchema = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(MAX_QUANTITY),
  Schema.makeFilter(
    (quantity) =>
      Option.exists(
        BigDecimal.fromNumber(quantity),
        (amount) => BigDecimal.normalize(amount).scale <= QUANTITY_DECIMAL_PLACES,
      ) || 'A source quantity must have at most six decimal places',
  ),
);

/** Which price of Pricing a source price is. */
const SourcePriceIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('MerchandiseSourcePriceId'),
  Schema.decodeTo(Schema.String),
);
/** Market, channel, currency, unit and quantity of a Pricing price, in one text. */
const SourcePriceKeySchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)).pipe(
  Schema.brand('MerchandiseSourcePriceKey'),
  Schema.decodeTo(Schema.String),
);

/**
 * Mirrors one product of the ERP connector Symmy (main Catalog/Pricing/Inventory) as an ordinary product row with
 * server-owned provenance. The first Catalog product determines shop identity, a replay changes nothing, and a
 * code or SKU held by a product not imported through Symmy is refused (result `sourceUpsert.outcome` REFUSED).
 * Reachable only through the source-catalog import Action.
 */
export const ApplyUpsertSourceProductCommandSchema = Schema.TaggedStruct('UpsertSourceProduct', {
  catalogProductId: SourceIdTextSchema.pipe(Schema.decodeTo(CatalogProductIdReferenceSchema)),
  categoryName: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  /** The ERP's shop description: a text replaces the row's, `''` clears it, a left-out description keeps the row's. */
  description: Schema.optionalKey(Schema.Trim.check(Schema.isMaxLength(20_000))),
  erpCode: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  imageUrl: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
  lifecycle: Schema.Literals(['ACTIVE', 'DRAFT', 'RETIRED']),
  /**
   * The product's names in the other shop languages, as main Catalog holds them. The ERP owns the name of every language
   * it sends: a name sets it, `null` clears it, and a language left out is not provided, so its stored name (the ERP's
   * earlier one, or one staff entered) stays. Slugs are derived here, never sent.
   */
  localized: Schema.optionalKey(SourceLocalizedNamesSchema),
  name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  /** Catalog's explicit same-item decision, not a field accepted from the ERP or inferred from a matching SKU. */
  sourceContinuation: Schema.optionalKey(
    Schema.Struct({
      previousProductId: SourceIdTextSchema.pipe(Schema.decodeTo(CatalogProductIdReferenceSchema)),
      previousSku: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
      previousVariantId: SourceIdTextSchema.pipe(Schema.decodeTo(CatalogVariantIdReferenceSchema)),
      rootProductId: SourceIdTextSchema.pipe(Schema.decodeTo(CatalogProductIdReferenceSchema)),
    }),
  ),
  sourceRecordId: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
    Schema.brand('SourceRecordId'),
  ),
  /**
   * When the ERP last changed the source product (main Catalog `updatedAt`). A shop product staff unlinked from Symmy
   * is linked again only by a source product changed after the unlink; without it the unlink stays.
   */
  sourceUpdatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  variants: Schema.Array(
    Schema.Struct({
      catalogVariantId: SourceIdTextSchema.pipe(Schema.decodeTo(CatalogVariantIdReferenceSchema)),
      /** The variant's labels per language, like the product's names: a label sets, `null` clears, absent keeps. */
      localized: Schema.optionalKey(SourceLocalizedVariantNamesSchema),
      name: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
      /**
       * The ERP's order multiple (Abra's indivisible quantity) is a step from zero, independent of the minimum.
       * The ERP then owns the variant's order rule (`sourceOrderMultiple`). `null`: the ERP holds none, so no step is
       * forced; a rule the ERP set goes and one staff set stays. Left out, the stored rule stays.
       */
      discountsExcluded: Schema.optionalKey(Schema.Boolean),
      /** The ERP's length of one piece; `null` and a left-out value work as for the pack. */
      lengthMm: DimensionMmSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
      minimumQuantity: SourceOrderQuantitySchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
      orderMultiple: SourceOrderQuantitySchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
      /**
       * The ERP's pieces per pack, sold as whole packs beside loose pieces (in whole steps, of the multiple or of 1); the
       * ERP then owns the pack (`sourcePackaging`). `null`: the ERP holds none; a pack it set goes, one staff set stays.
       * Left out, the stored pack stays.
       */
      packageQuantity: SourceOrderQuantitySchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
      /**
       * The ERP's quantity breaks of the shop's base price table: each a minimum quantity and a net unit price in exact
       * haléře. The ERP then owns the variant's (or plain product's) tiers (`sourcePriceTiers`). An empty list states
       * the ERP has no breaks (what it set goes); a list replaces them; left out, the stored tiers stay.
       */
      /**
       * Pricing proved that the variant has no price under the shop's own price key and never had one; `priceSource` says
       * when and under which key. AKROS hides the variant until a price arrives, in any other shop it changes nothing.
       */
      priceMissing: Schema.optionalKey(Schema.Literal(true)),
      priceNetMinor: MinorAmountSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
      /**
       * Pricing proved that the variant had a price under the shop's own price key and that it was removed or ran out:
       * a row that still stores one goes off sale until a price arrives. A variant without any price under that key is
       * no removal, whatever the row stores.
       */
      priceRemoved: Schema.optionalKey(Schema.Literal(true)),
      /**
       * The Pricing price `priceNetMinor` or `priceRemoved` is of: its id, the key it stands under, the revision that is
       * Current (of an ended one its last, the retirement), and when Pricing said so on the database's clock. What was said before the price the shop
       * took last is left out, and a removal counts only for that very price, except in the AKROS shop, which sells
       * nothing Pricing has no price of. A missing price (`priceMissing`) has no id and no revision.
       */
      priceSource: Schema.optionalKey(
        Schema.Struct({
          observedAt: Schema.DateTimeUtcFromString,
          priceId: Schema.optionalKey(SourcePriceIdSchema),
          priceKey: SourcePriceKeySchema,
          revision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
        }),
      ),
      priceTiers: Schema.Struct({ minimumQuantity: SourceOrderQuantitySchema, priceNetMinor: MinorAmountSchema }).pipe(
        Schema.Array,
        Schema.optionalKey,
      ),
      /** The product's SEO texts as the ERP stated them last; `null` or a blank text returns to the automatic one. */
      seoDescription: Schema.optionalKey(sourceSeoTextSchema(500)),
      seoTitle: Schema.optionalKey(sourceSeoTextSchema(200)),
      sku: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
      stockObservations: Schema.optionalKey(StockObservationsSchema),
      stockOnHand: Schema.Finite.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.makeFilter(
          (quantity) =>
            Option.exists(
              BigDecimal.fromNumber(quantity),
              (amount) => BigDecimal.normalize(amount).scale <= QUANTITY_DECIMAL_PLACES,
            ) || 'Source stock must have at most six decimal places',
        ),
      ).pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
      /** When the ERP last stated the terms and quantity breaks above: older ones than the shop took last are left out. */
      termsStatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
      /**
       * What the ERP states of the variant's sales could not be read, so its absence here says nothing: no product is
       * created without it. A variant the ERP states nothing of carries neither this nor any term.
       */
      termsUnread: Schema.optionalKey(Schema.Literal(true)),
      unit: Schema.optionalKey(Schema.String),
      /** The ERP's weight of one sales unit (one metre for metre goods); `null` and left out as for the pack. */
      weightGrams: PositiveGramsSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
});
/** One group is one transaction and one turn of the company, which every other write of the company waits for. */
export const SOURCE_UPSERT_GROUP_PRODUCTS = 4;
export const SOURCE_UPSERT_GROUP_VARIANTS = 100;
/**
 * Several `UpsertSourceProduct` in one transaction, one after another, each on what the one before it left. A product
 * that cannot be applied changes nothing and is answered as FAILED; the others are saved (result `sourceUpserts`).
 */
export const ApplyUpsertSourceProductsCommandSchema = Schema.TaggedStruct('UpsertSourceProducts', {
  products: Schema.NonEmptyArray(ApplyUpsertSourceProductCommandSchema).check(
    Schema.isMaxLength(SOURCE_UPSERT_GROUP_PRODUCTS),
    Schema.makeFilter(
      (products) =>
        products.reduce((count, { variants }) => count + variants.length, 0) <= SOURCE_UPSERT_GROUP_VARIANTS ||
        `A group holds at most ${String(SOURCE_UPSERT_GROUP_VARIANTS)} variants`,
    ),
    Schema.makeFilter(
      (products) =>
        (new Set(products.map((product) => product.sourceContinuation?.rootProductId ?? product.catalogProductId))
          .size === products.length &&
          new Set(products.map(({ sourceRecordId }) => sourceRecordId)).size === products.length) ||
        'A group writes each shop product once',
    ),
    // The saved answer names every product by it, a failed one too; a reply PostgreSQL cannot keep is lost for a retry.
    Schema.makeFilter(
      (products) =>
        products.every(({ sourceRecordId }) => sourceRecordId.isWellFormed() && !sourceRecordId.includes('\0')) ||
        'A source record id must be text the database stores',
    ),
  ),
});
/**
 * A figure of the command the shop did not take, so its answer is no proof that the shop holds what the command states:
 * - `OLDER`: said before what the shop took or heard last of the variant; what it holds is newer;
 * - `UNDATED`: without its time, although the shop already took or heard something dated of the variant;
 * - `NOT_STORED`: no row of the shop stores the stated price, because the product was not created (it has no price above
 *   zero), its shop product lacks the variant, or it was stated in another unit than the ERP's terms gave the row.
 */
export const SourceNotAppliedSchema = Schema.Struct({
  catalogVariantId: CatalogVariantIdReferenceSchema,
  figure: Schema.Literals(['PRICE', 'TERMS']),
  reason: Schema.Literals(['OLDER', 'UNDATED', 'NOT_STORED']),
});
export type SourceNotApplied = typeof SourceNotAppliedSchema.Type;
export const SourceUpsertResultSchema = Schema.Struct({
  /** Absent when the shop took, or already held, every price and term the command states. */
  notApplied: SourceNotAppliedSchema.pipe(Schema.NonEmptyArray, Schema.optionalKey),
  outcome: Schema.Literals(['CREATED', 'UPDATED', 'UNCHANGED', 'REFUSED']),
  /**
   * How many variants keep a price although Pricing said one of theirs ended: the shop does not know that the price it
   * stores is that one, so it took nothing off sale. None in the AKROS shop, which hides them.
   */
  priceEndsUnknown: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  productId: ProductIdReferenceSchema,
  reason: Schema.optionalKey(
    Schema.Literals([
      'CODE_HELD_BY_NATIVE_PRODUCT',
      'SKU_HELD_BY_NATIVE_PRODUCT',
      'SOURCE_IDENTITY_CONFLICT',
      'SOURCE_FIGURES_INCOMPLETE',
      'UNLINKED_BY_STAFF',
    ]),
  ),
  /**
   * The Catalog variants whose stated `stockOnHand` the shop took now or held already, also when a later shop order kept
   * it from moving the stock. A stated figure of a variant not listed is not known to be held, and without the field none
   * is: an answer saved before it existed proves nothing.
   */
  stockTaken: CatalogVariantIdReferenceSchema.pipe(Schema.NonEmptyArray, Schema.optionalKey),
});
export type SourceUpsertResult = typeof SourceUpsertResultSchema.Type;
/** What a group did to one of its products, named by its source record. */
export const GroupedSourceUpsertResultSchema = Schema.Union([
  Schema.Struct({
    ...SourceUpsertResultSchema.fields,
    sourceRecordId: ApplyUpsertSourceProductCommandSchema.fields.sourceRecordId,
  }),
  Schema.Struct({
    /** Why nothing of this product was saved. */
    message: Schema.String,
    outcome: Schema.Literal('FAILED'),
    sourceRecordId: ApplyUpsertSourceProductCommandSchema.fields.sourceRecordId,
  }),
]);
export type GroupedSourceUpsertResult = typeof GroupedSourceUpsertResultSchema.Type;

export const MerchandiseCommandSchema = Schema.Union([
  UpdateNativeProductCommandSchema,
  ConfigureFeedCommandSchema,
  ConfigureFeedSettingsCommandSchema,
  RequestFeedRunCommandSchema,
  /** Storefront: the last build of one product feed. */
  RecordFeedRunCommandSchema,
  ApplyConfigureStorefrontCatalogCommandSchema,
  ApplyUpsertSourceProductCommandSchema,
  ApplyUpsertSourceProductsCommandSchema,
  ApplyImportNativeRowsCommandSchema,
  ApplyCreateProductCommandSchema,
  /** Edits one storefront category; appends a history entry. A renamed category also renames its products' `category`. */
  ApplyUpdateCategoryCommandSchema,
  /**
   * Adds one storefront category under an existing parent (or at the root). The company may grow its tree at any time,
   * including after it has products. Products join a category through UpdateProduct `categoryId`.
   */
  ApplyCreateCategoryCommandSchema,
  ApplyDeleteCategoryCommandSchema,
  ApplyUpdateProductCommandSchema,
  ApplyChangeProductImagesCommandSchema,
  ApplyChangePriceCommandSchema,
  ApplyBulkUpdateProductsCommandSchema,
  ApplyRecordStockMovementCommandSchema,
  ApplyCreateOrderCommandSchema,
  ApplyArchiveProductCommandSchema,
  ApplyRestoreProductCommandSchema,
  ApplySetSymmyLinkCommandSchema,
  /**
   * AKROS administrators only: replaces this company's catalog, stock and orders with the predictable demo baseline
   * (the same state `demo:seed:akros --reset` writes). Scoped to the caller's tenant and legal entity.
   */
  ApplyResetDemoDataCommandSchema,
  /**
   * Re-reads the company's VAT rates and VAT regime from Tax and reprices the stored gross prices of every
   * classification whose rate changed. Every other write does the same on its way; this one does only that.
   */
  ApplySyncTaxRatesCommandSchema,
  ApplyRemoveDemoOrderCommandSchema,
  ApplyChangeOrderStatusCommandSchema,
  /**
   * Order from the storefront. Idempotent by `clientRequestId`: a repeated id returns the stored order
   * (outcome REPLAYED) and saves nothing. Prices and availability are re-validated on the server; any mismatch
   * returns outcome REJECTED with readable issues and the current prices, and saves nothing. A PLACED order writes one
   * negative ORDER stock movement per line (reference = order number) in the same save; cancelling returns it.
   */
  ApplyPlaceStorefrontOrderCommandSchema,
  RecordStorefrontPaymentCommandSchema,
  /** Storefront: opens a placed order's online payment again for its own shopper; writes nothing. */
  StartStorefrontPaymentCommandSchema,
  ChangeStorefrontPaymentCommandSchema,
  /** Storefront: settles a submission whose answer was lost (its order, or a fence against a late send). */
  AbandonStorefrontSubmissionCommandSchema,
  SubmitStorefrontWithdrawalCommandSchema,
  SaveCustomerCartsSchema,
  ApplyRecordOrderErpImportCommandSchema,
  /** Staff-confirmed customer conversion; the server re-reads the native CUSTOMER before linking. */
  ApplyLinkOrderCustomerCommandSchema,
  /** Admin edit of an open order; each changed aspect appends a before/after history entry. */
  ApplyEditOrderCommandSchema,
  ...merchandiseMarketCommandSchemas,
  ...merchandiseAiCommandSchemas,
]);
export type MerchandiseCommand = typeof MerchandiseCommandSchema.Type;
export const MerchandiseCommandPayloadSchema = Schema.Struct({
  command: MerchandiseCommandSchema,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type MerchandiseCommandPayload = typeof MerchandiseCommandPayloadSchema.Type;
export type MerchandiseCommandPayloadEncoded = typeof MerchandiseCommandPayloadSchema.Encoded;
/** Identifiers of the entities the command created or changed, in command order. */
export const ApplyCommandResultSchema = Schema.Struct({
  entityIds: Schema.Array(EntityIdSchema),
  /** RecordOrderErpImport `DocumentFiled`: what filing the document did and its stored file. */
  erpDocument: Schema.optionalKey(OrderErpDocumentOutcomeSchema),
  /** RecordOrderErpImport `StateReported`: what the report did and the order's status and payment after it. */
  erpState: Schema.optionalKey(OrderErpStateOutcomeSchema),
  /** The gallery reference of an image a ChangeProductImages upload stored. */
  image: Schema.optionalKey(ImageRefSchema),
  /** ConfigureMarket: the market's revision after the change. */
  marketRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  revision: Schema.Int,
  storefrontOrder: Schema.optionalKey(StorefrontOrderResultSchema),
  storefrontWithdrawal: Schema.optionalKey(StorefrontWithdrawalResultSchema),
  /** UpsertSourceProduct: what the import did to the product row. */
  sourceUpsert: Schema.optionalKey(SourceUpsertResultSchema),
  /** UpsertSourceProducts: what the import did to each product, in request order. */
  sourceUpserts: GroupedSourceUpsertResultSchema.pipe(Schema.Array, Schema.optionalKey),
  /** UpdateProduct, ChangePrice, ChangeProductImages: the product's `updatedAt` after it, which its next edit names. */
  updatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
});
export type ApplyCommandResult = typeof ApplyCommandResultSchema.Type;
export const MerchandiseErrorSchema = Schema.Union([
  MerchandiseScopeMismatch,
  MerchandiseNotFound,
  MerchandiseLifecycleConflict,
  MerchandiseOrderErpConflict,
  MerchandiseRevisionConflict,
  MerchandisePersistenceUnavailable,
  MerchandiseReferenceUnavailable,
  MerchandiseReferenceIneligible,
  MerchandisePermissionDenied,
  MerchandiseNotImplemented,
]);
export type MerchandiseError = typeof MerchandiseErrorSchema.Type;
export { MerchandiseScopeMismatch } from '../errors/merchandise-scope-mismatch.ts';
export { MerchandiseNotFound } from '../errors/merchandise-not-found.ts';
export { MerchandiseLifecycleConflict } from '../errors/merchandise-lifecycle-conflict.ts';
export { MerchandiseOrderErpConflict } from '../errors/merchandise-order-erp-conflict.ts';
export { MerchandiseRevisionConflict } from '../errors/merchandise-revision-conflict.ts';
export { MerchandisePersistenceUnavailable } from '../errors/merchandise-persistence-unavailable.ts';
export { MerchandiseReferenceUnavailable } from '../errors/merchandise-reference-unavailable.ts';
export { MerchandiseReferenceIneligible } from '../errors/merchandise-reference-ineligible.ts';
export { MerchandisePermissionDenied } from '../errors/merchandise-permission-denied.ts';
export { MerchandiseNotImplemented } from '../errors/merchandise-not-implemented.ts';

export const ApplyCommandPayloadSchema = Schema.Struct({
  command: ApplyCreateProductCommandSchema,
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
});

export const ManageCatalogPayloadSchema = Schema.Struct({
  command: Schema.Union([
    ConfigureFeedCommandSchema,
    ConfigureFeedSettingsCommandSchema,
    RequestFeedRunCommandSchema,
    ApplyConfigureStorefrontCatalogCommandSchema,
    ApplyUpdateProductCommandSchema,
    ApplyChangePriceCommandSchema,
    ApplyBulkUpdateProductsCommandSchema,
    ApplyCreateCategoryCommandSchema,
    ApplyUpdateCategoryCommandSchema,
    ApplyDeleteCategoryCommandSchema,
    ApplyArchiveProductCommandSchema,
    ApplyRestoreProductCommandSchema,
    ApplySetSymmyLinkCommandSchema,
    ApplyCreateOrderCommandSchema,
    ApplyEditOrderCommandSchema,
    ApplyLinkOrderCustomerCommandSchema,
    ApplySyncTaxRatesCommandSchema,
  ]),
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
});

export const ManageMarketsPayloadSchema = Schema.Struct({
  command: Schema.Union([
    ApplyConfigureMarketCommandSchema,
    ApplySetProductMarketOfferCommandSchema,
    ApplySetMarketProductOffersCommandSchema,
    ApplyRemoveMarketCommandSchema,
  ]),
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
});

export const CleanupDemoPayloadSchema = Schema.Struct({
  command: Schema.Union([ApplyRemoveDemoOrderCommandSchema, ApplyResetDemoDataCommandSchema]),
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
});

export const ChangeProductImagesPayloadSchema = Schema.Struct({
  command: ApplyChangeProductImagesCommandSchema,
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
});

export const RecordStockMovementPayloadSchema = Schema.Struct({
  command: ApplyRecordStockMovementCommandSchema,
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
});

export const ChangeOrderStatusPayloadSchema = Schema.Struct({
  command: ApplyChangeOrderStatusCommandSchema,
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
});

export const RecordOrderErpImportPayloadSchema = Schema.Struct({
  command: ApplyRecordOrderErpImportCommandSchema,
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
});

export const ProposeOrderChangesPayloadSchema = Schema.Struct({
  command: ApplyAiProposeChangesCommandSchema,
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
});

export const ReviewOrderChangesPayloadSchema = Schema.Struct({
  command: Schema.Union([ApplyAiDecideChangesCommandSchema, ApplyAiRevertBatchCommandSchema]),
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
});

export type ApplyCommandPayload = typeof ApplyCommandPayloadSchema.Type;
export type ApplyCommandPayloadEncoded = typeof ApplyCommandPayloadSchema.Encoded;
