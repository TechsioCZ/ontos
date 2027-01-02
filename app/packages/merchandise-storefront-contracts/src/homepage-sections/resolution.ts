/**
 * Homepage product sections (#2466): the sections one domain shows at one time. The cards and their order never
 * depend on the customer. The storefront answer holds only sections with cards; the staff preview also says why a section or a manual item is not shown.
 */
import { Schema } from 'effect';

import { LocalizedNamesSchema, LocalizedVariantNamesSchema } from '../domain/localized-names.ts';
import { MarketCurrencySchema, MarketIdSchema } from '../domain/market-offers.ts';
import {
  CatalogParameterSchema,
  CatalogProductIdReferenceSchema,
  CatalogVariantIdReferenceSchema,
  CustomerAccountIdSchema,
  ImageRefSchema,
  MinorAmountSchema,
} from '../domain/merchandise-model.ts';
import {
  HomepageSectionDomainSchema,
  HomepageSectionIdSchema,
  HomepageSectionNameSchema,
  HomepageSectionPositionSchema,
  HomepageSectionVariantRefSchema,
} from './configuration.ts';
import type { HomepageSectionVariantRef } from './configuration.ts';
import { HomepageSectionVariantSummarySchema } from './management.ts';

/** Who the homepage is for. The storefront edge takes the account from the proven portal session, never from a caller. */
export const HomepageSectionCustomerSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('guest') }),
  Schema.Struct({ customerAccountId: CustomerAccountIdSchema, kind: Schema.Literal('account') }),
]);
export type HomepageSectionCustomer = typeof HomepageSectionCustomerSchema.Type;

export const HomepageSectionContextSchema = Schema.Struct({
  customer: HomepageSectionCustomerSchema,
  domain: HomepageSectionDomainSchema,
  /** Decides the offer and the currency of every price. */
  marketId: MarketIdSchema,
});
export type HomepageSectionContext = typeof HomepageSectionContextSchema.Type;

/** What the shop asks a guest for one sales unit. A signed-in customer's own price is read apart, never stated here. */
export const HomepageSectionCardPriceSchema = Schema.Struct({
  currency: MarketCurrencySchema,
  grossMinor: MinorAmountSchema,
  netMinor: MinorAmountSchema,
  /** The price before the discount; absent without one. */
  originalGrossMinor: Schema.optionalKey(MinorAmountSchema),
  unit: Schema.String,
});

/** One concrete variant. The card only links to its detail: no quantity and no purchase. */
export const HomepageSectionCardSchema = Schema.Struct({
  /** The Catalog variant a customer's own price is read by, where the variant has one. */
  catalogVariantId: Schema.optionalKey(CatalogVariantIdReferenceSchema),
  /** Internal Czech page path built by `homepageSectionVariantPath`; the storefront localizes it like any other. */
  detailPath: Schema.String,
  imageAlt: Schema.optionalKey(Schema.String),
  /** The gallery reference of this variant's image, else of its product. */
  imageSrc: Schema.optionalKey(ImageRefSchema),
  localizedProductName: Schema.optionalKey(LocalizedNamesSchema),
  localizedVariantName: Schema.optionalKey(LocalizedVariantNamesSchema),
  parameters: Schema.Array(CatalogParameterSchema),
  /** Absent when no price can be shown in this context. */
  price: Schema.optionalKey(HomepageSectionCardPriceSchema),
  productName: Schema.String,
  variant: HomepageSectionVariantRefSchema,
  variantCode: Schema.String,
  /** Absent for a product sold without variants. */
  variantName: Schema.optionalKey(Schema.String),
});
export type HomepageSectionCard = typeof HomepageSectionCardSchema.Type;

/** The product detail with exactly this variant selected; never another canonical address of the product. */
export const homepageSectionVariantPath = (productSlug: string, variant: HomepageSectionVariantRef): string => {
  const path = `/produkt/${encodeURIComponent(productSlug)}`;
  return String(variant.variantId) === String(variant.productId)
    ? path
    : `${path}?${new URLSearchParams({ variantDetail: variant.variantId })}`;
};

/** The storefront never sends a time: its homepage is always resolved for now. */
export const ResolvedHomepageSectionsRequestSchema = Schema.Struct({
  ...HomepageSectionContextSchema.fields,
  /**
   * The purchasing context the storefront edge was issued for this customer, as Availability's `contextResolutionRef`.
   * Merchandise only hands it on to Assortment and Availability.
   */
  contextResolutionRef: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed()),
  ),
});
export type ResolvedHomepageSectionsRequest = typeof ResolvedHomepageSectionsRequestSchema.Type;

