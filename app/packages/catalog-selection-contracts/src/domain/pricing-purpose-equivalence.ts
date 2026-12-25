import { Schema } from 'effect';

import {
  CATALOG_PRICING_QUESTIONS_MAXIMUM,
  CatalogQuantityBasisSchema,
  CatalogQuantityHandoffReadySchema,
} from './catalog-quantity-handoff.ts';
import { CatalogResourceRefSchema, CatalogRevisionInstantSchema } from './catalog-resource-reference.ts';
import { CatalogSelectionSchema } from './catalog-selection.ts';

const stableReference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
const reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed());
const occurrenceId = stableReference.pipe(
  Schema.brand('CatalogPricingPurposeEquivalenceOccurrenceId'),
  Schema.decodeTo(Schema.String),
);
const assessmentId = stableReference.pipe(
  Schema.brand('CatalogPricingPurposeEquivalenceAssessmentId'),
  Schema.decodeTo(Schema.String),
);
const sameResourceRef = Schema.toEquivalence(CatalogResourceRefSchema);
const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const sameQuantityBasis = Schema.toEquivalence(CatalogQuantityBasisSchema);

export const CatalogPricingPurposeEquivalenceRequestMemberSchema = Schema.Struct({
  handoff: CatalogQuantityHandoffReadySchema,
  occurrenceId,
}).check(
  Schema.makeFilter(({ handoff }) =>
    handoff.evidence.purpose === 'PRICING'
      ? undefined
      : 'Pricing-purpose equivalence accepts only PRICING Quantity handoffs',
  ),
);
export type CatalogPricingPurposeEquivalenceRequestMember =
  typeof CatalogPricingPurposeEquivalenceRequestMemberSchema.Type;

/** Whether some selections mean the same as one anchor selection of the same Product. */
export const PricingPurposeEquivalenceQuestionSchema = Schema.Struct({
  anchorSelection: CatalogSelectionSchema,
  effectiveAt: CatalogRevisionInstantSchema,
  members: Schema.Array(CatalogPricingPurposeEquivalenceRequestMemberSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
  ),
}).check(
  Schema.makeFilter(({ anchorSelection, members }) =>
    members.every(({ handoff }) => sameResourceRef(handoff.selection.productRef, anchorSelection.productRef))
      ? undefined
      : 'Pricing-purpose equivalence must stay inside one authorized Catalog Product',
  ),
  Schema.makeFilter(({ members }) =>
    new Set(members.map(({ occurrenceId: memberOccurrenceId }) => memberOccurrenceId)).size === members.length
      ? undefined
      : 'Pricing-purpose equivalence requires distinct occurrence identities',
  ),
  Schema.makeFilter(({ effectiveAt, members }) =>
    members.every(
      ({ handoff }) =>
        handoff.evidence.assessedAt <= effectiveAt &&
        (handoff.evidence.validUntil === undefined || effectiveAt < handoff.evidence.validUntil),
    )
      ? undefined
      : 'Supplied Quantity handoffs must cover the requested effective time',
  ),
);

export type PricingPurposeEquivalenceQuestion = typeof PricingPurposeEquivalenceQuestionSchema.Type;

/** How many members one read revalidates, whatever the number of questions they belong to. */
const PRICING_PURPOSE_EQUIVALENCE_MEMBERS_MAXIMUM = 500;

export const PricingPurposeEquivalenceRequestSchema = Schema.Struct({
  questions: Schema.Array(PricingPurposeEquivalenceQuestionSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CATALOG_PRICING_QUESTIONS_MAXIMUM),
    Schema.makeFilter((questions) =>
      questions.reduce((total, { members }) => total + members.length, 0) <= PRICING_PURPOSE_EQUIVALENCE_MEMBERS_MAXIMUM
        ? undefined
        : 'One Pricing-purpose equivalence read revalidates at most 500 members',
    ),
  ),
});

export const CatalogPricingPurposeEquivalenceAssessmentSchema = Schema.Union([
  Schema.Struct({ handoff: CatalogQuantityHandoffReadySchema, role: Schema.Literal('ANCHOR') }),
  Schema.Struct({
    handoff: CatalogQuantityHandoffReadySchema,
    occurrenceId,
    role: Schema.Literal('MEMBER'),
  }),
]);
export type CatalogPricingPurposeEquivalenceAssessment = typeof CatalogPricingPurposeEquivalenceAssessmentSchema.Type;

