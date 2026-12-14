import { LegalEntityRefSchema } from '@app/core-runtime/resources/legal-entity';
import { Brand, Schema } from 'effect';

import { DuplicateCandidateCaseRefSchema } from '../resources/duplicate-candidate-case.ts';
import { PartyMatchDecisionRefSchema } from '../resources/party-match-decision.ts';
import { PartyRefSchema } from '../resources/party.ts';
import type { PartyRef } from '../resources/party.ts';
import { AresAppliedEvidenceSchema } from './ares-application.ts';
import { OfficialIdentifierInputSchema } from './identifier-contracts.ts';

export const PartyTypeSchema = Schema.Literals(['PERSON', 'ORGANIZATION', 'UNRESOLVED']);
export type PartyType = typeof PartyTypeSchema.Type;
export const isPartyTypeEnrichment = (current: PartyType, requested: PartyType): boolean =>
  current === requested || (current === 'UNRESOLVED' && requested !== 'UNRESOLVED');
export const IsoTimestampSchema = Schema.DateTimeUtcFromString;
export const PartyIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('PartyId'));
export type PartyId = typeof PartyIdSchema.Type;
const PartySubjectKeySchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
  Schema.brand('PartySubjectKey'),
);
export type PartySubjectKey = typeof PartySubjectKeySchema.Type;
export const partyIdFromString = Brand.nominal<PartyId>();
export const partySubjectKeyFromString = Brand.nominal<PartySubjectKey>();
export const PartyDisplayNameSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));

export const derivePartyDisplayName = (input: {
  readonly partyType: PartyType;
  readonly firstName?: string | null;
  readonly lastName?: string | null;
  readonly businessName?: string | null;
}): string | null => {
  if (input.partyType === 'ORGANIZATION') {
    return input.businessName ?? null;
  }
  if (input.partyType === 'UNRESOLVED' && input.businessName !== undefined && input.businessName !== null) {
    return input.businessName;
  }
  return [input.firstName, input.lastName].filter((part) => part !== undefined && part !== null).join(' ') || null;
};
const ProvenanceSchema = Schema.Struct({
  externalEvidence: Schema.optionalKey(AresAppliedEvidenceSchema),
  method: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  source: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});

/** Evidence is an explicit attestation accepted by the authenticated owner Action. References
 * locate supporting material; their spelling and a claimed provider label confer no authority.
 * Provider-only and managed Legal Entity inputs are not supported attestation sources. */
export const PartyActorAttestationSchema = Schema.Struct({
  basis: Schema.Literals(['DIRECT_INTERACTION', 'REVIEWED_DOCUMENT']),
  evidenceRef: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  // This explicit owner-accepted attestation binds a Guest purchase to the same subject;
  // contact verification and reference spelling never establish this binding.
  guestBinding: Schema.optionalKey(
    Schema.Struct({
      correlationRoot: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      legalEntityRef: LegalEntityRefSchema,
    }),
  ),
  kind: Schema.Literal('ACTOR_ATTESTATION'),
  observedSubject: Schema.Literals([
    'PERSON',
    'ORGANIZATION',
    'CONCRETE_SUBJECT',
    'TECHNICAL_RECORD',
    'MANAGED_LEGAL_ENTITY',
  ]),
  statement: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  subjectKey: PartySubjectKeySchema,
});
const concreteSubject = Schema.Literals(['PERSON', 'ORGANIZATION', 'CONCRETE_SUBJECT']);
const sourceIdentifier = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const declaredSubject = {
  // Only the actor-attestation variant can carry Guest authority. Reject a forged
  // binding at decoding instead of silently dropping it as an excess property.
  guestBinding: Schema.optionalKey(Schema.Never),
  observedSubject: concreteSubject,
  statement: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  subjectKey: PartySubjectKeySchema,
};

const ManualDeclarationSchema = Schema.Struct({
  ...declaredSubject,
  basis: Schema.optionalKey(Schema.Never),
  evidenceRef: Schema.optionalKey(Schema.Never),
  kind: Schema.Literal('MANUAL_DECLARATION'),
  subjectKey: Schema.optionalKey(PartySubjectKeySchema),
});

