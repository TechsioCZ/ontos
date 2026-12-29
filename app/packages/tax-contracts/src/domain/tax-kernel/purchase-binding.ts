import { Match, Schema } from 'effect';

import {
  BoundedIdentifierSchema,
  PositiveDecimalStringSchema,
  RevisionSchema,
  distinctBy,
} from './tax-domain-primitives.ts';
import { TaxCurrencySchema } from './tax-monetary-amount.ts';

/** Commerce-owned independent-demand identity carried into TAX unchanged (#937 F11-F12, #920 F5-F6). */
export const PurchaseDemandOccurrenceIdSchema = BoundedIdentifierSchema.pipe(
  Schema.brand('PurchaseDemandOccurrenceId'),
);
export type PurchaseDemandOccurrenceId = typeof PurchaseDemandOccurrenceIdSchema.Type;

/** Exact pinned Set Composition Revision used for a Set's Tax meaning (#934 F3, F23; #937 F17). */
const SetCompositionIdSchema = BoundedIdentifierSchema.pipe(Schema.brand('SetCompositionId'));

const SetCompositionRevisionRefSchema = Schema.Struct({
  revision: RevisionSchema,
  setCompositionId: SetCompositionIdSchema,
});

/**
 * Exact Catalog Selection, the one representation used from the purchase binding through Taxable Supply Units to
 * Tax Classification. The exact Variant is always part of it; Product Configuration, Package Option with its pinned
 * content revision and Set Composition Revision are part of it when selected. SKU and display name are not inputs
 * (#926 F3-F5, F7; #937 F13-F14; #907 F44-F46, F48).
 */
export const CatalogSelectionSchema = Schema.Struct({
  packageOption: Schema.optionalKey(
    Schema.Struct({ packageOptionRef: BoundedIdentifierSchema, pinnedContentRevisionRef: BoundedIdentifierSchema }),
  ),
  productConfigurationRef: Schema.optionalKey(BoundedIdentifierSchema),
  productRef: BoundedIdentifierSchema,
  setCompositionRevisionRef: Schema.optionalKey(SetCompositionRevisionRefSchema),
  variantRef: BoundedIdentifierSchema,
});
export type CatalogSelection = typeof CatalogSelectionSchema.Type;

/** Same exact Catalog Selection; SKU and display name are never compared (#926 F9-F11, #937 F13-F14). */
export const isSameCatalogSelection = (left: CatalogSelection, right: CatalogSelection): boolean =>
  left.productRef === right.productRef &&
  left.variantRef === right.variantRef &&
  left.productConfigurationRef === right.productConfigurationRef &&
  left.packageOption?.packageOptionRef === right.packageOption?.packageOptionRef &&
  left.packageOption?.pinnedContentRevisionRef === right.packageOption?.pinnedContentRevisionRef &&
  left.setCompositionRevisionRef?.setCompositionId === right.setCompositionRevisionRef?.setCompositionId &&
  left.setCompositionRevisionRef?.revision === right.setCompositionRevisionRef?.revision;

/** Exact Purchase Demand Occurrence with its Catalog Selection and Quantity + Unit (#937 F12-F14). */
export const PurchaseDemandOccurrenceSchema = Schema.Struct({
  catalogSelection: CatalogSelectionSchema,
  occurrenceId: PurchaseDemandOccurrenceIdSchema,
  quantity: Schema.Struct({
    amount: PositiveDecimalStringSchema,
    unitRef: BoundedIdentifierSchema,
  }),
});
export type PurchaseDemandOccurrence = typeof PurchaseDemandOccurrenceSchema.Type;

const RetailCustomerSubjectSchema = Schema.TaggedStruct('RETAIL_CUSTOMER', {
  purchasingSubjectRef: BoundedIdentifierSchema,
});
const CounterpartySubjectSchema = Schema.TaggedStruct('COUNTERPARTY', { counterpartyRef: BoundedIdentifierSchema });

