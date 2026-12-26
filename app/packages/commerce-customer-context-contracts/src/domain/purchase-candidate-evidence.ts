import { PaymentTermRefSchema } from '@app/payment-term-catalog-contracts/resources/payment-term';
import { Schema } from 'effect';

import {
  PurchaseCandidateDigestSchema,
  PurchaseGuestEvidenceRefSchema,
  PurchasePrincipalIdSchema,
  PurchasePurposeContextRefSchema,
  PurchasePurposeContextRequestSchema,
  PurchasePurposeOperationSchema,
} from './purchase-purpose-context.ts';

const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);
const UUID_TEXT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * The owner-issued evidence of one resolution of a purchase candidate (E29 #1950, #1959, #1960, ADR-0041): the reference
 * prefix names the resolution it is the evidence of. The Payment Terms prefix also covers the Guest resolution.
 */
export const CANDIDATE_EVIDENCE_REF_PREFIXES = {
  CURRENCY: 'ccc:currency:',
  PAYMENT_TERMS: 'ccc:payment-terms:',
  QUANTITY: 'ccc:quantity:',
} as const;

export const CandidateEvidenceKindSchema = Schema.Literals(['QUANTITY', 'CURRENCY', 'PAYMENT_TERMS']);
export type CandidateEvidenceKind = typeof CandidateEvidenceKindSchema.Type;

export const QuantityEvidenceRefSchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^${CANDIDATE_EVIDENCE_REF_PREFIXES.QUANTITY}${UUID_TEXT}$`, 'u')),
);
export const CurrencyEvidenceRefSchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^${CANDIDATE_EVIDENCE_REF_PREFIXES.CURRENCY}${UUID_TEXT}$`, 'u')),
);
export const PaymentTermsEvidenceRefSchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^${CANDIDATE_EVIDENCE_REF_PREFIXES.PAYMENT_TERMS}${UUID_TEXT}$`, 'u')),
);

/** Opaque to every consumer: only Customer Context reads its own binding by the identifier the reference carries. */
export const QuantityEvidenceSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  evidenceRef: QuantityEvidenceRefSchema,
  operation: PurchasePurposeOperationSchema,
  validUntil: instant,
});
export const CurrencyEvidenceSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  evidenceRef: CurrencyEvidenceRefSchema,
  operation: PurchasePurposeOperationSchema,
  validUntil: instant,
});
export const PaymentTermsEvidenceSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  evidenceRef: PaymentTermsEvidenceRefSchema,
  operation: PurchasePurposeOperationSchema,
  validUntil: instant,
});
/** The shape every kind's evidence has; the reference prefix says which resolution it is the evidence of. */
export const CandidateEvidenceSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  evidenceRef: Schema.String,
  operation: PurchasePurposeOperationSchema,
  validUntil: instant,
});
export type CandidateEvidence = typeof CandidateEvidenceSchema.Type;
export type QuantityEvidence = typeof QuantityEvidenceSchema.Type;
export type CurrencyEvidence = typeof CurrencyEvidenceSchema.Type;
export type PaymentTermsEvidence = typeof PaymentTermsEvidenceSchema.Type;

/** Whom the evidence was issued to: the verified holder of the purchase-purpose context, by references only. */
export const CandidateEvidenceIssuedToSchema = Schema.Union([
  Schema.Struct({ guestEvidenceRef: PurchaseGuestEvidenceRefSchema, kind: Schema.Literal('GUEST') }),
  Schema.Struct({
    kind: Schema.Literal('RETAIL_PROFILE'),
    principalId: PurchasePrincipalIdSchema,
    profileRef: reference,
  }),
  Schema.Struct({
    counterpartyRef: reference,
    kind: Schema.Literal('COUNTERPARTY'),
    principalId: PurchasePrincipalIdSchema,
  }),
]);
export type CandidateEvidenceIssuedTo = typeof CandidateEvidenceIssuedToSchema.Type;

/** The candidate and context a registered consumer states: claims, never proofs. */
export const CandidatePurchaseContextSchema = Schema.Struct({
  claim: PurchasePurposeContextRequestSchema,
  contextRef: PurchasePurposeContextRefSchema,
});

/** What the Cart, acting for the storefront workload, states and asks: the reference, the candidate and the context. */
export const VerifyQuantityEvidenceRequestFields = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  evidenceRef: QuantityEvidenceRefSchema,
  purchaseContext: CandidatePurchaseContextSchema,
});
export const VerifyCurrencyEvidenceRequestFields = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  evidenceRef: CurrencyEvidenceRefSchema,
  purchaseContext: CandidatePurchaseContextSchema,
});
export const VerifyPaymentTermsEvidenceRequestFields = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  evidenceRef: PaymentTermsEvidenceRefSchema,
  purchaseContext: CandidatePurchaseContextSchema,
});

/**
 * `CURRENT` only when the reference was issued for exactly this candidate, operation and holder, is within its validity,
 * and the owner's own facts (rules, currency policy, payment terms) still decide as they did. `STALE` is evidence whose
 * facts changed or whose validity ended. `MISMATCH` is a reference of another candidate, context, operation or holder.
 * Anything the owner could not ask or verify is `UNAVAILABLE`; it is never stated CURRENT.
 */
/**
 * What the owner decided, stated again at the verification from its own Current facts (never from what the reference was
 * issued with): a verification answer is `CURRENT` only when this decision is the one the reference was bound to, so the
 * Cart reads the permission or the refusal from here and from nowhere else.
 */
const ExactPositiveQuantityTextSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isPattern(/^(?:[1-9]\d*(?:\.\d+)?|0\.0*[1-9]\d*)$/u),
);
const lineReference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());

/** Commerce Quantity: permitted with the resolved quantity of each group of lines, or refused with the owner's reason. */
export const QuantityEvidenceOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('PERMITTED', {
    /** One entry per group of lines the rules resolve together; `occurrences` name the candidate occurrences it covers. */
    lines: Schema.Array(
      Schema.Struct({
        normalizedQuantity: ExactPositiveQuantityTextSchema,
        occurrences: Schema.Array(lineReference).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
      }),
    ).check(Schema.isMaxLength(100)),
  }),
  Schema.TaggedStruct('REFUSED', {
    actualQuantity: ExactPositiveQuantityTextSchema,
    limit: ExactPositiveQuantityTextSchema,
    occurrences: Schema.Array(lineReference).check(Schema.isMaxLength(100)),
    reason: Schema.Literals([
      'NORMALIZATION_REQUIRED',
      'BELOW_MINIMUM',
      'ABOVE_MAXIMUM',
      'NOT_MULTIPLE',
      'PHYSICAL_NOT_MULTIPLE',
    ]),
  }),
]);
export type QuantityEvidenceOutcome = typeof QuantityEvidenceOutcomeSchema.Type;

/** Purchase Currency: evidence is issued only for a resolved currency, so the decision it can state again is that one. */
export const CurrencyEvidenceOutcomeSchema = Schema.TaggedStruct('PERMITTED', {
  currencyCode: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(3)),
});
export type CurrencyEvidenceOutcome = typeof CurrencyEvidenceOutcomeSchema.Type;

/** Payment Terms: evidence is issued only for a resolved term, which is the one it states again. */
export const PaymentTermsEvidenceOutcomeSchema = Schema.TaggedStruct('PERMITTED', {
  paymentTermRef: PaymentTermRefSchema,
});
export type PaymentTermsEvidenceOutcome = typeof PaymentTermsEvidenceOutcomeSchema.Type;

/** The decision each kind of evidence states again at its verification. */
export interface CandidateEvidenceOutcomes {
  readonly CURRENCY: CurrencyEvidenceOutcome;
  readonly PAYMENT_TERMS: PaymentTermsEvidenceOutcome;
  readonly QUANTITY: QuantityEvidenceOutcome;
}

const StaleSchema = Schema.Struct({ status: Schema.Literal('STALE') });
const MismatchSchema = Schema.Struct({
  reason: Schema.Literals(['CANDIDATE', 'CONTEXT', 'OPERATION', 'SUBJECT']),
  status: Schema.Literal('MISMATCH'),
});
const UnavailableSchema = Schema.Struct({ status: Schema.Literal('UNAVAILABLE') });

export const VerifyQuantityEvidenceResponseFields = Schema.Union([
  Schema.Struct({
    candidateDigest: PurchaseCandidateDigestSchema,
    evidenceRef: QuantityEvidenceRefSchema,
    issuedTo: CandidateEvidenceIssuedToSchema,
    kind: Schema.Literal('QUANTITY'),
    operation: PurchasePurposeOperationSchema,
    outcome: QuantityEvidenceOutcomeSchema,
    status: Schema.Literal('CURRENT'),
    validUntil: instant,
  }),
  StaleSchema,
  MismatchSchema,
  UnavailableSchema,
]);
export const VerifyCurrencyEvidenceResponseFields = Schema.Union([
  Schema.Struct({
    candidateDigest: PurchaseCandidateDigestSchema,
    evidenceRef: CurrencyEvidenceRefSchema,
    issuedTo: CandidateEvidenceIssuedToSchema,
    kind: Schema.Literal('CURRENCY'),
    operation: PurchasePurposeOperationSchema,
    outcome: CurrencyEvidenceOutcomeSchema,
    status: Schema.Literal('CURRENT'),
    validUntil: instant,
  }),
  StaleSchema,
  MismatchSchema,
  UnavailableSchema,
]);
export const VerifyPaymentTermsEvidenceResponseFields = Schema.Union([
  Schema.Struct({
    candidateDigest: PurchaseCandidateDigestSchema,
    evidenceRef: PaymentTermsEvidenceRefSchema,
    issuedTo: CandidateEvidenceIssuedToSchema,
    kind: Schema.Literal('PAYMENT_TERMS'),
    operation: PurchasePurposeOperationSchema,
    outcome: PaymentTermsEvidenceOutcomeSchema,
    status: Schema.Literal('CURRENT'),
    validUntil: instant,
  }),
  StaleSchema,
  MismatchSchema,
  UnavailableSchema,
]);

/** What a verification answers, whichever kind of evidence it is about. */
export const CandidateEvidenceVerdictSchema = Schema.Union([
  Schema.Struct({
    candidateDigest: PurchaseCandidateDigestSchema,
    evidenceRef: Schema.String,
    issuedTo: CandidateEvidenceIssuedToSchema,
    kind: CandidateEvidenceKindSchema,
    operation: PurchasePurposeOperationSchema,
    outcome: Schema.Union([
      QuantityEvidenceOutcomeSchema,
      CurrencyEvidenceOutcomeSchema,
      PaymentTermsEvidenceOutcomeSchema,
    ]),
    status: Schema.Literal('CURRENT'),
    validUntil: instant,
  }),
  StaleSchema,
  MismatchSchema,
  UnavailableSchema,
]);
export type CandidateEvidenceVerdict = typeof CandidateEvidenceVerdictSchema.Type;