export const CatalogPricingPurposeEquivalenceCurrentnessSchema = Schema.Struct({
  effectiveAt: CatalogRevisionInstantSchema,
  observedAt: CatalogRevisionInstantSchema,
  status: Schema.Literals(['CURRENT', 'CONFLICT', 'STALE', 'UNVERIFIABLE']),
  validThrough: Schema.optionalKey(CatalogRevisionInstantSchema),
}).check(
  Schema.makeFilter(({ effectiveAt, observedAt, status, validThrough }) => {
    if (observedAt < effectiveAt) {
      return 'Owner observation must not predate the requested effective time';
    }
    return status !== 'CURRENT' || (validThrough !== undefined && effectiveAt < validThrough)
      ? undefined
      : 'Current equivalence requires a finite validity boundary after effectiveAt';
  }),
);
export const CatalogPricingPurposeEquivalenceFailureCurrentnessSchema = Schema.Union([
  CatalogPricingPurposeEquivalenceCurrentnessSchema,
  Schema.Struct({
    effectiveAt: CatalogRevisionInstantSchema,
    status: Schema.Literals(['STALE', 'UNVERIFIABLE']),
  }),
]);

export const CatalogPricingPurposeEquivalenceEvidenceSchema = Schema.Struct({
  anchorSelection: CatalogSelectionSchema,
  assessmentId,
  effectiveAt: CatalogRevisionInstantSchema,
  members: Schema.Array(Schema.Struct({ occurrenceId, selection: CatalogSelectionSchema })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
  ),
  observedAt: CatalogRevisionInstantSchema,
  ownerModuleId: Schema.Literal('commerce.catalog'),
  ownerRevision: stableReference,
  purpose: Schema.Literal('PRICING'),
  status: Schema.Literal('CONFIRMED'),
  validThrough: CatalogRevisionInstantSchema,
}).check(
  Schema.makeFilter(({ effectiveAt, observedAt, validThrough }) => {
    if (observedAt < effectiveAt) {
      return 'Catalog Pricing-purpose equivalence observation must not predate its effective time';
    }
    return effectiveAt < validThrough
      ? undefined
      : 'Catalog Pricing-purpose equivalence requires a non-empty currentness interval';
  }),
);

export const CatalogPricingPurposeEquivalenceGenerationSchema = stableReference.pipe(
  Schema.brand('CatalogPricingPurposeEquivalenceGeneration'),
  Schema.decodeTo(Schema.String),
);

const CatalogPricingPurposeEquivalencePredicateTargetSchema = Schema.Struct({
  quantityBasis: CatalogQuantityBasisSchema,
  requestedQuantity: CatalogQuantityHandoffReadySchema.fields.quantity.fields.requested,
  selection: CatalogSelectionSchema,
});