/** B2C Retail Customer has no Tax VAT payer model; B2B subject is a Counterparty (#918 F4-F5, #923 F1-F4). */
export const PurchasingSubjectSchema = Schema.Union([RetailCustomerSubjectSchema, CounterpartySubjectSchema]);
export type PurchasingSubject = typeof PurchasingSubjectSchema.Type;

export const GUEST_PURCHASE_REF_PREFIX = 'tax:guest-purchase:';

/**
 * TAX's one-way reference of the verified continuity of one Guest in one Tenant and Selling Legal Entity (#2392). It is
 * derived from the Customer Context Guest session that the purchase-purpose context and Pricing verified (see
 * `guestPurchaseRefOf`), so the session reference itself is never stored, compared or handed on by TAX. Holding it
 * proves nothing: TAX derives it again from the verified session and compares.
 */
export const GuestPurchaseRefSchema = Schema.String.check(Schema.isPattern(/^tax:guest-purchase:[0-9a-f]{64}$/u)).pipe(
  Schema.brand('GuestPurchaseRef'),
);
export type GuestPurchaseRef = typeof GuestPurchaseRefSchema.Type;

/**
 * Who the purchase is bound to (#2391, #2392): a signed-in Retail customer, a Counterparty, or a Guest. A Guest is not a
 * Purchasing Subject and has no profile: its member is the verified binding to that Guest's anonymous purchase. A
 * later attachment of a person and profile (#341) keeps it; a real sign-in or transfer (#1934) is another purchase.
 * The field that carries it keeps its v1 name `purchasingSubject`, so earlier stored results still decode.
 */
export const TaxPurchaserSchema = Schema.Union([
  RetailCustomerSubjectSchema,
  CounterpartySubjectSchema,
  Schema.TaggedStruct('GUEST', { guestPurchaseRef: GuestPurchaseRefSchema }),
]);
export type TaxPurchaser = typeof TaxPurchaserSchema.Type;

export const TaxTenantIdSchema = BoundedIdentifierSchema.pipe(Schema.brand('TaxTenantId'));
export const PricingResultIdSchema = BoundedIdentifierSchema.pipe(Schema.brand('PricingResultId'));
export const ShippingAmountIdSchema = BoundedIdentifierSchema.pipe(Schema.brand('ShippingAmountId'));

/** Exact authoritative Pricing Result used by TAX (#937 F26-F28). */
export const PricingResultRefSchema = Schema.Struct({
  pricingResultId: PricingResultIdSchema,
  revision: RevisionSchema,
});
/** Exact separately-owned Shipping/Delivery amount source used by TAX (#937 F29-F30). */
export const ShippingSourceRefSchema = Schema.Struct({
  revision: RevisionSchema,
  shippingAmountId: ShippingAmountIdSchema,
});
export type ShippingSourceRef = typeof ShippingSourceRefSchema.Type;

/** Context retained for traceability only; none of these fields selects Tax treatment (#937 F21, F38, F46-F51). */
export const TaxTraceabilityContextSchema = Schema.Struct({
  actingPrincipalRef: Schema.optionalKey(BoundedIdentifierSchema),
  channel: Schema.optionalKey(BoundedIdentifierSchema),
  locale: Schema.optionalKey(BoundedIdentifierSchema),
  storefrontRef: Schema.optionalKey(BoundedIdentifierSchema),
});

const distinctOccurrences = distinctBy(
  ({ occurrenceId }: PurchaseDemandOccurrence) => occurrenceId,
  'Purchase Demand Occurrences must stay distinct',
);

/**
 * Exact purchase identity binding of one Tax Decision/Result (#937 F1-F37). Exact identities, not equal
 * visible values, bind a Tax outcome to its purchase.
 */
