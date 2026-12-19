import { Schema } from 'effect';
import {
  CommerceCustomerProfileStateSchema,
  ProfileInstantSchema,
  RECONCILIATION_REQUIRED_OWNERS,
  ReconciliationOwnerSchema,
  ReconciliationOwnerOutcomeSchema,
} from '../domain/profile-contracts.ts';
import { CommerceCustomerProfileRefSchema } from '../domain/profile-decisions.ts';
import { ProfileReconciliationCaseRefSchema } from '../resources/profile-reconciliation-case.ts';

const RevisionSchema = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));
const EventVersionSchema = Schema.BigIntFromString.check(Schema.isGreaterThanOrEqualToBigInt(0n));
const BoundedEvidenceSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const BoundedReasonSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500));
const ReconciliationIncompleteStateSchema = Schema.Literals(['OPEN', 'BLOCKED', 'READY_TO_COMPLETE']);
const TerminalReconciliationOwnerStatusSchema = Schema.Literals(['RESOLVED', 'NOT_APPLICABLE']);

const DesiredReconciliationOwnerOutcomeSchema = Schema.Struct({
  owner: ReconciliationOwnerSchema,
  status: TerminalReconciliationOwnerStatusSchema,
});

const ExactDesiredOwnerOutcomesSchema = Schema.Array(DesiredReconciliationOwnerOutcomeSchema).check(
  Schema.isMinLength(RECONCILIATION_REQUIRED_OWNERS.length),
  Schema.isMaxLength(RECONCILIATION_REQUIRED_OWNERS.length),
  Schema.makeFilter((outcomes) => {
    const owners = outcomes.map(({ owner }) => owner);
    return new Set(owners).size === RECONCILIATION_REQUIRED_OWNERS.length &&
      RECONCILIATION_REQUIRED_OWNERS.every((owner) => owners.includes(owner))
      ? undefined
      : 'Every reconciliation owner must have exactly one desired terminal outcome';
  }),
);

export const ResolveProfileReconciliationPayloadSchema = Schema.Struct({
  caseRef: ProfileReconciliationCaseRefSchema,
  effectiveAt: ProfileInstantSchema,
  expectedEventVersion: EventVersionSchema,
  expectedRevision: RevisionSchema,
  ownerOutcomes: ExactDesiredOwnerOutcomesSchema,
  reason: BoundedReasonSchema,
  resultingState: CommerceCustomerProfileStateSchema,
  survivorProfileRef: CommerceCustomerProfileRefSchema,
});
export type ResolveProfileReconciliationPayload = typeof ResolveProfileReconciliationPayloadSchema.Type;

export const ProfileReconciliationOwnerVerificationRequestSchema = Schema.Struct({
  caseRef: ProfileReconciliationCaseRefSchema,
  desiredOutcome: DesiredReconciliationOwnerOutcomeSchema,
  effectiveAt: ProfileInstantSchema,
  expectedCaseRevision: RevisionSchema,
  expectedEventVersion: EventVersionSchema,
  reason: BoundedReasonSchema,
  resultingState: CommerceCustomerProfileStateSchema,
  survivorProfileRef: CommerceCustomerProfileRefSchema,
});
export type ProfileReconciliationOwnerVerificationRequest =
  typeof ProfileReconciliationOwnerVerificationRequestSchema.Type;

const VerifiedReconciliationOwnerOutcomeSchema = Schema.Struct({
  evidenceRef: BoundedEvidenceSchema,
  owner: ReconciliationOwnerSchema,
  status: TerminalReconciliationOwnerStatusSchema,
});

export const ProfileReconciliationOwnerVerifiedSchema = Schema.TaggedStruct('VERIFIED', {
  correlationRef: BoundedEvidenceSchema,
  durableOutcome: VerifiedReconciliationOwnerOutcomeSchema,
});
export const ProfileReconciliationOwnerUnavailableSchema = Schema.TaggedStruct('UNAVAILABLE', {
  owner: ReconciliationOwnerSchema,
  reason: BoundedReasonSchema,
});
export const ProfileReconciliationOwnerConflictSchema = Schema.TaggedStruct('CONFLICT', {
  owner: ReconciliationOwnerSchema,
  reason: BoundedReasonSchema,
});
export const ProfileReconciliationOwnerVerificationSchema = Schema.Union([
  ProfileReconciliationOwnerVerifiedSchema,
  ProfileReconciliationOwnerUnavailableSchema,
  ProfileReconciliationOwnerConflictSchema,
]);
export type ProfileReconciliationOwnerVerification = typeof ProfileReconciliationOwnerVerificationSchema.Type;

