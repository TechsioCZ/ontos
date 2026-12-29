/**
 * Pricing's purchase-purpose whole-candidate answer (#898, E29). The first-hop operation of the D24 composition
 * (ADR-0041): Pricing verifies the Customer Context purchase-purpose context it is handed, binds it to its own actor,
 * prices the exact candidate once and issues candidate-bound evidence the Cart verifies again with the same owner.
 *
 * Nothing here is a Cart field. The candidate is the Pricing Decision plus the digest of the Cart's pre-write
 * candidate the purchase-purpose context is bound to; the scope is structurally a Customer Context
 * `PurchasePurposeScope`. A reference proves nothing by itself: the verification Read prices again.
 */
import {
  PURCHASE_PURPOSE_CONTEXT_REVISION,
  PurchaseCandidateDigestSchema,
  PurchaseGuestSessionRefSchema,
  PurchasePrincipalIdSchema,
  PurchasePurposeContextRefSchema,
  PurchasePurposeOperationSchema,
  PurchasePurposeScopeSchema,
  PurchasePurposeSchema,
  PurchaseSubjectResourceIdSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { Schema } from 'effect';

import { PricingCurrencyCodeSchema, PricingInstantSchema } from './currency-support.ts';
import { PricingCommercialTotalSafeProjectionSchema } from './commercial-total.ts';
import { PricingExactPositiveDecimalSchema } from './exact-decimal.ts';
import { PricingMaterialChangeClassificationSchema } from './material-change.ts';
import { PricingGrossBasisEvidenceSchema } from './promotion-application-set.ts';
import { PricingProposedTermsComparisonSchema, PricingProposedTermsSnapshotSchema } from './price-reconfirmation.ts';
import {
  PricingDecisionSchema,
  PricingPurchaseDemandOccurrenceIdSchema,
  PricingVoucherIdSchema,
} from './pricing-decision.ts';
import { PricingDecisionSubjectSchema } from '../apis/current-pricing-decision.ts';

const sameSubject = Schema.toEquivalence(PricingDecisionSubjectSchema);

/**
 * The reference this owner states for the issued terms: opaque to every consumer, and never a price. Two answers state
 * the same reference exactly when they state the same authority, currency, occurrences, published amounts and held Voucher outcomes.
 */
export const PRICING_PURCHASE_TERMS_REF_PATTERN = /^pricing:terms:[0-9a-f]{64}$/u;
export const PricingPurchaseTermsRefSchema = Schema.String.check(Schema.isPattern(PRICING_PURCHASE_TERMS_REF_PATTERN));

/**
 * The reference a Pricing Decision states for a purchase-purpose context. The context reference itself is longer than a
 * Pricing reference may be, so the decision names the candidate the context is bound to; the context is verified from
 * its own reference, never from this one.
 */
export const PRICING_PURPOSE_DECISION_CONTEXT_PREFIX = 'pricing-purpose:';
export const purchasePurposeDecisionContextRef = (candidateDigest: string): string =>
  `${PRICING_PURPOSE_DECISION_CONTEXT_PREFIX}${candidateDigest}`;

/** The previous terms the Cart confirmed, as claims: they decide only whether a reconfirmation is asked. */
export const PurchasePurposePreviousTermsSchema = Schema.Struct({
  result: PricingCommercialTotalSafeProjectionSchema,
  termsRef: PricingPurchaseTermsRefSchema,
});
export type PurchasePurposePreviousTerms = typeof PurchasePurposePreviousTermsSchema.Type;

const PurchasePurposePricingFields = {
  candidateDigest: PurchaseCandidateDigestSchema,
  contextRef: PurchasePurposeContextRefSchema,
  decision: PricingDecisionSchema,
  /** Additive (H4): TAX's GROSS basis of exactly this candidate, handed on opaquely to Promotion; never an input to a price. */
  grossBasis: Schema.optionalKey(PricingGrossBasisEvidenceSchema),
  operation: PurchasePurposeOperationSchema,
  purpose: PurchasePurposeSchema,
  scope: PurchasePurposeScopeSchema,
  subject: PricingDecisionSubjectSchema,
} as const;

/** What a request states about itself must agree before any owner is asked. */
const requestBindsItself = ({
  candidateDigest,
  decision,
  scope,
  subject,
}: {
  readonly candidateDigest: string;
  readonly decision: typeof PricingDecisionSchema.Type;
  readonly scope: typeof PurchasePurposeScopeSchema.Type;
  readonly subject: typeof PricingDecisionSubjectSchema.Type;
}): string | undefined => {
  const { commercialScope, purchasingContext, tenantId } = decision;
  if (
    purchasingContext.contextRef !== purchasePurposeDecisionContextRef(candidateDigest) ||
    purchasingContext.contextRevision !== PURCHASE_PURPOSE_CONTEXT_REVISION
  ) {
    return 'The Pricing Decision must name the purchase-purpose context of exactly this candidate';
  }
  if (
    scope.tenantId !== tenantId ||
    scope.sellingLegalEntityId !== commercialScope.sellingLegalEntityId ||
    scope.channelId !== commercialScope.channelId ||
    scope.marketId !== commercialScope.marketId
  ) {
    return 'The purchase-purpose scope must be the commercial scope of the Pricing Decision';
  }
  if (!sameSubject(subject, purchasingContext.subject)) {
    return 'The Pricing subject must equal the purchasing-context subject of the Decision';
  }
  if (subject.kind === 'GUEST') {
    const { holder } = scope;
    return holder.kind === 'GUEST' &&
      holder.continuity.guestEvidenceRef === subject.guestEvidenceRef &&
      holder.continuity.guestSessionRef === subject.guestSessionRef
      ? undefined
      : 'A Guest subject must be the Guest continuity the context is held by';
  }
  const { holder } = scope;
  if (holder.kind !== 'PRINCIPAL') {
    return 'A Profile subject requires a Principal holder';
  }
  const { purchasingSubject } = holder;
  const bound =
    purchasingSubject.kind === 'RETAIL_PROFILE'
      ? subject.authorizationSubject.kind === 'RETAIL' &&
        subject.profileRef.resourceId === purchasingSubject.profileResourceId
      : subject.authorizationSubject.kind === 'COUNTERPARTY' &&
        subject.authorizationSubject.counterpartyRef.resourceId === purchasingSubject.counterpartyResourceId;
  return bound ? undefined : 'A Profile subject must be the exact Purchasing Subject the context is held by';
};

export const PurchasePurposePricingRequestSchema = Schema.Struct({
  ...PurchasePurposePricingFields,
  previousTerms: Schema.optionalKey(PurchasePurposePreviousTermsSchema),
}).check(Schema.makeFilter(requestBindsItself));
export type PurchasePurposePricingRequest = typeof PurchasePurposePricingRequestSchema.Type;

/**
 * Verifies terms issued earlier: the same candidate, asked again, and the reference it was issued under. The terms the
 * customer last confirmed may be stated as a claim of the asking owner; Pricing compares them with the terms it prices
 * now and states its own classification, never one taken from the request.
 */
export const PurchasePurposePricingVerificationRequestSchema = Schema.Struct({
  ...PurchasePurposePricingFields,
  previousTerms: Schema.optionalKey(PurchasePurposePreviousTermsSchema),
  termsRef: PricingPurchaseTermsRefSchema,
}).check(Schema.makeFilter(requestBindsItself));
export type PurchasePurposePricingVerificationRequest = typeof PurchasePurposePricingVerificationRequestSchema.Type;

/** The first-hop actor Pricing verified the context for; the consumer compares it with its own. */
export const PurchasePurposePricingVerifiedSubjectSchema = Schema.Union([
  Schema.Struct({ guestSessionRef: PurchaseGuestSessionRefSchema, kind: Schema.Literal('GUEST') }),
  Schema.Struct({
    kind: Schema.Literal('PROFILE'),
    principalId: PurchasePrincipalIdSchema,
    subjectResourceId: PurchaseSubjectResourceIdSchema,
  }),
]);
export type PurchasePurposePricingVerifiedSubject = typeof PurchasePurposePricingVerifiedSubjectSchema.Type;

/** What Promotion decided about each held Voucher choice of this candidate: an application, or why not. */
export const PurchasePurposeVoucherOutcomeSchema = Schema.Struct({
  /** Promotion's exact allocated benefit, already reflected in the priced lines. Never a second deduction. */
  discount: Schema.optionalKey(
    Schema.Struct({
      amount: PricingExactPositiveDecimalSchema,
      amountBasis: Schema.Literals(['GROSS', 'NET_TAX_EXCLUSIVE']),
      currencyCode: PricingCurrencyCodeSchema,
    }),
  ),
  occurrenceId: Schema.optionalKey(PricingPurchaseDemandOccurrenceIdSchema),
  outcome: Schema.Literals([
    'APPLIED',
    // A valid Voucher the tenant's explicit priority ranks below the winner: neither invalid nor an outage, and it never blocks.
    'LOST_ON_PRIORITY',
    'NO_POSITIVE_ELIGIBLE_BASIS',
    'ZERO_BENEFIT',
    'SHIPPING_NOT_EVALUATED',
  ]),
  slot: Schema.Literals(['PRODUCT', 'CART', 'SHIPPING']),
  voucherId: PricingVoucherIdSchema,
}).check(
  Schema.makeFilter(({ discount, occurrenceId, outcome, slot }) => {
    if (
      (slot === 'PRODUCT') !== (occurrenceId !== undefined) ||
      (slot === 'SHIPPING') !== (outcome === 'SHIPPING_NOT_EVALUATED')
    ) {
      return 'Only a Product Voucher names an occurrence and only Shipping is not evaluated';
    }
    return (slot === 'CART' && outcome === 'APPLIED') === (discount !== undefined)
      ? undefined
      : 'Exactly an applied Cart Voucher must state its allocated discount';
  }),
);
export type PurchasePurposeVoucherOutcome = typeof PurchasePurposeVoucherOutcomeSchema.Type;

/**
 * What Promotion stated about the purchase: no offer reaches it (only when the buyer chose nothing and the owner said
 * so), the offers it applied, or nothing because the owner is not asked for a candidate that holds no choice.
 */
export const PurchasePurposePromotionStatementSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('NO_APPLICABLE_OFFER') }),
  Schema.Struct({ kind: Schema.Literal('PROMOTION_NOT_ASKED') }),
  Schema.Struct({
    kind: Schema.Literal('APPLICATION_SET'),
    voucherOutcomes: Schema.Array(PurchasePurposeVoucherOutcomeSchema).check(Schema.isMaxLength(501)),
  }),
]);
export type PurchasePurposePromotionStatement = typeof PurchasePurposePromotionStatementSchema.Type;