export const TaxPurchaseBindingSchema = Schema.Struct({
  currency: TaxCurrencySchema,
  pricingResultRef: PricingResultRefSchema,
  purchaseCandidateRef: BoundedIdentifierSchema,
  purchaseDemandOccurrences: Schema.NonEmptyArray(PurchaseDemandOccurrenceSchema).check(distinctOccurrences),
  purchasingSubject: TaxPurchaserSchema,
  sellingLegalEntityRef: BoundedIdentifierSchema,
  shippingSourceRef: Schema.optionalKey(ShippingSourceRefSchema),
  tenantId: TaxTenantIdSchema,
  traceabilityContext: TaxTraceabilityContextSchema,
});
export type TaxPurchaseBinding = typeof TaxPurchaseBindingSchema.Type;

const sameOccurrence = (left: PurchaseDemandOccurrence, right: PurchaseDemandOccurrence) =>
  left.occurrenceId === right.occurrenceId &&
  isSameCatalogSelection(left.catalogSelection, right.catalogSelection) &&
  left.quantity.amount === right.quantity.amount &&
  left.quantity.unitRef === right.quantity.unitRef;

const sameOccurrenceSet = (left: readonly PurchaseDemandOccurrence[], right: readonly PurchaseDemandOccurrence[]) => {
  const rightById = new Map(right.map((occurrence) => [occurrence.occurrenceId, occurrence]));
  return (
    left.length === right.length &&
    left.every((occurrence) => {
      const counterpart = rightById.get(occurrence.occurrenceId);
      return counterpart !== undefined && sameOccurrence(occurrence, counterpart);
    })
  );
};

const purchaserIdentity = (subject: TaxPurchaser) =>
  Match.value(subject).pipe(
    Match.tag('RETAIL_CUSTOMER', ({ purchasingSubjectRef }) => ({
      kind: 'RETAIL_CUSTOMER',
      ref: purchasingSubjectRef,
    })),
    Match.tag('COUNTERPARTY', ({ counterpartyRef }) => ({ kind: 'COUNTERPARTY', ref: counterpartyRef })),
    Match.tag('GUEST', ({ guestPurchaseRef }) => ({ kind: 'GUEST', ref: guestPurchaseRef })),
    Match.exhaustive,
  );

/** Same kind and same exact reference: a Guest never equals a Retail customer or another Guest (#2392). */
const sameSubject = (left: TaxPurchaser, right: TaxPurchaser) => {
  const leftIdentity = purchaserIdentity(left);
  const rightIdentity = purchaserIdentity(right);
  return leftIdentity.kind === rightIdentity.kind && leftIdentity.ref === rightIdentity.ref;
};

/** Same exact Shipping amount source and revision (#937 F29-F30); an absent source equals only an absent one. */
export const isSameShippingSourceRef = (left: ShippingSourceRef | undefined, right: ShippingSourceRef | undefined) =>
  left === undefined || right === undefined
    ? left === right
    : left.shippingAmountId === right.shippingAmountId && left.revision === right.revision;

/**
 * True only when both bindings name the same exact purchase and the same exact source revisions. Equal totals,
 * rates or Variants never establish it (#937 F1-F10, F25, F28), array order is not identity (#937 F7), and
 * traceability-only context is not compared (#937 F38). `false` claims no materiality; equivalence across
 * changed sources is a separate owner-attested Tax meaning (#937 F59-F62).
 */
export const isSameExactTaxPurchaseBinding = (left: TaxPurchaseBinding, right: TaxPurchaseBinding): boolean =>
  left.tenantId === right.tenantId &&
  left.purchaseCandidateRef === right.purchaseCandidateRef &&
  left.sellingLegalEntityRef === right.sellingLegalEntityRef &&
  left.currency === right.currency &&
  sameSubject(left.purchasingSubject, right.purchasingSubject) &&
  left.pricingResultRef.pricingResultId === right.pricingResultRef.pricingResultId &&
  left.pricingResultRef.revision === right.pricingResultRef.revision &&
  isSameShippingSourceRef(left.shippingSourceRef, right.shippingSourceRef) &&
  sameOccurrenceSet(left.purchaseDemandOccurrences, right.purchaseDemandOccurrences);