const ExactDurableOwnerOutcomesSchema = Schema.Array(ReconciliationOwnerOutcomeSchema).check(
  Schema.isMinLength(RECONCILIATION_REQUIRED_OWNERS.length),
  Schema.isMaxLength(RECONCILIATION_REQUIRED_OWNERS.length),
  Schema.makeFilter((outcomes) => {
    const owners = outcomes.map(({ owner }) => owner);
    return new Set(owners).size === RECONCILIATION_REQUIRED_OWNERS.length &&
      RECONCILIATION_REQUIRED_OWNERS.every((owner) => owners.includes(owner))
      ? undefined
      : 'Durable reconciliation progress must contain every owner exactly once';
  }),
);

export const ProfileReconciliationDurableProgressSchema = Schema.Struct({
  caseRef: ProfileReconciliationCaseRefSchema,
  lastProcessedEventVersion: EventVersionSchema,
  ownerOutcomes: ExactDurableOwnerOutcomesSchema,
  revision: RevisionSchema,
  state: ReconciliationIncompleteStateSchema,
});
export type ProfileReconciliationDurableProgress = typeof ProfileReconciliationDurableProgressSchema.Type;

const ProfileReconciliationOwnerOutcomeRecordRequestSchema = Schema.Struct({
  caseRef: ProfileReconciliationCaseRefSchema,
  correlationRef: BoundedEvidenceSchema,
  durableOutcome: VerifiedReconciliationOwnerOutcomeSchema,
  effectiveAt: ProfileInstantSchema,
  expectedCaseRevision: RevisionSchema,
  expectedEventVersion: EventVersionSchema,
  reason: BoundedReasonSchema,
  resultingState: CommerceCustomerProfileStateSchema,
  survivorProfileRef: CommerceCustomerProfileRefSchema,
});
export type ProfileReconciliationOwnerOutcomeRecordRequest =
  typeof ProfileReconciliationOwnerOutcomeRecordRequestSchema.Type;

export const ReconciliationResolvedSchema = Schema.Struct({
  caseRef: ProfileReconciliationCaseRefSchema,
  outcome: Schema.Literal('RECONCILIATION_RESOLVED'),
  revision: RevisionSchema,
  state: Schema.Literal('COMPLETED'),
  survivorProfileRef: CommerceCustomerProfileRefSchema,
});
export type ReconciliationResolved = typeof ReconciliationResolvedSchema.Type;
const BlockingFactIdSchema = Schema.toEncoded(
  Schema.String.check(Schema.isUUID()).pipe(Schema.brand('ProfileReconciliationBlockingFactId')),
);
const BlockingProfileIdSchema = Schema.toEncoded(
  Schema.String.check(Schema.isUUID()).pipe(Schema.brand('ProfileReconciliationBlockingProfileId')),
);

/** One Current fact a retiring profile still holds, which finalization would strand. */
export const ProfileReconciliationBlockingFactSchema = Schema.Struct({
  fact: Schema.Literals([
    'ADDRESS_DEFAULT',
    'COUNTERPARTY_ACCESS_GRANT',
    'COUNTERPARTY_ACCESS_INVITATION',
    'CUSTOMER_GROUP_MEMBERSHIP',
    'PAYMENT_TERM_ENTITLEMENT',
    'PAYMENT_TERM_PREFERENCE',
    'PRICE_GROUP_ASSIGNMENT',
    'PRINCIPAL_PURCHASE_LIMIT_OVERRIDE',
    'PROFILE_SOURCE_CORRELATION',
    'PURCHASE_APPROVAL_REQUEST',
    'PURCHASE_LIMIT_DEFAULT',
    'RETAIL_PORTAL_BINDING',
    'SAVED_ADDRESS',
  ]),
  factId: BlockingFactIdSchema,
  owner: ReconciliationOwnerSchema,
  profileId: BlockingProfileIdSchema,
  revision: RevisionSchema,
});
const ReconciliationProgressRecordedSchema = Schema.Struct({
  blockingFacts: ProfileReconciliationBlockingFactSchema.pipe(Schema.Array, Schema.optionalKey),
  caseRef: ProfileReconciliationCaseRefSchema,
  conflictingOwners: Schema.Array(ReconciliationOwnerSchema),
  lastProcessedEventVersion: EventVersionSchema,
  outcome: Schema.Literal('RECONCILIATION_PROGRESS_RECORDED'),
  ownerOutcomes: ExactDurableOwnerOutcomesSchema,
  revision: RevisionSchema,
  state: ReconciliationIncompleteStateSchema,
  unavailableOwners: Schema.Array(ReconciliationOwnerSchema),
});
export const ResolveProfileReconciliationResultSchema = Schema.Union([
  ReconciliationResolvedSchema,
  ReconciliationProgressRecordedSchema,
]);
export type ResolveProfileReconciliationResult = typeof ResolveProfileReconciliationResultSchema.Type;
