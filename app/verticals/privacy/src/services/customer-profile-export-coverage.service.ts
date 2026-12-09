import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import {
  ProfileExportContentScopes,
  ProfileExportFieldSchema,
} from '@app/privacy-contracts/source-processing-eligibility';
import type {
  PersonalProfileExportCoverage,
  ProfileExportField,
} from '@app/privacy-contracts/source-processing-eligibility';
import { IntendedProcessingScopeSchema } from '@app/privacy-contracts/domain/privacy-eligibility-evidence';
import type { PrivacyEligibilityEvidence } from '@app/privacy-contracts/domain/privacy-eligibility-evidence';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import { AntiResurrectionProtectionSchema } from '../../shared/domain/anti-resurrection.ts';
import { ProcessingActivitySchema } from '../../shared/domain/processing-activity.ts';
import type { ProcessingActivity } from '../../shared/domain/processing-activity.ts';
import {
  PrivacyApplicabilityAuthoritySchema,
  PrivacyApplicabilityScopeSchema,
  privacyApplicabilityDecisionsAreEquivalent,
} from '../../shared/domain/privacy-applicability.ts';
import type {
  PrivacyApplicabilityDecision,
  PrivacyApplicabilityPolicy,
} from '../../shared/domain/privacy-applicability.ts';
import type { PrivacyResponsibilityAssignmentSchema } from '../../shared/domain/privacy-responsibility-assignment.ts';
import { PrivacyResponsibilityAssignmentRefSchema } from '../../shared/resources/privacy-responsibility-assignment.ts';
import type { PrivacyOperationRepositoryService } from '../persistence/privacy-operation-repository.ts';
import { PrivacyOwnerResourceRefSchema } from '../../shared/domain/privacy-owner-resource-ref.ts';
import type { SourceProcessingContext } from '../../shared/domain/source-processing-context.ts';
import { antiResurrectionProtections, privacySubjects, processingActivities } from '../database/schema.ts';

const scopeEquivalent = Schema.toEquivalence(PrivacyApplicabilityScopeSchema);
const authorityEquivalent = Schema.toEquivalence(PrivacyApplicabilityAuthoritySchema);
const intendedEquivalent = Schema.toEquivalence(IntendedProcessingScopeSchema);
const refEquivalent = Schema.toEquivalence(PrivacyOwnerResourceRefSchema);
const encodeScope = Schema.encodeEffect(Schema.fromJsonString(PrivacyApplicabilityScopeSchema));
const instantMillis = (value: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(value));
const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Current customer export field coverage is unavailable',
    }),
    'cause',
    { value: cause },
  );
