/**
 * The candidate-bound Assortment PURCHASE evidence of the Cart purchase composition (E29 #1952, #1953, ADR-0041).
 *
 * D24 asks Assortment, as its own first hop, whether one exact Selection may be purchased for the purchasing context it
 * holds, and Assortment answers with an opaque `evidenceRef` bound to the candidate digest and the verified context.
 * The Cart and Availability later verify that reference with Assortment as registered workloads; they never relay a
 * customer onward. A reference states for whom, which exact Selection, which purpose and what outcome, and carries no
 * quantity, no amount and no purchasing profile data.
 */
import {
  PurchaseCandidateDigestSchema,
  PurchasePurposeContextRefSchema,
  PurchasePurposeContextRequestSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { Schema } from 'effect';

import { AssortmentCatalogSelectionSchema, AssortmentSetPurchaseCompositionSchema } from './catalog-selection.ts';

const UUID_TEXT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());

export const PURCHASE_EVIDENCE_REF_PREFIX = 'assortment:purchase:';

/** Opaque to every consumer; the owner reads its binding by the identifier it carries. */
export const AssortmentPurchaseEvidenceRefSchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^${PURCHASE_EVIDENCE_REF_PREFIX}${UUID_TEXT}$`, 'u')),
);

/** The purchasing subject of an issued decision, by references only. */
export const AssortmentPurchaseEvidenceSubjectSchema = Schema.Union([
  Schema.Struct({ guestEvidenceRef: reference, kind: Schema.Literal('GUEST') }),
  Schema.Struct({ kind: Schema.Literal('RETAIL_PROFILE'), profileRef: reference }),
  Schema.Struct({ counterpartyRef: reference, kind: Schema.Literal('COUNTERPARTY') }),
]);
export type AssortmentPurchaseEvidenceSubject = typeof AssortmentPurchaseEvidenceSubjectSchema.Type;

/** Whom an evidence was issued to: the Principal of the first hop, or the Guest by continuity evidence. */
const PurchaseEvidencePrincipalIdSchema = reference.pipe(
  Schema.brand('AssortmentPurchaseEvidencePrincipalId'),
  Schema.decodeTo(Schema.String),
);

export const AssortmentPurchaseEvidenceIssuedToSchema = Schema.Union([
  Schema.Struct({ guestEvidenceRef: reference, kind: Schema.Literal('GUEST') }),
  Schema.Struct({ kind: Schema.Literal('PRINCIPAL'), principalId: PurchaseEvidencePrincipalIdSchema }),
]);
export type AssortmentPurchaseEvidenceIssuedTo = typeof AssortmentPurchaseEvidenceIssuedToSchema.Type;

const InstantSchema = Schema.DateTimeUtcFromString;
const OutcomeSchema = Schema.Literals(['ELIGIBLE', 'INELIGIBLE']);

/** What D24 states and asks: the claim and sealed reference of its purchase-purpose context and one exact Selection. */
export const PurchaseEligibilityIssueRequestSchema = Schema.Struct({
  claim: PurchasePurposeContextRequestSchema,
  contextRef: PurchasePurposeContextRefSchema,
  selection: AssortmentCatalogSelectionSchema,
  setComposition: Schema.optionalKey(AssortmentSetPurchaseCompositionSchema),
});
export type IssuePurchaseEligibilityRequest = typeof PurchaseEligibilityIssueRequestSchema.Type;

/**
 * `ANSWERED` carries a known outcome, a known refusal included: `INELIGIBLE` is not an outage. `INDETERMINATE` is the
 * owner's statement that it cannot decide (missing rule, conflicting rules, incomplete set, an owner it could not ask).
 * `REJECTED` is a context the owner of purchasing contexts refused; `UNAVAILABLE` is an owner that cannot answer now.
 */
export const PurchaseEligibilityIssueResponseSchema = Schema.Union([
  Schema.Struct({
    candidateDigest: PurchaseCandidateDigestSchema,
    evidenceRef: AssortmentPurchaseEvidenceRefSchema,
    outcome: OutcomeSchema,
    purpose: Schema.Literal('PURCHASE'),
    status: Schema.Literal('ANSWERED'),
    validUntil: InstantSchema,
  }),
  Schema.Struct({ status: Schema.Literal('INDETERMINATE') }),
  Schema.Struct({
    reason: Schema.Literals(['CONTEXT_MISMATCH', 'CONTEXT_NOT_AUTHORIZED']),
    status: Schema.Literal('REJECTED'),
  }),
  Schema.Struct({ status: Schema.Literal('UNAVAILABLE') }),
]);
export type IssuePurchaseEligibilityResponse = typeof PurchaseEligibilityIssueResponseSchema.Type;

/** What a registered workload states and asks: the reference, the candidate and the context it acts for. */
export const PurchaseEvidenceVerifyRequestSchema = Schema.Struct({
  candidateDigest: PurchaseCandidateDigestSchema,
  claim: PurchasePurposeContextRequestSchema,
  contextRef: PurchasePurposeContextRefSchema,
  evidenceRef: AssortmentPurchaseEvidenceRefSchema,
});
export type VerifyPurchaseEvidenceRequest = typeof PurchaseEvidenceVerifyRequestSchema.Type;

/**
 * `CURRENT` only when the reference was issued for exactly this candidate and context subject, is within its validity
 * and every proof it rests on holds now. `STALE` is a decision whose proofs changed or whose validity ended. `MISMATCH`
 * is a reference of another candidate, subject or operation. Anything the owner could not ask is `UNAVAILABLE`.
 */
export const PurchaseEvidenceVerifyResponseSchema = Schema.Union([
  Schema.Struct({
    candidateDigest: PurchaseCandidateDigestSchema,
    decidedAt: InstantSchema,
    evidenceRef: AssortmentPurchaseEvidenceRefSchema,
    issuedTo: AssortmentPurchaseEvidenceIssuedToSchema,
    outcome: OutcomeSchema,
    purpose: Schema.Literal('PURCHASE'),
    selection: AssortmentCatalogSelectionSchema,
    sourceRevisionRefs: Schema.Array(reference).check(Schema.isMinLength(1)),
    status: Schema.Literal('CURRENT'),
    subject: AssortmentPurchaseEvidenceSubjectSchema,
    validUntil: InstantSchema,
  }),
  Schema.Struct({ status: Schema.Literal('STALE') }),
  Schema.Struct({
    reason: Schema.Literals(['CANDIDATE', 'CONTEXT', 'OPERATION', 'SUBJECT']),
    status: Schema.Literal('MISMATCH'),
  }),
  Schema.Struct({ status: Schema.Literal('UNAVAILABLE') }),
]);
export type VerifyPurchaseEvidenceResponse = typeof PurchaseEvidenceVerifyResponseSchema.Type;
