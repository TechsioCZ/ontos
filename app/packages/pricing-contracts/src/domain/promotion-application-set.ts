/**
 * The Pricing x Promotion application-set seam of #1171, adopted by Pricing under #894.
 *
 * Dependency direction: Pricing consumes Promotion. Promotion never calls Pricing; Pricing hands its
 * owner basis to Promotion inside the request, and both sides share only these values. It replaced
 * the single-contribution PRE_TAX shape of #775/#776 as the C18 public shape, and says nothing about Shipping entitlement, Delivery charge, Tax or the payable amount.
 */
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { Schema } from 'effect';
import type { DateTime } from 'effect';

import {
  PricingExactDecimalSchema,
  PricingExactNonNegativeDecimalSchema,
  PricingExactPositiveDecimalSchema,
  comparePricingExactDecimals,
  decimalSumEquals,
} from './exact-decimal.ts';
import { PricingPurchaseDemandOccurrenceIdSchema } from './pricing-decision.ts';

const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
const uuid = checkedUuid.pipe(Schema.brand('PromotionApplicationSetUuid'), Schema.decodeTo(checkedUuid));
const instant = Schema.DateTimeUtcFromString;
const currencyCode = Schema.Literal('CZK');
const distinct = (values: readonly string[]): boolean => new Set(values).size === values.length;

export const PromotionMonetaryBasisModeSchema = Schema.Literals(['GROSS_TAX_INCLUSIVE', 'NET_TAX_EXCLUSIVE']);
export type PromotionMonetaryBasisMode = typeof PromotionMonetaryBasisModeSchema.Type;

/** What decided the purchase's GROSS/NET basis (#1169): the Launch rule, a specific agreement or a tenant rule. */
export const PromotionBasisSourceSchema = Schema.Struct({
  kind: Schema.Literals(['B2C_LAUNCH', 'SPECIFIC_AGREEMENT', 'TENANT_RULE']),
  reference,
  revision: Schema.optionalKey(reference),
});

/**
 * The window every pre-Promotion basis states for its presentation: a non-empty interval.
 */
const basisWindowIsNonEmpty = Schema.makeFilter(
  ({ observedAt, validUntil }: { readonly observedAt: DateTime.Utc; readonly validUntil: DateTime.Utc }) =>
    observedAt.epochMilliseconds < validUntil.epochMilliseconds ? undefined : 'Pricing basis validity must be nonempty',
);