const sameSet = (left: readonly string[], right: readonly string[]) => {
  const members = new Set(right);
  return (
    left.length === right.length && new Set(left).size === left.length && left.every((value) => members.has(value))
  );
};
const contextCurrentAt = (context: SourceProcessingContext, evidence: PrivacyEligibilityEvidence, asOf: string) => {
  const current = instantMillis(asOf);
  const { applicabilityAuthority } = context;
  return (
    instantMillis(evidence.trustedDecisionTime) === current &&
    instantMillis(context.effectiveFrom) <= current &&
    instantMillis(context.validUntil) > current &&
    applicabilityAuthority.status === 'CURRENT' &&
    applicabilityAuthority.validUntil !== undefined &&
    instantMillis(applicabilityAuthority.validUntil) > current
  );
};
const authorityMatchesUse = (context: SourceProcessingContext, evidence: PrivacyEligibilityEvidence) => {
  const { evaluatedScope: intended } = evidence;
  const { authority, scope } = context.applicabilityAuthority;
  return (
    evidence.outcome === 'ALLOWED' &&
    intended.operation === 'PROFILE_EXPORT' &&
    intendedEquivalent(intended, context.intendedScope) &&
    intended.processingScopeRef.scopeType === scope.processingScopeRef.scopeType &&
    intended.processingScopeRef.scopeId === scope.processingScopeRef.scopeId &&
    intended.recipientRefs.length > 0 &&
    context.request.consumerModuleId === 'party.registry' &&
    context.request.operation === 'PROFILE_EXPORT' &&
    context.request.source === null &&
    context.request.target?.kind === 'PARTY' &&
    authority.tenantId === context.tenantId &&
    authority.legalEntityId === context.legalEntityId &&
    authority.controllerRef.tenantId === context.tenantId &&
    authority.controllerRef.resourceId === intended.controllerRef &&
    authority.purposeRef.resourceId === intended.purposeRef &&
    authority.purposeVersionRef.resourceId === intended.purposeVersionId
  );
};
/** Bind the Activity to the assignment actually resolved for this exact controller/use, not a replacement basis. */
const activityMatchesCurrentAssignment = (
  activity: ProcessingActivity,
  context: SourceProcessingContext,
  evidence: PrivacyEligibilityEvidence,
  asOf: string,
) => {
  const assignments = evidence.authoritativeReferences.filter(
    (reference) => reference.kind === 'PRIVACY_LEGAL_BASIS_ASSIGNMENT',
  );
  const conditions = evidence.currentnessConditions.filter((condition) => condition.input === 'legalBasis');
  const [assignment] = assignments;
  const [condition] = conditions;
  return (
    assignments.length === 1 &&
    assignment !== undefined &&
    conditions.length === 1 &&
    condition !== undefined &&
    condition.state === 'CURRENT' &&
    condition.authoritative &&
    // The owner records the assignment ID as currentness revision; the reference revision is its basis version.
    condition.revision === assignment.reference &&
    condition.sourceRef === 'privacy.core.legal-basis-assignments' &&
    instantMillis(condition.observedAt) <= instantMillis(asOf) &&
    (condition.validUntil === undefined || instantMillis(condition.validUntil) > instantMillis(asOf)) &&
    activity.legalBasisAssignmentRefs.some(
      (ref) =>
        ref.moduleId === 'privacy.core' &&
        ref.resourceType === 'privacy.core.legal-basis-assignment' &&
        ref.tenantId === context.tenantId &&
        ref.resourceId === assignment.reference,
    )
  );
};
const activityMatchesUse = (
  activity: ProcessingActivity,
  context: SourceProcessingContext,
  evidence: PrivacyEligibilityEvidence,
  asOf: string,
  decision: PrivacyApplicabilityDecision,
) => {
  const { evaluatedScope: intended } = evidence;
  const events = activity.lifecycle
    .filter((event) => instantMillis(event.effectiveAt) <= instantMillis(asOf))
    .toReversed()
    .toSorted(
      (left, right) =>
        instantMillis(right.effectiveAt) - instantMillis(left.effectiveAt) ||
        instantMillis(right.recordedAt) - instantMillis(left.recordedAt),
    );
  return (
    activity.activityRef.tenantId === context.tenantId &&
    activity.legalEntityId === context.legalEntityId &&
    activityMatchesCurrentAssignment(activity, context, evidence, asOf) &&
    activity.currentLifecycle === 'EFFECTIVE' &&
    events[0]?.to === 'EFFECTIVE' &&
    instantMillis(activity.updatedAt) <= instantMillis(asOf) &&
    activity.processingScope.purposeRef.resourceId === intended.purposeRef &&
    activity.processingScope.purposeVersionId === intended.purposeVersionId &&
    scopeEquivalent(activity.processingScope.applicabilityScope, context.applicabilityAuthority.scope) &&
    sameSet(
      activity.recipientRefs.map((ref) => ref.resourceId),
      intended.recipientRefs,
    ) &&
    activity.recipientRefs.every((ref) => ref.tenantId === context.tenantId) &&
    decision.outcome === 'APPLICABLE' &&
    decision.authority !== undefined &&
    authorityEquivalent(decision.authority, context.applicabilityAuthority.authority) &&
    scopeEquivalent(decision.evaluatedScope, context.applicabilityAuthority.scope) &&
    decision.evaluatedAt === context.applicabilityAuthority.decisionEvaluatedAt &&
    activity.applicabilityDecisions.some((approved) => privacyApplicabilityDecisionsAreEquivalent(approved, decision))
  );
};
type Responsibility = typeof PrivacyResponsibilityAssignmentSchema.Type;
const assignmentEquivalent = Schema.toEquivalence(PrivacyResponsibilityAssignmentRefSchema);