export const ResolvedHomepageSectionSchema = Schema.Struct({
  /** In the order they are shown, without gaps and never more than the section's maximum. */
  cards: Schema.Array(HomepageSectionCardSchema).check(Schema.isMinLength(1)),
  id: HomepageSectionIdSchema,
  name: HomepageSectionNameSchema,
});
export type ResolvedHomepageSection = typeof ResolvedHomepageSectionSchema.Type;

export const ResolvedHomepageSectionsResponseSchema = Schema.Struct({
  /** Whether the domain has an active section, in its validity or not; tells "none in use" from "none has cards now". */
  configured: Schema.Boolean,
  /** When the next section of this domain starts or ends; an answer must not be reused after it. */
  nextScheduleChangeAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  resolvedAt: Schema.DateTimeUtcFromString,
  /** In the order they are shown; a section without cards is not listed. */
  sections: Schema.Array(ResolvedHomepageSectionSchema),
});
export type ResolvedHomepageSectionsResponse = typeof ResolvedHomepageSectionsResponseSchema.Type;

/** Why a manual item has no card in this context. The staff labels are Czech; stock of another variant never counts. */
export const HomepageSectionOmissionSchema = Schema.Union([
  /** „Vyprodáno“, also for goods only on order. */
  Schema.Struct({ reason: Schema.Literal('sold-out') }),
  /** „Nedostatek kusů pro minimální odběr“: `neededQuantity` also covers a higher minimum stock of the section. */
  Schema.Struct({
    neededQuantity: Schema.Finite.check(Schema.isGreaterThan(0)),
    reason: Schema.Literal('insufficient-stock'),
    unit: Schema.String,
  }),
  /** „Dostupnost nelze ověřit“ */
  Schema.Struct({ reason: Schema.Literal('availability-unknown') }),
  /** Not visible or not sellable to this customer on this domain, or no longer in the catalogue. */
  Schema.Struct({ reason: Schema.Literal('not-visible-on-domain') }),
  /** Eligible, but the section already has its maximum number of cards. */
  Schema.Struct({ reason: Schema.Literal('over-limit') }),
]);
export type HomepageSectionOmission = typeof HomepageSectionOmissionSchema.Type;

export const HomepageSectionOmittedItemSchema = Schema.Struct({
  omission: HomepageSectionOmissionSchema,
  /** The stored position, which the omission does not change. */
  position: HomepageSectionPositionSchema,
  /** Absent when the variant is no longer in the catalogue. */
  summary: Schema.optionalKey(HomepageSectionVariantSummarySchema),
  variant: HomepageSectionVariantRefSchema,
});
export type HomepageSectionOmittedItem = typeof HomepageSectionOmittedItemSchema.Type;

export const HomepageSectionsPreviewRequestSchema = Schema.Struct({
  /** The previewed moment; absent means now. */
  at: Schema.optionalKey(Schema.DateTimeUtcFromString),
  context: HomepageSectionContextSchema,
  /** One section, also one not assigned to this domain; absent means every section of the domain. */
  sectionId: Schema.optionalKey(HomepageSectionIdSchema),
});
export type HomepageSectionsPreviewRequest = typeof HomepageSectionsPreviewRequestSchema.Type;

/** A card for staff, with what a customer's own price of it depends on; the storefront answer never states it. */
export const HomepageSectionPreviewCardSchema = Schema.Struct({
  ...HomepageSectionCardSchema.fields,
  /** Absent for a variant not linked to Catalog: every customer pays its `price`. */
  ownPriceBasis: Schema.optionalKey(
    Schema.Struct({
      catalogProductId: CatalogProductIdReferenceSchema,
      /** Whether the customer's discount applies to this variant. */
      discountable: Schema.Boolean,
      vatRate: Schema.Finite,
    }),
  ),
});
export type HomepageSectionPreviewCard = typeof HomepageSectionPreviewCardSchema.Type;

export const HomepageSectionPreviewSchema = Schema.Struct({
  /** What a customer would see if the section were shown; may be empty. */
  cards: Schema.Array(HomepageSectionPreviewCardSchema),
  id: HomepageSectionIdSchema,
  name: HomepageSectionNameSchema,
  omittedItems: Schema.Array(HomepageSectionOmittedItemSchema),
  /** Only for sections sorted by sales: tells missing data from a period without sales. */
  salesData: Schema.optionalKey(Schema.Literals(['available', 'no-sales', 'unavailable'])),
  /** Whether customers see the section in this context, else the first reason why not. */
  visibility: Schema.Literals(['shown', 'inactive', 'not-on-domain', 'not-started', 'expired', 'empty']),
});
export type HomepageSectionPreview = typeof HomepageSectionPreviewSchema.Type;

export const HomepageSectionsPreviewResponseSchema = Schema.Struct({
  resolvedAt: Schema.DateTimeUtcFromString,
  sections: Schema.Array(HomepageSectionPreviewSchema),
});
export type HomepageSectionsPreviewResponse = typeof HomepageSectionsPreviewResponseSchema.Type;
