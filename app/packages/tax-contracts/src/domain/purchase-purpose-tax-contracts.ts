/**
 * TAX's prospective merchandise Tax of one purchase candidate (#1958, #892, E29, ADR-0041 first hop).
 *
 * TAX never takes the published amounts of a request as facts: it verifies the Pricing terms by their reference with
 * Pricing, prices nothing itself, and evaluates Tax on exactly the published lines Pricing states. The customer display
 * mode (#2284) is TAX's answer too. Four answers stay apart: a verified zero, an unsupported case, an outage and a
 * missing fact. Shipping is not part of this answer: an unknown Delivery Offer is neither zero nor a blocker.
 */
import {
  PricingPurchaseTermsRefSchema,
  PurchasePurposePricingVerificationRequestSchema,
  PurchasePurposePricingVerifiedSubjectSchema,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { PurchaseCandidateDigestSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { Schema } from 'effect';

import { TaxEvaluationRequestSchema } from './tax-evaluation-contracts.ts';
import {
  CustomerSafeSellerNotVatPayerSchema,
  CustomerSafeTaxAmountSchema,
} from './tax-kernel/customer-safe-tax-projection.ts';

/** `tax:merchandise:` and the digest of what TAX decided: the same decision states the same reference. */
export const TAX_MERCHANDISE_EVIDENCE_REF_PATTERN = /^tax:merchandise:[0-9a-f]{64}$/u;
export const TaxMerchandiseEvidenceRefSchema = Schema.String.check(
  Schema.isPattern(TAX_MERCHANDISE_EVIDENCE_REF_PATTERN),
);

/**
 * What TAX is told besides the Pricing terms: the exact purchase it binds to those terms and how the Tax is to be shown.
 * Everything else TAX needs it takes itself from its owners (#892, #1958, PO decisions D-A..D-D of E29): the Catalog tax
 * category of every selection, the seller's place, the Launch eligibility, the time and the Seller VAT Regime. There is
 * deliberately no field for any of them, so a caller cannot state them (Effect `Struct` decoding drops an excess key). The
 * Delivery Destination and the Invoice Recipient are not material to this preview; the final Tax is decided again at
 * commitment. The buyer's VAT status is a fact of the Counterparty that no owner states to TAX yet.
 */
export const PurchasePurposeTaxInputSchema = Schema.Struct({
  decompositionNeed: TaxEvaluationRequestSchema.fields.decompositionNeed,
  /** The exact purchase TAX binds to; TAX checks it against the Pricing terms it verified, it takes no amount from it. */
  purchase: TaxEvaluationRequestSchema.fields.purchase,
});
export type PurchasePurposeTaxInput = typeof PurchasePurposeTaxInputSchema.Type;

export const PurchasePurposeTaxRequestSchema = Schema.Struct({
  pricing: PurchasePurposePricingVerificationRequestSchema,
  tax: PurchasePurposeTaxInputSchema,
});
export type PurchasePurposeTaxRequest = typeof PurchasePurposeTaxRequestSchema.Type;

export const PurchasePurposeTaxVerificationRequestSchema = Schema.Struct({
  evidenceRef: TaxMerchandiseEvidenceRefSchema,
  pricing: PurchasePurposePricingVerificationRequestSchema,
  tax: PurchasePurposeTaxInputSchema,
});
export type PurchasePurposeTaxVerificationRequest = typeof PurchasePurposeTaxVerificationRequestSchema.Type;

/** How the customer is shown the merchandise: with VAT, without VAT or, for a non-payer seller, the final prices. */
export const PurchasePurposeDisplayModeSchema = Schema.Literals(['GROSS', 'NET', 'NO_TAX_ADDED']);
export type PurchasePurposeDisplayMode = typeof PurchasePurposeDisplayModeSchema.Type;

/** Where the foreign evidence of the evaluation came from, per family; only `OWNER_VERIFIED` is verified evidence. */
const EvidenceOriginSchema = Schema.Literals(['OWNER_VERIFIED', 'CALLER_SUPPLIED_UNVERIFIED']);
export const PurchasePurposeEvidenceOriginsSchema = Schema.Struct({
  catalog: EvidenceOriginSchema,
  eligibility: EvidenceOriginSchema,
  pricing: EvidenceOriginSchema,
  sellerPlace: EvidenceOriginSchema,
});

const answerBase = {
  candidateDigest: PurchaseCandidateDigestSchema,
  pricingTermsRef: PricingPurchaseTermsRefSchema,
} as const;

/** The published pre-Tax total of the Pricing terms TAX verified, and the Tax TAX decided for exactly those lines. */
export const PurchasePurposeTaxedSchema = Schema.Struct({
  ...answerBase,
  displayMode: PurchasePurposeDisplayModeSchema,
  evidenceOrigins: PurchasePurposeEvidenceOriginsSchema,
  evidenceRef: TaxMerchandiseEvidenceRefSchema,
  /** The verified Pricing subject; the consumer compares it with its own first-hop actor. */
  subject: PurchasePurposePricingVerifiedSubjectSchema,
  /** The customer-safe Tax with the amount per Taxable Supply Unit when the caller asked for it. */
  tax: Schema.Union([CustomerSafeTaxAmountSchema, CustomerSafeSellerNotVatPayerSchema]),
  /** True only when TAX itself decided the Tax is zero; a missing amount is never a zero. */
  verifiedZero: Schema.Boolean,
  /** True only when every foreign evidence family is owner-verified (#1958); readiness requires it. */
  status: Schema.Literal('TAXED'),
  verifiedForReadiness: Schema.Boolean,
});

export const PurchasePurposeTaxUnsupportedSchema = Schema.Struct({
  ...answerBase,
  status: Schema.Literal('UNSUPPORTED'),
});

/**
 * An owner could not answer: Pricing for the terms, Catalog for the tax category, Core for the seller's place, TAX for its
 * own state. Retry changes it; it is never a zero.
 */
export const PurchasePurposeTaxUnavailableSchema = Schema.Struct({
  ...answerBase,
  retryable: Schema.Literal(true),
  source: Schema.Literals(['PRICING', 'CATALOG', 'SELLER_PLACE', 'TAX_STATE']),
  status: Schema.Literal('UNAVAILABLE'),
});

/** A fact TAX needs is not established, named so the customer can be told what to complete or who must fix it. */
export const PurchasePurposeTaxMissingFactSchema = Schema.Struct({
  ...answerBase,
  fact: Schema.Literals([
    'BUYER_VAT_STATUS',
    'SELLER_VAT_REGIME',
    'SELLER_PLACE',
    'TAX_RULE',
    'CATALOG_TAX_CLASSIFICATION',
    'TAX_ELIGIBILITY_EVIDENCE',
    'REQUIRED_INPUT',
  ]),
  status: Schema.Literal('MISSING_FACT'),
});

/** Pricing does not stand behind the terms: they are stale, not for this candidate or the context is refused. */
export const PurchasePurposeTaxPricingNotCurrentSchema = Schema.Struct({
  ...answerBase,
  reason: Schema.Literals(['STALE', 'NOT_PRICED', 'REFUSED']),
  status: Schema.Literal('PRICING_NOT_CURRENT'),
});

export const PurchasePurposeTaxRejectedSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  reason: Schema.Literals(['REQUEST_NOT_BOUND_TO_ONE_PURCHASE', 'NOT_VISIBLE_IN_SCOPE', 'ACTOR_MISMATCH']),
  status: Schema.Literal('REJECTED'),
});