const sourceBasisFields = {
  currencyCode,
  lines: Schema.Array(
    Schema.Struct({ amount: PricingExactDecimalSchema, occurrenceId: PricingPurchaseDemandOccurrenceIdSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
    Schema.makeFilter((lines) =>
      distinct(lines.map((line) => line.occurrenceId)) ? undefined : 'Pricing basis occurrences must be distinct',
    ),
  ),
  observedAt: instant,
  pricingCompositionRef: reference,
  pricingCompositionRevision: reference,
  purchaseRef: reference,
  validUntil: instant,
} as const;

/**
 * Pricing's own pre-Promotion line values, which Promotion accepts only from the Pricing module.
 * Pricing publishes NET only, so its own values are never relabelled GROSS and none may be derived.
 * A line keeps its signed value: an unrelated non-positive line stays part of the complete purchase.
 */
export const PricingPromotionNetSourceBasisSchema = Schema.Struct({
  amountBasis: Schema.Literal('NET_TAX_EXCLUSIVE'),
  ...sourceBasisFields,
}).check(basisWindowIsNonEmpty);

/** `tax:gross-basis:` and the digest TAX stated: opaque to Pricing, which only checks it names the same candidate. */
export const TAX_GROSS_BASIS_EVIDENCE_REF_PATTERN = /^tax:gross-basis:[0-9a-f]{64}$/u;

/**
 * The GROSS basis TAX stated for one candidate before any discount, as the D24 composition hands it on (PO decision
 * H4, #1957, #894, #1808): TAX's own evidence reference with the candidate and validity it was issued for, and TAX's
 * own GROSS lines. Pricing derives nothing from it and Promotion trusts none of it until TAX verified the reference.
 */
export const PricingGrossBasisEvidenceSchema = Schema.Struct({
  candidateDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  evidenceRef: Schema.String.check(Schema.isPattern(TAX_GROSS_BASIS_EVIDENCE_REF_PATTERN)),
  /**
   * TAX's three numbers of every line: the published NET, the Tax TAX decided for it and their exact sum, the GROSS.
   * Pricing converts a GROSS benefit to NET from these only (w81) and never from a rate or an amount of its own.
   */
  lines: Schema.Array(
    Schema.Struct({
      amount: PricingExactDecimalSchema,
      netAmount: PricingExactNonNegativeDecimalSchema,
      occurrenceId: PricingPurchaseDemandOccurrenceIdSchema,
      taxAmount: PricingExactNonNegativeDecimalSchema,
    }).check(
      Schema.makeFilter(({ amount, netAmount, taxAmount }) =>
        decimalSumEquals(amount, [netAmount, taxAmount]) ? undefined : 'A GROSS line is its NET plus its Tax, exactly',
      ),
    ),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
    Schema.makeFilter((lines) =>
      distinct(lines.map((line) => line.occurrenceId)) ? undefined : 'Pricing basis occurrences must be distinct',
    ),
  ),
  validUntil: instant,
});
export type PricingGrossBasisEvidence = typeof PricingGrossBasisEvidenceSchema.Type;

/**
 * A GROSS tax-inclusive basis. It exists only as an additive variant beside the NET basis: it carries the evidence
 * reference TAX issued and Promotion verifies it with TAX before it takes any amount of it as a basis.
 */
export const PricingPromotionGrossSourceBasisSchema = Schema.Struct({
  amountBasis: Schema.Literal('GROSS'),
  grossEvidence: Schema.Struct({
    candidateDigest: PricingGrossBasisEvidenceSchema.fields.candidateDigest,
    evidenceRef: PricingGrossBasisEvidenceSchema.fields.evidenceRef,
    validUntil: instant,
  }),
  ...sourceBasisFields,
}).check(basisWindowIsNonEmpty);

export const PricingPromotionSourceBasisSchema = Schema.Union([
  PricingPromotionNetSourceBasisSchema,
  PricingPromotionGrossSourceBasisSchema,
]);
export type PricingPromotionSourceBasis = typeof PricingPromotionSourceBasisSchema.Type;

const ownerRef = <const ResourceType extends string>(resourceType: ResourceType) =>
  Schema.Struct({
    moduleId: Schema.Literal('commerce.promotion'),
    resourceId: uuid,
    resourceType: Schema.Literal(resourceType),
    tenantId: uuid,
  });

export const PromotionAppliedEffectSchema = Schema.Union([
  Schema.Struct({
    amount: PricingExactNonNegativeDecimalSchema,
    currencyCode,
    kind: Schema.Literal('FIXED_MONETARY_AMOUNT'),
  }),
  Schema.Struct({ kind: Schema.Literal('PERCENTAGE'), percentage: PricingExactNonNegativeDecimalSchema }),
]);

const allocationSchema = Schema.Struct({
  amount: PricingExactNonNegativeDecimalSchema,
  eligibleBasis: PricingExactNonNegativeDecimalSchema,
  occurrenceId: PricingPurchaseDemandOccurrenceIdSchema,
});

/** One attributable application. A cart application allocates to several occurrences and stays one application. */
export const PromotionSetApplicationSchema = Schema.Struct({
  activation: Schema.Literals(['VOUCHER', 'AUTOMATIC']),
  allocations: Schema.Array(allocationSchema).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  applicationId: uuid,
  appliedBenefit: PricingExactPositiveDecimalSchema,
  configuredBenefit: PromotionAppliedEffectSchema,
  currencyCode,
  eligibleBasis: PricingExactNonNegativeDecimalSchema,
  layer: Schema.Literals(['PRODUCT', 'CART']),
  occurrenceId: Schema.optionalKey(PricingPurchaseDemandOccurrenceIdSchema),
  promotionRef: ownerRef('commerce.promotion.promotion'),
  voucherRef: Schema.optionalKey(ownerRef('commerce.promotion.voucher')),
});
export type PromotionSetApplication = typeof PromotionSetApplicationSchema.Type;

const notApplicableSchema = Schema.Struct({
  layer: PromotionSetApplicationSchema.fields.layer,
  occurrenceId: Schema.optionalKey(PricingPurchaseDemandOccurrenceIdSchema),
  promotionRef: ownerRef('commerce.promotion.promotion'),
  reason: Schema.Literals(['NO_POSITIVE_ELIGIBLE_BASIS', 'ZERO_BENEFIT', 'LOST_ON_PRIORITY']),
  /** The Voucher a cart non-benefit belongs to, when it was chosen by a Voucher. */
  voucherRef: Schema.optionalKey(ownerRef('commerce.promotion.voucher')),
});

const setLine = Schema.Struct({
  exactRemainingAmount: PricingExactDecimalSchema,
  inputAmount: PricingExactDecimalSchema,
  occurrenceId: PricingPurchaseDemandOccurrenceIdSchema,
});

interface ApplicationSetMembers {
  readonly applications: readonly PromotionSetApplication[];
  readonly lines: readonly (typeof setLine.Type)[];
  readonly outcome: 'APPLIED' | 'PROVEN_NONE';
}

const cardinalityHolds = ({ applications, outcome }: ApplicationSetMembers): boolean => {
  const product = applications.filter((application) => application.layer === 'PRODUCT');
  const firstCart = applications.findIndex((application) => application.layer === 'CART');
  return (
    applications.filter((application) => application.layer === 'CART').length <= 1 &&
    (firstCart === -1 || applications.slice(firstCart).every((application) => application.layer === 'CART')) &&
    distinct(applications.map((application) => application.applicationId)) &&
    product.every((application) => application.occurrenceId !== undefined && application.voucherRef !== undefined) &&
    distinct(product.map((application) => application.occurrenceId ?? '')) &&
    applications.every(
      (application) =>
        (application.activation === 'VOUCHER') === (application.voucherRef !== undefined) &&
        (application.layer === 'PRODUCT' || application.occurrenceId === undefined),
    ) &&
    (outcome === 'PROVEN_NONE') === (applications.length === 0)
  );
};

const allocationsConserve = ({ applications, lines }: ApplicationSetMembers): boolean => {
  const original = new Set(lines.map((line) => line.occurrenceId));
  return (
    applications.every(
      (application) =>
        comparePricingExactDecimals(application.appliedBenefit, application.eligibleBasis) <= 0 &&
        distinct(application.allocations.map((allocation) => allocation.occurrenceId)) &&
        application.allocations.every(
          (allocation) =>
            original.has(allocation.occurrenceId) &&
            comparePricingExactDecimals(allocation.amount, allocation.eligibleBasis) <= 0 &&
            (application.layer === 'CART' || allocation.occurrenceId === application.occurrenceId),
        ) &&
        decimalSumEquals(
          application.appliedBenefit,
          application.allocations.map((allocation) => allocation.amount),
        ),
    ) &&
    lines.every((line) => {
      const reductions = applications.flatMap((application) =>
        application.allocations.flatMap((allocation) =>
          allocation.occurrenceId === line.occurrenceId ? [allocation.amount] : [],
        ),
      );
      // A line is reduced exactly once by each allocation and never pushed below zero by Promotion.
      return (
        decimalSumEquals(line.inputAmount, [line.exactRemainingAmount, ...reductions]) &&
        (reductions.length === 0 || !line.exactRemainingAmount.startsWith('-'))
      );
    })
  );
};

/** The cart-priority policy the winner was chosen under; it is evidence and Pricing never re-ranks with it. */
const cartRankingSchema = Schema.Struct({
  orderedPromotionIds: Schema.Array(uuid).check(
    Schema.makeFilter((ids) => (distinct(ids) ? undefined : 'Ranking identities must be distinct')),
  ),
  policyRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

/**
 * The complete merchandise monetary part only (#1170 Merchandise Monetary Proof): usable for Pricing
 * composition before any Delivery Offer exists, and never a Shipping or payable completeness claim.
 */
export const PromotionMerchandiseApplicationSetSchema = Schema.Struct({
  applications: Schema.Array(PromotionSetApplicationSchema),
  basisEvidenceRef: reference,
  basisMode: PromotionMonetaryBasisModeSchema,
  basisSource: PromotionBasisSourceSchema,
  cartRanking: cartRankingSchema,
  completeness: Schema.Literal('COMPLETE_MERCHANDISE_MONETARY'),
  currencyCode,
  lines: Schema.Array(setLine).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
    Schema.makeFilter((lines) =>
      distinct(lines.map((line) => line.occurrenceId)) ? undefined : 'Original occurrences must be distinct',
    ),
  ),
  notApplicable: Schema.Array(notApplicableSchema),
  outcome: Schema.Literals(['APPLIED', 'PROVEN_NONE']),
  purchaseRef: reference,
  shipping: Schema.Literal('UNRESOLVED'),
  tenantId: uuid,
}).check(
  Schema.makeFilter((set) =>
    cardinalityHolds(set) ? undefined : 'Application cardinality, order and identity must match the C18 set',
  ),
  Schema.makeFilter((set) =>
    allocationsConserve(set) ? undefined : 'Allocations must conserve every applied benefit and original line',
  ),
  Schema.makeFilter(({ applications, cartRanking }) => {
    const ranked = new Set(cartRanking.orderedPromotionIds);
    return applications.every(
      (application) => application.layer !== 'CART' || ranked.has(application.promotionRef.resourceId),
    )
      ? undefined
      : 'The applied cart offer must have its explicit priority';
  }),
  Schema.makeFilter(({ applications, notApplicable, tenantId }) =>
    [...applications, ...notApplicable].every(
      ({ promotionRef, voucherRef }) =>
        promotionRef.tenantId === tenantId && (voucherRef === undefined || voucherRef.tenantId === tenantId),
    )
      ? undefined
      : 'Every application must belong to the purchase Tenant',
  ),
);
export type PromotionMerchandiseApplicationSet = typeof PromotionMerchandiseApplicationSetSchema.Type;

/** The owner-verified Current answer a consumer may compose from, until `currentThrough` (exclusive). */
export const VerifiedPromotionApplicationSetSchema = Schema.Struct({
  applicationSet: PromotionMerchandiseApplicationSetSchema,
  claim: Schema.Literal('CURRENT'),
  completenessEvidence: OwnerVerifiableSetCompletenessEvidenceSchema,
  currentThrough: instant,
  issuedAt: instant,
  ownerModuleId: Schema.Literal('commerce.promotion'),
  ownerRevision: reference,
  proofId: uuid,
  verifiedAt: instant,
}).check(
  Schema.makeFilter(({ completenessEvidence, currentThrough, issuedAt, ownerRevision, verifiedAt }) =>
    completenessEvidence.ownerRevision === ownerRevision &&
    issuedAt.epochMilliseconds <= verifiedAt.epochMilliseconds &&
    verifiedAt.epochMilliseconds < currentThrough.epochMilliseconds
      ? undefined
      : 'Currentness must bind one owner revision and a verification inside its validity',
  ),
);
export type VerifiedPromotionApplicationSet = typeof VerifiedPromotionApplicationSetSchema.Type;