/** Resolve uniqueness before checking the approved refs: a second current assignment is an ambiguity. */
const currentApprovedController = (
  responsibilities: readonly Responsibility[],
  decision: PrivacyApplicabilityDecision,
  activity: ProcessingActivity,
  context: SourceProcessingContext,
  asOf: string,
) => {
  const { controllerRef } = context.applicabilityAuthority.authority;
  const { processingScopeRef } = context.intendedScope;
  const current = instantMillis(asOf);
  const controllers = responsibilities.filter(
    ({ assignmentRef, effectiveFrom, effectiveTo, holder, provenance, role, scopeRef }) =>
      role === 'CONTROLLER' &&
      assignmentRef.tenantId === context.tenantId &&
      scopeRef.scopeId === processingScopeRef.scopeId &&
      scopeRef.scopeType === processingScopeRef.scopeType &&
      holder.holder.moduleId === controllerRef.moduleId &&
      holder.holder.resourceType === controllerRef.resourceType &&
      holder.holder.resourceId === controllerRef.resourceId &&
      holder.holder.tenantId === controllerRef.tenantId &&
      instantMillis(provenance.recordedAt) <= current &&
      instantMillis(effectiveFrom) <= current &&
      (Option.isNone(effectiveTo) || instantMillis(effectiveTo.value) > current),
  );
  const [controller] = controllers;
  return controllers.length === 1 &&
    controller !== undefined &&
    decision.responsibilityAssignmentRefs.some((ref) => assignmentEquivalent(ref, controller.assignmentRef)) &&
    activity.processingScope.responsibilityAssignmentRefs.some((ref) =>
      assignmentEquivalent(ref, controller.assignmentRef),
    )
    ? Option.some(controller)
    : Option.none();
};
const categoryTransferred = (
  activity: ProcessingActivity,
  context: SourceProcessingContext,
  category: typeof PrivacyOwnerResourceRefSchema.Type,
) =>
  context.intendedScope.recipientRefs.every((recipient) =>
    activity.recipientTransfers.some((transfer) => {
      const target =
        'recipientRef' in transfer.recipientTarget
          ? transfer.recipientTarget.recipientRef
          : transfer.recipientTarget.recipientCategoryRef;
      return (
        target.tenantId === context.tenantId &&
        target.resourceId === recipient &&
        transfer.dataCategoryRefs.some((ref) => refEquivalent(ref, category))
      );
    }),
  );
const fieldCovered = (field: ProfileExportField, activity: ProcessingActivity, context: SourceProcessingContext) => {
  const intendedCategories = new Set(context.intendedScope.dataCategoryRefs);
  return activity.dataCoverage.some(
    (coverage) =>
      coverage.ownerModuleId === 'party.registry' &&
      coverage.ownerCapability === 'party.registry.customer-profile-export.read' &&
      coverage.recordContentScope === ProfileExportContentScopes[field] &&
      coverage.dataCategoryRef.tenantId === context.tenantId &&
      coverage.systemOfRecordRef.tenantId === context.tenantId &&
      activity.systemOfRecordRefs.some((ref) => refEquivalent(ref, coverage.systemOfRecordRef)) &&
      intendedCategories.has(coverage.dataCategoryRef.resourceId) &&
      activity.dataCategoryRefs.some((ref) => refEquivalent(ref, coverage.dataCategoryRef)) &&
      categoryTransferred(activity, context, coverage.dataCategoryRef),
  );
};

export interface ProfileExportApproval {
  readonly decision: PrivacyApplicabilityDecision;
  readonly policies: readonly PrivacyApplicabilityPolicy[];
  readonly purposeVersionEnd: string | null;
}

/** An exclusive upper bound, not a TTL: keep only deadlines of facts used to authorize these fields. */
const disclosureDeadline = (
  context: SourceProcessingContext,
  evidence: PrivacyEligibilityEvidence,
  approval: ProfileExportApproval,
  activity: ProcessingActivity,
  controller: Responsibility,
  asOf: string,
) => {
  const deadlines = [
    context.applicabilityAuthority.validUntil,
    approval.purposeVersionEnd,
    Option.getOrUndefined(controller.effectiveTo),
    ...evidence.currentnessConditions.map((condition) => condition.validUntil),
  ];
  for (const event of activity.lifecycle) {
    if (event.to !== 'EFFECTIVE' && instantMillis(event.effectiveAt) > instantMillis(asOf)) {
      deadlines.push(event.effectiveAt);
    }
  }
  for (const policy of approval.policies) {
    if (
      approval.decision.policyIdentities.some(
        (id) => id.policyKey === policy.policyKey && id.policyVersion === policy.policyVersion,
      )
    ) {
      deadlines.push(policy.effectiveTo);
    }
  }
  let earliest = context.validUntil;
  for (const end of deadlines) {
    if (end !== null && end !== undefined && instantMillis(end) < instantMillis(earliest)) {
      earliest = end;
    }
  }
  return earliest;
};