export const CatalogPricingPurposeEquivalencePredicateSchema = Schema.Struct({
  anchor: CatalogPricingPurposeEquivalencePredicateTargetSchema,
  effectiveAt: CatalogRevisionInstantSchema,
  members: Schema.Array(
    Schema.Struct({
      ...CatalogPricingPurposeEquivalencePredicateTargetSchema.fields,
      occurrenceId,
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  purpose: Schema.Literal('PRICING'),
});

export const CatalogPricingPurposeEquivalenceCurrentnessEvidenceSchema = Schema.Struct({
  effectiveAt: CatalogRevisionInstantSchema,
  generation: CatalogPricingPurposeEquivalenceGenerationSchema,
  observedAt: CatalogRevisionInstantSchema,
  predicateRef: stableReference,
  revalidatedAt: CatalogRevisionInstantSchema,
  validThrough: CatalogRevisionInstantSchema,
  verificationMode: Schema.Literal('OWNER_CURRENT_QUANTITY_REVALIDATED'),
}).check(
  Schema.makeFilter(({ effectiveAt, observedAt, revalidatedAt, validThrough }) =>
    effectiveAt <= observedAt && observedAt <= revalidatedAt && revalidatedAt < validThrough
      ? undefined
      : 'Catalog equivalence Currentness must preserve evaluation, owner observation, revalidation, and validity order',
  ),
);

export const CatalogPricingPurposeEquivalenceVerificationReceiptSchema = Schema.Struct({
  generation: CatalogPricingPurposeEquivalenceGenerationSchema,
  issuedAt: CatalogRevisionInstantSchema,
  ownerModuleId: Schema.Literal('commerce.catalog'),
  ownerRevision: stableReference,
  predicate: CatalogPricingPurposeEquivalencePredicateSchema,
  predicateRef: stableReference,
  verificationRef: stableReference,
});

const observedFailureFields = {
  assessments: Schema.Array(CatalogPricingPurposeEquivalenceAssessmentSchema),
  currentness: CatalogPricingPurposeEquivalenceFailureCurrentnessSchema,
  evidenceRef: Schema.optionalKey(stableReference),
  reason,
};

export const PricingPurposeEquivalenceAnswerSchema = Schema.Union([
  Schema.Struct({
    assessments: Schema.Array(CatalogPricingPurposeEquivalenceAssessmentSchema).check(Schema.isMinLength(2)),
    currentness: CatalogPricingPurposeEquivalenceCurrentnessSchema,
    currentnessEvidence: CatalogPricingPurposeEquivalenceCurrentnessEvidenceSchema,
    evidence: CatalogPricingPurposeEquivalenceEvidenceSchema,
    generation: CatalogPricingPurposeEquivalenceGenerationSchema,
    outcome: Schema.Literal('CATALOG_EQUIVALENCE_CONFIRMED'),
    verificationReceipt: CatalogPricingPurposeEquivalenceVerificationReceiptSchema,
  }).check(
    Schema.makeFilter(
      ({ assessments, currentness, currentnessEvidence, evidence, generation, verificationReceipt }) => {
        const [anchor, ...members] = assessments;
        const invalid =
          anchor?.role !== 'ANCHOR' ||
          currentness.status !== 'CURRENT' ||
          currentness.effectiveAt !== currentnessEvidence.effectiveAt ||
          currentness.observedAt !== currentnessEvidence.observedAt ||
          currentness.validThrough !== currentnessEvidence.validThrough ||
          currentnessEvidence.observedAt !== currentnessEvidence.revalidatedAt ||
          currentnessEvidence.generation !== generation ||
          currentnessEvidence.predicateRef !== verificationReceipt.predicateRef ||
          evidence.effectiveAt !== currentnessEvidence.effectiveAt ||
          evidence.observedAt !== currentnessEvidence.observedAt ||
          evidence.validThrough !== currentnessEvidence.validThrough ||
          !sameSelection(verificationReceipt.predicate.anchor.selection, anchor.handoff.selection) ||
          !sameQuantityBasis(verificationReceipt.predicate.anchor.quantityBasis, anchor.handoff.quantityBasis) ||
          verificationReceipt.predicate.anchor.requestedQuantity !== anchor.handoff.quantity.requested ||
          verificationReceipt.predicate.members.length !== members.length;
        return invalid
          ? 'Catalog equivalence verification must bind one owner generation, Current interval, and exact anchor predicate'
          : undefined;
      },
    ),
    Schema.makeFilter(({ currentnessEvidence, evidence, generation, verificationReceipt }) =>
      evidence.ownerRevision === verificationReceipt.ownerRevision &&
      verificationReceipt.generation === generation &&
      verificationReceipt.issuedAt === currentnessEvidence.revalidatedAt &&
      verificationReceipt.predicate.effectiveAt === evidence.effectiveAt
        ? undefined
        : 'Catalog equivalence verification receipt must bind the issued owner revision and revalidation',
    ),
    Schema.makeFilter(({ assessments, verificationReceipt }) => {
      const members = assessments.slice(1);
      return verificationReceipt.predicate.members.every((predicateMember, index) => {
        const assessment = members[index];
        return (
          assessment?.role === 'MEMBER' &&
          predicateMember.occurrenceId === assessment.occurrenceId &&
          predicateMember.requestedQuantity === assessment.handoff.quantity.requested &&
          sameSelection(predicateMember.selection, assessment.handoff.selection) &&
          sameQuantityBasis(predicateMember.quantityBasis, assessment.handoff.quantityBasis)
        );
      })
        ? undefined
        : 'Catalog equivalence verification predicate must bind every exact member and Quantity basis';
    }),
  ),
  Schema.Struct({
    ...observedFailureFields,
    outcome: Schema.Literal('CATALOG_EQUIVALENCE_NON_EQUIVALENT'),
  }),
  Schema.Struct({ ...observedFailureFields, outcome: Schema.Literal('CATALOG_EQUIVALENCE_CONFLICT') }),
  Schema.Struct({ ...observedFailureFields, outcome: Schema.Literal('CATALOG_EQUIVALENCE_STALE') }),
  Schema.Struct({ ...observedFailureFields, outcome: Schema.Literal('CATALOG_EQUIVALENCE_UNVERIFIABLE') }),
  Schema.Struct({
    currentness: Schema.Struct({
      effectiveAt: CatalogRevisionInstantSchema,
      status: Schema.Literal('UNAVAILABLE'),
    }),
    outcome: Schema.Literal('CATALOG_EQUIVALENCE_UNAVAILABLE'),
    reason,
    retryable: Schema.Boolean,
  }),
]);

export type PricingPurposeEquivalenceAnswer = typeof PricingPurposeEquivalenceAnswerSchema.Type;

export const PricingPurposeEquivalenceResponseSchema = Schema.Struct({
  /** One answer per question, in the order asked. A question Catalog refuses says nothing about the others. */
  answers: Schema.Array(
    Schema.Union([
      ...PricingPurposeEquivalenceAnswerSchema.members,
      /** The anchor is no Product of the trusted Tenant. */
      Schema.Struct({ outcome: Schema.Literal('NOT_FOUND') }),
    ]),
  ),
});