export const PartyClientSourceIdentitySchema = Schema.Struct({
  issuer: sourceIdentifier,
  namespace: sourceIdentifier,
  recordType: sourceIdentifier,
  routeRef: sourceIdentifier,
});

/** Qualified source locator only. Current source and Privacy authority are checked by the owner. */
export const PartyClientSourceReferenceSchema = Schema.Struct({
  source: PartyClientSourceIdentitySchema,
  recordId: sourceIdentifier,
  occurrenceId: sourceIdentifier,
});
export const PartyClientSourceReceiptReferenceSchema = Schema.Struct({
  ...PartyClientSourceReferenceSchema.fields,
  sourceObservedAt: Schema.optionalKey(IsoTimestampSchema),
});

const ClientSourceAssertionSchema = Schema.Struct({
  ...declaredSubject,
  basis: Schema.optionalKey(Schema.Never),
  kind: Schema.Literal('CLIENT_SOURCE_ASSERTION'),
  occurrenceId: sourceIdentifier,
  recordId: sourceIdentifier,
  source: PartyClientSourceIdentitySchema,
  sourceObservedAt: IsoTimestampSchema,
});
export { ClientSourceAssertionSchema as PartyClientSourceAssertionSchema };
export type PartyActorAttestation = typeof PartyActorAttestationSchema.Type;
export type PartyClientSourceAssertion = typeof ClientSourceAssertionSchema.Type;

export const PartySubjectEvidenceSchema = Schema.Union([
  PartyActorAttestationSchema,
  ManualDeclarationSchema,
  ClientSourceAssertionSchema,
]);
export type PartySubjectEvidence = typeof PartySubjectEvidenceSchema.Type;
export const PartySubjectEvidenceListSchema = Schema.Array(PartySubjectEvidenceSchema).check(Schema.isMaxLength(32));
export const PartySubjectEligibilityVersion = 'party-concrete-subject.v1' as const;
export const PartyTypeRuleVersion = 'party-subject-type.v1' as const;
export const PartyDeclaredSubjectEligibilityVersion = 'party-concrete-subject.v2' as const;
export const PartyDeclaredTypeRuleVersion = 'party-subject-type.v2' as const;
/**
 * Set on a source-correlated create that matched the existing Party while the supplied facts (names, or an official
 * identifier the Party does not carry) differ from the Party's current facts. Create/ensure is not an update: the Party was left unchanged and the caller must not
 * treat the effect as a success. Absent means the supplied facts agree or the outcome is not source-correlated.
 */
export const PartySuppliedFactsDifferSchema = Schema.optionalKey(Schema.Literal(true));
export const PartyEvidenceEvaluationSchema = Schema.Struct({
  suppliedFactsDiffer: PartySuppliedFactsDifferSchema,
  sourceInputFingerprint: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
  evidence: PartySubjectEvidenceListSchema,
  reasonCode: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  subjectEligibilityVersion: Schema.String,
  subjectEligible: Schema.Boolean,
  typeRuleVersion: Schema.String,
  typeSupported: Schema.Boolean,
});
export type PartyEvidenceEvaluation = typeof PartyEvidenceEvaluationSchema.Type;

export const PartyCandidateSchema = Schema.Struct({
  businessName: Schema.optionalKey(PartyDisplayNameSchema),
  firstName: Schema.optionalKey(PartyDisplayNameSchema),
  lastName: Schema.optionalKey(PartyDisplayNameSchema),
  evidenceRefs: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))).check(
    Schema.isMaxLength(100),
  ),
  officialIdentifiers: Schema.Array(OfficialIdentifierInputSchema).check(Schema.isMaxLength(20)),
  partyType: PartyTypeSchema,
  provenance: ProvenanceSchema,
  subjectEvidence: Schema.optionalKey(PartySubjectEvidenceListSchema),
  validFrom: IsoTimestampSchema,
});
export type PartyCandidate = typeof PartyCandidateSchema.Type;