export const PurchasePurposeTaxResponseSchema = Schema.Union([
  PurchasePurposeTaxedSchema,
  PurchasePurposeTaxUnsupportedSchema,
  PurchasePurposeTaxUnavailableSchema,
  PurchasePurposeTaxMissingFactSchema,
  PurchasePurposeTaxPricingNotCurrentSchema,
  PurchasePurposeTaxRejectedSchema,
]);
export type PurchasePurposeTaxResponse = typeof PurchasePurposeTaxResponseSchema.Type;

/** `CURRENT`: TAX decides the very same merchandise Tax again; `STALE`: it decides another, stated by its reference. */
export const PurchasePurposeTaxVerificationResponseSchema = Schema.Union([
  Schema.Struct({ ...PurchasePurposeTaxedSchema.fields, status: Schema.Literal('CURRENT') }),
  Schema.Struct({
    ...answerBase,
    currentEvidenceRef: TaxMerchandiseEvidenceRefSchema,
    status: Schema.Literal('STALE'),
  }),
  PurchasePurposeTaxUnsupportedSchema,
  PurchasePurposeTaxUnavailableSchema,
  PurchasePurposeTaxMissingFactSchema,
  PurchasePurposeTaxPricingNotCurrentSchema,
  PurchasePurposeTaxRejectedSchema,
]);
export type PurchasePurposeTaxVerificationResponse = typeof PurchasePurposeTaxVerificationResponseSchema.Type;