/**
 * One contribution that explains a published line value: the family it belongs to and its signed amount. It explains the
 * published value and is never a second monetary source; Tax keeps it as evidence beside the published line.
 */
export const PurchasePurposeContributionSchema = Schema.Struct({
  amount: Schema.Struct({
    amount: Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u)),
    currencyCode: PricingCurrencyCodeSchema,
  }),
  contributionFamily: Schema.Literals([
    'BASE_PRICE',
    'COMMERCIAL_FEE',
    'PRICING_DISCOUNT',
    'PROMOTION_ALLOCATION',
    'ZERO_FLOOR_ADJUSTMENT',
    'ROUNDING_ADJUSTMENT',
  ]),
  occurrenceId: PricingPurchaseDemandOccurrenceIdSchema,
});
export type PurchasePurposeContribution = typeof PurchasePurposeContributionSchema.Type;

export const PurchasePurposeTermsSchema = Schema.Struct({
  ...PricingProposedTermsSnapshotSchema.fields,
  /** The contributions of every published line, in the order of the lines. */
  contributions: Schema.Array(PurchasePurposeContributionSchema).check(Schema.isMaxLength(3000)),
  promotion: PurchasePurposePromotionStatementSchema,
}).check(
  Schema.makeFilter(({ promotion, result }) => {
    const cart =
      promotion.kind === 'APPLICATION_SET' ? promotion.voucherOutcomes.filter(({ slot }) => slot === 'CART') : [];
    return cart.length <= 1 &&
      cart.every(({ discount }) => discount === undefined || discount.currencyCode === result.currencyCode)
      ? undefined
      : 'The purchase has one Cart Voucher slot in the priced currency';
  }),
);
export type PurchasePurposeTerms = typeof PurchasePurposeTermsSchema.Type;