/** Maps real category references through current owner capability/content-scope coverage, never category labels. */
export const resolveCustomerProfileExportFields = (
  activities: readonly ProcessingActivity[],
  context: SourceProcessingContext,
  evidence: PrivacyEligibilityEvidence,
  asOf: string,
  approval: ProfileExportApproval,
  responsibilities: readonly Responsibility[],
): Effect.Effect<PersonalProfileExportCoverage, ReadHandlerUnavailable> => {
  if (!contextCurrentAt(context, evidence, asOf) || !authorityMatchesUse(context, evidence)) {
    return Effect.fail(unavailable());
  }
  const matching = activities.filter((activity) =>
    activityMatchesUse(activity, context, evidence, asOf, approval.decision),
  );
  const [activity] = matching;
  if (matching.length !== 1 || activity === undefined) {
    return Effect.fail(unavailable());
  }
  const controller = currentApprovedController(responsibilities, approval.decision, activity, context, asOf);
  if (Option.isNone(controller)) {
    return Effect.fail(unavailable());
  }
  const profileExportFields = ProfileExportFieldSchema.literals.filter((field) =>
    fieldCovered(field, activity, context),
  );
  const profileExportValidUntil = disclosureDeadline(context, evidence, approval, activity, controller.value, asOf);
  return profileExportFields.length > 0 && instantMillis(profileExportValidUntil) > instantMillis(asOf)
    ? Effect.succeed({ profileExportFields, profileExportValidUntil })
    : Effect.fail(unavailable());
};

/** Retained protections are looked up by actual local owner resources and real linked subjects, not a fake org person. */
export const readNativeOrganizationProfileExportProtections = Effect.fn('NativeOrganizationExport.protections')(
  function* read(
    transaction: Pick<ScopedTransactionExecutor, 'select'>,
    scope: OperationalScope,
    partyId: string,
    counterpartyId: string,
  ) {
    const linked = yield* transaction
      .select({ subjectId: privacySubjects.privacySubjectId })
      .from(privacySubjects)
      .where(
        and(
          eq(privacySubjects.tenantId, scope.tenantId),
          eq(privacySubjects.legalEntityId, scope.legalEntityId ?? ''),
          eq(privacySubjects.subjectKind, 'DATA_SUBJECT'),
          eq(sql<string>`${privacySubjects.subjectRecord}->'subject'->'partyRef'->>'resourceId'`, partyId),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    const rows = yield* transaction
      .select({ record: antiResurrectionProtections.protectionRecord })
      .from(antiResurrectionProtections)
      .where(
        and(
          eq(antiResurrectionProtections.tenantId, scope.tenantId),
          eq(antiResurrectionProtections.legalEntityId, scope.legalEntityId ?? ''),
          or(
            inArray(
              antiResurrectionProtections.subjectRef,
              linked.map((row) => row.subjectId),
            ),
            sql`${antiResurrectionProtections.protectionRecord}->'resourceRefs' ? ${partyId}`,
            sql`${antiResurrectionProtections.protectionRecord}->'resourceRefs' ? ${counterpartyId}`,
          ),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    return yield* Schema.decodeUnknownEffect(Schema.Array(AntiResurrectionProtectionSchema))(
      rows.map((row) => row.record),
    ).pipe(Effect.mapError(unavailable));
  },
);

export const readCustomerProfileExportFields = Effect.fn('CustomerProfileExportCoverage.read')(function* readCoverage(
  transaction: Pick<ScopedTransactionExecutor, 'select'>,
  scope: OperationalScope,
  context: SourceProcessingContext,
  evidence: PrivacyEligibilityEvidence,
  asOf: string,
  approval: ProfileExportApproval,
  repository: Pick<PrivacyOperationRepositoryService, 'listResponsibilities'>,
): Effect.fn.Return<PersonalProfileExportCoverage, ReadHandlerUnavailable> {
  if (
    scope.legalEntityId === undefined ||
    context.tenantId !== scope.tenantId ||
    context.legalEntityId !== scope.legalEntityId
  ) {
    return yield* unavailable();
  }
  const encodedScope = yield* encodeScope(context.applicabilityAuthority.scope).pipe(Effect.mapError(unavailable));
  const rows = yield* transaction
    .select({ record: processingActivities.activityRecord })
    .from(processingActivities)
    .where(
      and(
        eq(processingActivities.tenantId, scope.tenantId),
        eq(processingActivities.legalEntityId, scope.legalEntityId),
        eq(processingActivities.currentLifecycle, 'EFFECTIVE'),
        sql`${processingActivities.activityRecord}->'processingScope'->'applicabilityScope' = ${encodedScope}::jsonb`,
      ),
    )
    .limit(4097)
    .pipe(Effect.mapError(unavailable));
  if (rows.length > 4096) {
    return yield* unavailable();
  }
  const activities = yield* Schema.decodeUnknownEffect(Schema.Array(ProcessingActivitySchema))(
    rows.map(({ record }) => record),
  ).pipe(Effect.mapError(unavailable));
  const responsibilities = yield* repository
    .listResponsibilities(scope.tenantId, scope.legalEntityId)
    .pipe(Effect.mapError(unavailable));
  return yield* resolveCustomerProfileExportFields(activities, context, evidence, asOf, approval, responsibilities);
});
