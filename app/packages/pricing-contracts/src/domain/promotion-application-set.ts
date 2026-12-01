/**
 * The Pricing x Promotion application-set seam of #1171, adopted by Pricing under #894.
 *
 * Dependency direction: Pricing consumes Promotion. Promotion never calls Pricing; Pricing hands its
 * owner basis to Promotion inside the request, and both sides share only these values. It supersedes
 * the single-contribution PRE_TAX shape of `promotion-contribution.ts` (#775/#776) as the C18 public
 * shape, and says nothing about Shipping entitlement, Delivery charge, Tax or the payable amount.
 */
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { Schema } from 'effect';

import {
  PricingExactDecimalSchema,
  PricingExactNonNegativeDecimalSchema,
  comparePricingExactDecimals,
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
 * Pricing's own pre-Promotion line values, which Promotion accepts only from the Pricing module.
 * Pricing publishes NET only, so no GROSS value can be expressed here and none may be derived.
 * A line keeps its signed value: an unrelated non-positive line stays part of the complete purchase.
 */
export const PricingPromotionSourceBasisSchema = Schema.Struct({
  amountBasis: Schema.Literal('NET_TAX_EXCLUSIVE'),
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
}).check(
  Schema.makeFilter(({ observedAt, validUntil }) =>
    observedAt.epochMilliseconds < validUntil.epochMilliseconds ? undefined : 'Pricing basis validity must be nonempty',
  ),
);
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
  appliedBenefit: PricingExactNonNegativeDecimalSchema,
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
  reason: Schema.Literals(['NO_POSITIVE_ELIGIBLE_BASIS', 'ZERO_BENEFIT']),
});

const setLine = Schema.Struct({
  exactRemainingAmount: PricingExactDecimalSchema,
  inputAmount: PricingExactDecimalSchema,
  occurrenceId: PricingPurchaseDemandOccurrenceIdSchema,
});

const scale = 18;
const units = (value: string): bigint => {
  const negative = value.startsWith('-');
  const [integer = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const magnitude = BigInt(`${integer}${fraction.padEnd(scale, '0')}`);
  return negative ? -magnitude : magnitude;
};
const sum = (values: readonly string[]): bigint => values.reduce((total, value) => total + units(value), 0n);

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
        distinct(application.allocations.map((allocation) => allocation.occurrenceId)) &&
        application.allocations.every(
          (allocation) =>
            original.has(allocation.occurrenceId) &&
            comparePricingExactDecimals(allocation.amount, allocation.eligibleBasis) <= 0 &&
            (application.layer === 'CART' || allocation.occurrenceId === application.occurrenceId),
        ) &&
        sum(application.allocations.map((allocation) => allocation.amount)) === units(application.appliedBenefit),
    ) &&
    lines.every((line) => {
      const reductions = applications.flatMap((application) =>
        application.allocations.flatMap((allocation) =>
          allocation.occurrenceId === line.occurrenceId ? [allocation.amount] : [],
        ),
      );
      const remaining = units(line.exactRemainingAmount);
      // A line is reduced exactly once by each allocation and never pushed below zero by Promotion.
      return remaining === units(line.inputAmount) - sum(reductions) && (reductions.length === 0 || remaining >= 0n);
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
    [...applications, ...notApplicable].every((entry) => entry.promotionRef.tenantId === tenantId) &&
    applications.every((application) => (application.voucherRef?.tenantId ?? tenantId) === tenantId)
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