const issuedBase = {
  candidateDigest: PurchaseCandidateDigestSchema,
  operation: PurchasePurposeOperationSchema,
  purpose: PurchasePurposeSchema,
  subject: PurchasePurposePricingVerifiedSubjectSchema,
} as const;

/** A known refusal of a held Voucher choice by its owner, or Pricing's refusal to ask for one. */
export const PurchasePurposeVoucherRejectionSchema = Schema.Struct({
  reasonCode: Schema.Literals([
    'UNKNOWN_CODE',
    'INACTIVE_PROMOTION',
    'INELIGIBLE_CONTEXT',
    'MALFORMED_CHOICE',
    'INELIGIBLE_CHOICE',
    'CHOICES_NOT_ADMITTED',
  ]),
  retryable: Schema.Literal(false),
});

export const PurchasePurposePricingPricedSchema = Schema.Struct({
  ...issuedBase,
  evaluatedAt: PricingInstantSchema,
  /** The terms reference a consumer stores as evidence; it equals `terms.termsRef`. */
  evidenceRef: PricingPurchaseTermsRefSchema,
  status: Schema.Literal('PRICED'),
  terms: PurchasePurposeTermsSchema,
  /** Present exactly when the request stated previous terms. */
  termsChange: Schema.optionalKey(PricingProposedTermsComparisonSchema),
  validUntil: PricingInstantSchema,
}).check(
  Schema.makeFilter(({ evidenceRef, terms }) =>
    evidenceRef === terms.termsRef ? undefined : 'The evidence reference must be the reference of the issued terms',
  ),
);

