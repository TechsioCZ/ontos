/**
 * TAX's GROSS monetary basis of one purchase candidate, before any discount (#1957, #894, #1808, PO decision H4, E29).
 *
 * Pricing publishes NET only. For a customer shown GROSS (a Guest, a Retail customer, a B2B buyer who is not a VAT payer)
 * the merchandise benefit of a Voucher is computed on the GROSS value, and only TAX can state it: TAX verifies Pricing's
 * terms with Pricing, evaluates its own Tax on the NET lines Pricing published and adds the Tax of each line to it. The
 * answer carries an evidence reference bound to the candidate digest, the verified holder and a validity window, which
 * the D24 composition hands on. Promotion verifies that reference with TAX (never with the caller) before it takes a
 * GROSS amount as its basis. A NET amount is never relabelled GROSS: when the customer is shown NET, TAX says so and
 * states no GROSS basis.
 */
import {
  PricingPurchaseTermsRefSchema,
  PurchasePurposePricingVerifiedSubjectSchema,
} from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import {
  PricingExactDecimalSchema,
  PricingExactNonNegativeDecimalSchema,
  decimalSumEquals,
} from '@app/pricing-contracts/domain/exact-decimal';
import { PricingPurchaseDemandOccurrenceIdSchema } from '@app/pricing-contracts/pricing-decision';
import { PurchaseCandidateDigestSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { Schema } from 'effect';

import {
  PurchasePurposeTaxMissingFactSchema,
  PurchasePurposeTaxPricingNotCurrentSchema,
  PurchasePurposeTaxRejectedSchema,
  PurchasePurposeTaxRequestSchema,
  PurchasePurposeTaxUnavailableSchema,
  PurchasePurposeTaxUnsupportedSchema,
} from './purchase-purpose-tax-contracts.ts';

/** `tax:gross-basis:` and the digest of what TAX issued: the candidate, the holder, the lines and the validity. */
export const TAX_GROSS_BASIS_EVIDENCE_REF_PATTERN = /^tax:gross-basis:[0-9a-f]{64}$/u;
export const TaxGrossBasisEvidenceRefSchema = Schema.String.check(
  Schema.isPattern(TAX_GROSS_BASIS_EVIDENCE_REF_PATTERN),
);
export type TaxGrossBasisEvidenceRef = typeof TaxGrossBasisEvidenceRefSchema.Type;

/** How long TAX stands behind an issued GROSS basis. */
export const TAX_GROSS_BASIS_VALIDITY_SECONDS = 300;

/** The same first-hop request as the merchandise Tax: Pricing's terms and the exact purchase TAX binds to them. */
export const PurchasePurposeGrossBasisRequestSchema = PurchasePurposeTaxRequestSchema;
export type PurchasePurposeGrossBasisRequest = typeof PurchasePurposeGrossBasisRequestSchema.Type;

const instant = Schema.DateTimeUtcFromString;

/**
 * One original occurrence before any discount, as TAX states it: the published NET Pricing stated, the Tax TAX decided for
 * the Taxable Supply Units of that occurrence (the sum of their rounded published amounts, the amounts that sum to TAX's
 * purchase Tax total) and the GROSS amount, which is exactly their sum. A consumer converts a GROSS benefit to NET only
 * with these three numbers of the same line (#1957, #894, #1808).
 */
export const TaxGrossBasisLineSchema = Schema.Struct({
  amount: PricingExactDecimalSchema,
  netAmount: PricingExactNonNegativeDecimalSchema,
  occurrenceId: PricingPurchaseDemandOccurrenceIdSchema,
  taxAmount: PricingExactNonNegativeDecimalSchema,
}).check(
  Schema.makeFilter(({ amount, netAmount, taxAmount }) =>
    decimalSumEquals(amount, [netAmount, taxAmount]) ? undefined : 'A GROSS line is its NET plus its Tax, exactly',
  ),
);

const grossBasisFields = {
  candidateDigest: PurchaseCandidateDigestSchema,
  currencyCode: Schema.Literal('CZK'),
  /** `GROSS` when the Tax of the lines is added; `NO_TAX_ADDED` when the seller is no VAT payer (TAX decided, no Tax exists). */
  displayMode: Schema.Literals(['GROSS', 'NO_TAX_ADDED']),
  evidenceRef: TaxGrossBasisEvidenceRefSchema,
  /** The verified holder the basis is for; the consumer compares it with its own. */
  holder: PurchasePurposePricingVerifiedSubjectSchema,
  lines: Schema.Array(TaxGrossBasisLineSchema).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  observedAt: instant,
  pricingTermsRef: PricingPurchaseTermsRefSchema,
  validUntil: instant,
} as const;

/** What TAX stated about one candidate, as it keeps it and as every answer repeats it. */
export const TaxGrossBasisStatedSchema = Schema.Struct(grossBasisFields);
export type TaxGrossBasisStated = typeof TaxGrossBasisStatedSchema.Type;

export const PurchasePurposeGrossBasisIssuedSchema = Schema.Struct({
  ...grossBasisFields,
  status: Schema.Literal('GROSS_BASIS'),
});

/** The customer is shown NET (a B2B VAT payer): TAX states no GROSS basis and the NET Pricing published stays NET. */
export const PurchasePurposeGrossBasisNotGrossSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  displayMode: Schema.Literal('NET'),
  pricingTermsRef: PricingPurchaseTermsRefSchema,
  status: Schema.Literal('NET_BASIS_APPLIES'),
});

export const PurchasePurposeGrossBasisResponseSchema = Schema.Union([
  PurchasePurposeGrossBasisIssuedSchema,
  PurchasePurposeGrossBasisNotGrossSchema,
  PurchasePurposeTaxUnsupportedSchema,
  PurchasePurposeTaxUnavailableSchema,
  PurchasePurposeTaxMissingFactSchema,
  PurchasePurposeTaxPricingNotCurrentSchema,
  PurchasePurposeTaxRejectedSchema,
]);
export type PurchasePurposeGrossBasisResponse = typeof PurchasePurposeGrossBasisResponseSchema.Type;

/**
 * What a consumer that holds only the evidence asks TAX: the reference, the validity it was issued with, and the
 * candidate and holder it believes the reference is for. TAX answers from what it issued, never from the request.
 */
export const PurchasePurposeGrossBasisVerificationRequestSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  evidenceRef: TaxGrossBasisEvidenceRefSchema,
  holder: PurchasePurposePricingVerifiedSubjectSchema,
  validUntil: instant,
});
export type PurchasePurposeGrossBasisVerificationRequest =
  typeof PurchasePurposeGrossBasisVerificationRequestSchema.Type;

/**
 * `CURRENT`: TAX issued exactly this reference for exactly this candidate and holder and it is still valid at TAX's own
 * time. `NOT_CURRENT`: it is not (expired, never issued, or issued for another candidate or holder; the last two are
 * deliberately not told apart).
 */
export const PurchasePurposeGrossBasisVerificationResponseSchema = Schema.Union([
  Schema.Struct({ ...grossBasisFields, status: Schema.Literal('CURRENT') }),
  Schema.Struct({ reason: Schema.Literals(['EXPIRED', 'NOT_ISSUED_FOR_THIS']), status: Schema.Literal('NOT_CURRENT') }),
  Schema.Struct({ retryable: Schema.Literal(true), status: Schema.Literal('UNAVAILABLE') }),
  Schema.Struct({ reason: Schema.Literal('ACTOR_MISMATCH'), status: Schema.Literal('REJECTED') }),
]);
export type PurchasePurposeGrossBasisVerificationResponse =
  typeof PurchasePurposeGrossBasisVerificationResponseSchema.Type;