export const PartySchema = Schema.Struct({
  archivedAt: Schema.OptionFromNullOr(IsoTimestampSchema),
  createdAt: IsoTimestampSchema,
  businessName: Schema.OptionFromNullOr(PartyDisplayNameSchema),
  displayName: Schema.OptionFromNullOr(PartyDisplayNameSchema),
  firstName: Schema.OptionFromNullOr(PartyDisplayNameSchema),
  lastName: Schema.OptionFromNullOr(PartyDisplayNameSchema),
  partyRef: PartyRefSchema,
  partyType: PartyTypeSchema,
  revision: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0)),
  updatedAt: IsoTimestampSchema,
});
export type Party = typeof PartySchema.Type;

export const makePartyRef = (tenantId: string, partyId: string): PartyRef => ({
  moduleId: 'party.registry',
  resourceId: partyId,
  resourceType: 'party.registry.party',
  tenantId,
});

export const PartyCreateOutcomeSchema = Schema.Union([
  Schema.Struct({
    decisionRef: PartyMatchDecisionRefSchema,
    outcome: Schema.Literal('CREATED'),
    partyRef: PartyRefSchema,
  }),
  Schema.Struct({
    decisionRef: PartyMatchDecisionRefSchema,
    outcome: Schema.Literal('MATCHED_EXISTING'),
    partyRef: PartyRefSchema,
    suppliedFactsDiffer: PartySuppliedFactsDifferSchema,
  }),
  Schema.Struct({
    caseRef: DuplicateCandidateCaseRefSchema,
    decisionRef: PartyMatchDecisionRefSchema,
    outcome: Schema.Literal('AMBIGUOUS'),
  }),
]);
export type PartyCreateOutcome = typeof PartyCreateOutcomeSchema.Type;

const partyNotFoundFields = {
  code: Schema.Literal('party_not_found'),
  partyId: PartyIdSchema,
  reason: Schema.String,
} as const;
const PartyNotFoundSchema = Schema.TaggedStruct('PartyNotFound', partyNotFoundFields);
export const PartyNotFound = Schema.TaggedError<typeof PartyNotFoundSchema.Type>()(
  'PartyNotFound',
  partyNotFoundFields,
);
export type PartyNotFoundError = InstanceType<typeof PartyNotFound>;

const partyLifecycleConflictFields = {
  code: Schema.Literal('party_lifecycle_conflict'),
  reason: Schema.String,
  requestedState: Schema.Literals(['ACTIVE', 'ARCHIVED']),
} as const;
const PartyLifecycleConflictSchema = Schema.TaggedStruct('PartyLifecycleConflict', partyLifecycleConflictFields);
export const PartyLifecycleConflict = Schema.TaggedError<typeof PartyLifecycleConflictSchema.Type>()(
  'PartyLifecycleConflict',
  partyLifecycleConflictFields,
);

const partyEvidenceInsufficientFields = {
  code: Schema.Literal('party_evidence_insufficient'),
  reason: Schema.String,
} as const;
const PartyEvidenceInsufficientSchema = Schema.TaggedStruct(
  'PartyEvidenceInsufficient',
  partyEvidenceInsufficientFields,
);
export const PartyEvidenceInsufficient = Schema.TaggedError<typeof PartyEvidenceInsufficientSchema.Type>()(
  'PartyEvidenceInsufficient',
  partyEvidenceInsufficientFields,
);
export type PartyEvidenceInsufficientError = InstanceType<typeof PartyEvidenceInsufficient>;

const partyPersistenceUnavailableFields = {
  code: Schema.Literal('party_persistence_unavailable'),
  reason: Schema.String,
} as const;
const PartyPersistenceUnavailableSchema = Schema.TaggedStruct(
  'PartyPersistenceUnavailable',
  partyPersistenceUnavailableFields,
);
export const PartyPersistenceUnavailable = Schema.TaggedError<typeof PartyPersistenceUnavailableSchema.Type>()(
  'PartyPersistenceUnavailable',
  partyPersistenceUnavailableFields,
);
export type PartyPersistenceUnavailableError = InstanceType<typeof PartyPersistenceUnavailable>;