/** The owner answered and states no price: a known class, never a zero and never a fallback. */
export const PurchasePurposePricingNotPricedSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  outcome: Schema.Literals([
    'NO_APPLICABLE_PRICE',
    'PRICING_CONFIGURATION_ERROR',
    'PRICING_CONFLICT',
    'PRICING_STALE',
    'PRICING_INDETERMINATE',
    // No owner states the monetary basis a Voucher needs for this purchase: a gap, not an outage, and not a confirmed absence.
    'PROMOTION_BASIS_MISSING',
  ]),
  retryable: Schema.Boolean,
  status: Schema.Literal('NOT_PRICED'),
  /** Present when the Promotion owner knowingly refused a held Voucher choice. */
  voucherRejection: Schema.optionalKey(PurchasePurposeVoucherRejectionSchema),
});

export const PurchasePurposePricingRejectedSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  reason: Schema.Literals([
    'CONTEXT_MISMATCH',
    'CONTEXT_NOT_AUTHORIZED',
    'ACTOR_MISMATCH',
    'REQUEST_OUTSIDE_TRUSTED_SCOPE',
    'CONTEXT_NOT_CURRENT_AT_OPERATION_TIME',
  ]),
  status: Schema.Literal('REJECTED'),
});

export const PurchasePurposePricingUnavailableSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  reason: Schema.Literals(['CONTEXT_OWNER_UNAVAILABLE', 'CONTEXT_UNVERIFIABLE', 'PROMOTION_UNVERIFIABLE']),
  retryable: Schema.Literal(true),
  status: Schema.Literal('UNAVAILABLE'),
});

export const PurchasePurposePricingResponseSchema = Schema.Union([
  PurchasePurposePricingPricedSchema,
  PurchasePurposePricingNotPricedSchema,
  PurchasePurposePricingRejectedSchema,
  PurchasePurposePricingUnavailableSchema,
]);
export type PurchasePurposePricingResponse = typeof PurchasePurposePricingResponseSchema.Type;

/** `CURRENT`: the candidate prices to exactly the stated terms, for the verified subject. */
export const PurchasePurposePricingVerificationCurrentSchema = Schema.Struct({
  ...issuedBase,
  evaluatedAt: PricingInstantSchema,
  /** Pricing's own classification of the change from the stated previous terms; present exactly when they were stated. */
  materialChange: Schema.optionalKey(PricingMaterialChangeClassificationSchema),
  status: Schema.Literal('CURRENT'),
  terms: PurchasePurposeTermsSchema,
  /** Pricing's own comparison with the stated previous terms; present exactly when they were stated. */
  termsChange: Schema.optionalKey(PricingProposedTermsComparisonSchema),
  validUntil: PricingInstantSchema,
});
/** `STALE`: the owner answers, and the terms now are others: the consumer must obtain the new ones. */
export const PurchasePurposePricingVerificationStaleSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  currentTermsRef: PricingPurchaseTermsRefSchema,
  status: Schema.Literal('STALE'),
});
/** `MISMATCH`: the owner can no longer price the candidate to any terms (and says which known class). */
export const PurchasePurposePricingVerificationNotPricedSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  outcome: PurchasePurposePricingNotPricedSchema.fields.outcome,
  retryable: Schema.Boolean,
  status: Schema.Literal('NOT_PRICED'),
});

export const PurchasePurposePricingVerificationResponseSchema = Schema.Union([
  PurchasePurposePricingVerificationCurrentSchema,
  PurchasePurposePricingVerificationStaleSchema,
  PurchasePurposePricingVerificationNotPricedSchema,
  PurchasePurposePricingRejectedSchema,
  PurchasePurposePricingUnavailableSchema,
]);
export type PurchasePurposePricingVerificationResponse = typeof PurchasePurposePricingVerificationResponseSchema.Type;
