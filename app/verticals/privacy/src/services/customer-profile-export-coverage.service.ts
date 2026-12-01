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
import { Config, DateTime, Effect, Option, Schema } from 'effect';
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
const CoverageTraceStageSchema = Schema.Literals([
  'coverage-scope-mismatch',
  'coverage-scope-encoding-unavailable',
  'coverage-activity-query-unavailable',
  'coverage-activity-row-bound-exceeded',
  'coverage-activity-decoding-unavailable',
  'coverage-responsibilities-unavailable',
  'coverage-context-decision-time',
  'coverage-context-effective-from',
  'coverage-context-valid-until',
  'coverage-context-authority-status',
  'coverage-context-authority-valid-until',
  'coverage-use-outcome',
  'coverage-use-operation',
  'coverage-use-intended-scope',
  'coverage-use-processing-scope',
  'coverage-use-recipients-empty',
  'coverage-use-request',
  'coverage-use-authority-company',
  'coverage-use-controller',
  'coverage-use-purpose',
  'coverage-use-purpose-version',
  'coverage-activities-absent',
  'coverage-activities-no-match',
  'coverage-activities-ambiguous',
  'coverage-basis-reference-cardinality',
  'coverage-basis-condition-cardinality',
  'coverage-basis-currentness',
  'coverage-basis-authoritative',
  'coverage-basis-source-binding',
  'coverage-basis-observed-at',
  'coverage-basis-valid-until',
  'coverage-basis-activity-binding',
  'coverage-activity-tenant',
  'coverage-activity-company',
  'coverage-activity-current-lifecycle',
  'coverage-activity-effective-lifecycle',
  'coverage-activity-updated-at',
  'coverage-activity-purpose',
  'coverage-activity-purpose-version',
  'coverage-activity-scope',
  'coverage-activity-recipients',
  'coverage-activity-recipient-tenant',
  'coverage-decision-outcome',
  'coverage-decision-authority',
  'coverage-decision-scope',
  'coverage-decision-time',
  'coverage-decision-activity-approval',
  'coverage-controller-absent',
  'coverage-controller-no-match',
  'coverage-controller-ambiguous',
  'coverage-controller-role',
  'coverage-controller-tenant',
  'coverage-controller-scope',
  'coverage-controller-holder',
  'coverage-controller-recorded-at',
  'coverage-controller-effective-from',
  'coverage-controller-effective-to',
  'coverage-controller-decision-approval',
  'coverage-controller-activity-approval',
  'coverage-fields-empty',
  'coverage-mapping-absent',
  'coverage-mapping-owner',
  'coverage-mapping-content-scope',
  'coverage-mapping-category-tenant',
  'coverage-mapping-system-tenant',
  'coverage-mapping-system-binding',
  'coverage-mapping-intended-category',
  'coverage-mapping-activity-category',
  'coverage-mapping-recipient-transfer',
  'coverage-deadline-expired',
]);
type CoverageTraceStage = typeof CoverageTraceStageSchema.Type;
const profileExportOperation = 'PROFILE_EXPORT';
const profileExportOwnerModuleId = 'party.registry';

type CoverageChecks = readonly (readonly [CoverageTraceStage, boolean])[];
const failedChecks = (checks: CoverageChecks): CoverageTraceStage[] =>
  checks.flatMap(([stage, passed]) => (passed ? [] : [stage]));
const traceCoverageStages = (stages: () => readonly CoverageTraceStage[]) =>
  Config.Boolean('ONTOS_C14_TRACE_PROBLEMS').pipe(
    Config.withDefault(false),
    Effect.orElseSucceed(() => false),
    Effect.flatMap((enabled) =>
      enabled
        ? Effect.forEach(
            [...new Set(stages())],
            (stage) => Effect.logWarning({ boundary: 'privacy-source-processing', stage }),
            { concurrency: 1, discard: true },
          )
        : Effect.void,
    ),
  );
const failCoverage = (stages: () => readonly CoverageTraceStage[]) =>
  traceCoverageStages(stages).pipe(Effect.andThen(Effect.fail(unavailable())));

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
    intended.operation === profileExportOperation &&
    intendedEquivalent(intended, context.intendedScope) &&
    intended.processingScopeRef.scopeType === scope.processingScopeRef.scopeType &&
    intended.processingScopeRef.scopeId === scope.processingScopeRef.scopeId &&
    intended.recipientRefs.length > 0 &&
    context.request.consumerModuleId === profileExportOwnerModuleId &&
    context.request.operation === profileExportOperation &&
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
    condition.sourceRef === assignment.reference &&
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
const fieldCovered = (field: ProfileExportField, activity: ProcessingActivity, context: SourceProcessingContext) =>
  activity.dataCoverage.some(
    (coverage) =>
      coverage.ownerModuleId === profileExportOwnerModuleId &&
      coverage.ownerCapability === 'party.registry.customer-profile-export.read' &&
      coverage.recordContentScope === ProfileExportContentScopes[field] &&
      coverage.dataCategoryRef.tenantId === context.tenantId &&
      coverage.systemOfRecordRef.tenantId === context.tenantId &&
      activity.systemOfRecordRefs.some((ref) => refEquivalent(ref, coverage.systemOfRecordRef)) &&
      context.intendedScope.dataCategoryRefs.includes(coverage.dataCategoryRef.resourceId) &&
      activity.dataCategoryRefs.some((ref) => refEquivalent(ref, coverage.dataCategoryRef)) &&
      categoryTransferred(activity, context, coverage.dataCategoryRef),
  );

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

// Diagnostic-only mirrors: evaluate every failed predicate in one enabled CI pass, without changing
// the short-circuiting authorization checks above or putting any evidence values into the trace.
const contextFailureStages = (context: SourceProcessingContext, evidence: PrivacyEligibilityEvidence, asOf: string) => {
  const current = instantMillis(asOf);
  const { applicabilityAuthority: authority } = context;
  const { evaluatedScope: intended } = evidence;
  return failedChecks([
    ['coverage-context-decision-time', instantMillis(evidence.trustedDecisionTime) === current],
    ['coverage-context-effective-from', instantMillis(context.effectiveFrom) <= current],
    ['coverage-context-valid-until', instantMillis(context.validUntil) > current],
    ['coverage-context-authority-status', authority.status === 'CURRENT'],
    [
      'coverage-context-authority-valid-until',
      authority.validUntil !== undefined && instantMillis(authority.validUntil) > current,
    ],
    ['coverage-use-outcome', evidence.outcome === 'ALLOWED'],
    ['coverage-use-operation', intended.operation === profileExportOperation],
    ['coverage-use-intended-scope', intendedEquivalent(intended, context.intendedScope)],
    [
      'coverage-use-processing-scope',
      intended.processingScopeRef.scopeType === authority.scope.processingScopeRef.scopeType &&
        intended.processingScopeRef.scopeId === authority.scope.processingScopeRef.scopeId,
    ],
    ['coverage-use-recipients-empty', intended.recipientRefs.length > 0],
    [
      'coverage-use-request',
      context.request.consumerModuleId === profileExportOwnerModuleId &&
        context.request.operation === profileExportOperation &&
        context.request.source === null &&
        context.request.target?.kind === 'PARTY',
    ],
    [
      'coverage-use-authority-company',
      authority.authority.tenantId === context.tenantId && authority.authority.legalEntityId === context.legalEntityId,
    ],
    [
      'coverage-use-controller',
      authority.authority.controllerRef.tenantId === context.tenantId &&
        authority.authority.controllerRef.resourceId === intended.controllerRef,
    ],
    ['coverage-use-purpose', authority.authority.purposeRef.resourceId === intended.purposeRef],
    ['coverage-use-purpose-version', authority.authority.purposeVersionRef.resourceId === intended.purposeVersionId],
  ]);
};

const basisFailureStages = (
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
  return failedChecks([
    ['coverage-basis-reference-cardinality', assignments.length === 1 && assignment !== undefined],
    ['coverage-basis-condition-cardinality', conditions.length === 1 && condition !== undefined],
    ['coverage-basis-currentness', condition?.state === 'CURRENT'],
    ['coverage-basis-authoritative', condition?.authoritative === true],
    [
      'coverage-basis-source-binding',
      condition !== undefined && assignment !== undefined && condition.sourceRef === assignment.reference,
    ],
    [
      'coverage-basis-observed-at',
      condition !== undefined && instantMillis(condition.observedAt) <= instantMillis(asOf),
    ],
    [
      'coverage-basis-valid-until',
      condition !== undefined &&
        (condition.validUntil === undefined || instantMillis(condition.validUntil) > instantMillis(asOf)),
    ],
    [
      'coverage-basis-activity-binding',
      assignment !== undefined &&
        activity.legalBasisAssignmentRefs.some(
          (ref) =>
            ref.moduleId === 'privacy.core' &&
            ref.resourceType === 'privacy.core.legal-basis-assignment' &&
            ref.tenantId === context.tenantId &&
            ref.resourceId === assignment.reference,
        ),
    ],
  ]);
};

const activityFailureStages = (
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
  return [
    ...basisFailureStages(activity, context, evidence, asOf),
    ...failedChecks([
      ['coverage-activity-tenant', activity.activityRef.tenantId === context.tenantId],
      ['coverage-activity-company', activity.legalEntityId === context.legalEntityId],
      ['coverage-activity-current-lifecycle', activity.currentLifecycle === 'EFFECTIVE'],
      ['coverage-activity-effective-lifecycle', events[0]?.to === 'EFFECTIVE'],
      ['coverage-activity-updated-at', instantMillis(activity.updatedAt) <= instantMillis(asOf)],
      ['coverage-activity-purpose', activity.processingScope.purposeRef.resourceId === intended.purposeRef],
      ['coverage-activity-purpose-version', activity.processingScope.purposeVersionId === intended.purposeVersionId],
      [
        'coverage-activity-scope',
        scopeEquivalent(activity.processingScope.applicabilityScope, context.applicabilityAuthority.scope),
      ],
      [
        'coverage-activity-recipients',
        sameSet(
          activity.recipientRefs.map((ref) => ref.resourceId),
          intended.recipientRefs,
        ),
      ],
      ['coverage-activity-recipient-tenant', activity.recipientRefs.every((ref) => ref.tenantId === context.tenantId)],
      ['coverage-decision-outcome', decision.outcome === 'APPLICABLE'],
      [
        'coverage-decision-authority',
        decision.authority !== undefined &&
          authorityEquivalent(decision.authority, context.applicabilityAuthority.authority),
      ],
      ['coverage-decision-scope', scopeEquivalent(decision.evaluatedScope, context.applicabilityAuthority.scope)],
      ['coverage-decision-time', decision.evaluatedAt === context.applicabilityAuthority.decisionEvaluatedAt],
      [
        'coverage-decision-activity-approval',
        activity.applicabilityDecisions.some((approved) =>
          privacyApplicabilityDecisionsAreEquivalent(approved, decision),
        ),
      ],
    ]),
  ];
};

const controllerFailureStages = (
  responsibilities: readonly Responsibility[],
  decision: PrivacyApplicabilityDecision,
  activity: ProcessingActivity,
  context: SourceProcessingContext,
  asOf: string,
): CoverageTraceStage[] => {
  const { controllerRef } = context.applicabilityAuthority.authority;
  const { processingScopeRef } = context.intendedScope;
  const current = instantMillis(asOf);
  const candidates = responsibilities.map((assignment) => ({
    assignment,
    failures: failedChecks([
      ['coverage-controller-role', assignment.role === 'CONTROLLER'],
      ['coverage-controller-tenant', assignment.assignmentRef.tenantId === context.tenantId],
      [
        'coverage-controller-scope',
        assignment.scopeRef.scopeId === processingScopeRef.scopeId &&
          assignment.scopeRef.scopeType === processingScopeRef.scopeType,
      ],
      [
        'coverage-controller-holder',
        assignment.holder.holder.moduleId === controllerRef.moduleId &&
          assignment.holder.holder.resourceType === controllerRef.resourceType &&
          assignment.holder.holder.resourceId === controllerRef.resourceId &&
          assignment.holder.holder.tenantId === controllerRef.tenantId,
      ],
      ['coverage-controller-recorded-at', instantMillis(assignment.provenance.recordedAt) <= current],
      ['coverage-controller-effective-from', instantMillis(assignment.effectiveFrom) <= current],
      [
        'coverage-controller-effective-to',
        Option.isNone(assignment.effectiveTo) || instantMillis(assignment.effectiveTo.value) > current,
      ],
    ]),
  }));
  const controllers = candidates.filter(({ failures }) => failures.length === 0);
  const [controller] = controllers;
  if (responsibilities.length === 0) {
    return ['coverage-controller-absent'];
  }
  if (controllers.length !== 1 || controller === undefined) {
    return [
      controllers.length === 0 ? 'coverage-controller-no-match' : 'coverage-controller-ambiguous',
      ...candidates.flatMap(({ failures }) => failures),
    ];
  }
  return failedChecks([
    [
      'coverage-controller-decision-approval',
      decision.responsibilityAssignmentRefs.some((ref) =>
        assignmentEquivalent(ref, controller.assignment.assignmentRef),
      ),
    ],
    [
      'coverage-controller-activity-approval',
      activity.processingScope.responsibilityAssignmentRefs.some((ref) =>
        assignmentEquivalent(ref, controller.assignment.assignmentRef),
      ),
    ],
  ]);
};

const fieldFailureStages = (activity: ProcessingActivity, context: SourceProcessingContext): CoverageTraceStage[] => [
  'coverage-fields-empty',
  ...failedChecks([['coverage-mapping-absent', activity.dataCoverage.length > 0]]),
  ...activity.dataCoverage.flatMap((coverage) =>
    failedChecks([
      [
        'coverage-mapping-owner',
        coverage.ownerModuleId === profileExportOwnerModuleId &&
          coverage.ownerCapability === 'party.registry.customer-profile-export.read',
      ],
      [
        'coverage-mapping-content-scope',
        ProfileExportFieldSchema.literals.some(
          (field) => coverage.recordContentScope === ProfileExportContentScopes[field],
        ),
      ],
      ['coverage-mapping-category-tenant', coverage.dataCategoryRef.tenantId === context.tenantId],
      ['coverage-mapping-system-tenant', coverage.systemOfRecordRef.tenantId === context.tenantId],
      [
        'coverage-mapping-system-binding',
        activity.systemOfRecordRefs.some((ref) => refEquivalent(ref, coverage.systemOfRecordRef)),
      ],
      [
        'coverage-mapping-intended-category',
        context.intendedScope.dataCategoryRefs.includes(coverage.dataCategoryRef.resourceId),
      ],
      [
        'coverage-mapping-activity-category',
        activity.dataCategoryRefs.some((ref) => refEquivalent(ref, coverage.dataCategoryRef)),
      ],
      ['coverage-mapping-recipient-transfer', categoryTransferred(activity, context, coverage.dataCategoryRef)],
    ]),
  ),
];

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
    return failCoverage(() => contextFailureStages(context, evidence, asOf));
  }
  const matching = activities.filter((activity) =>
    activityMatchesUse(activity, context, evidence, asOf, approval.decision),
  );
  const [activity] = matching;
  if (matching.length !== 1 || activity === undefined) {
    return failCoverage(() => {
      if (activities.length === 0) {
        return ['coverage-activities-absent'];
      }
      return [
        matching.length === 0 ? 'coverage-activities-no-match' : 'coverage-activities-ambiguous',
        ...activities.flatMap((candidate) =>
          activityFailureStages(candidate, context, evidence, asOf, approval.decision),
        ),
      ];
    });
  }
  const controller = currentApprovedController(responsibilities, approval.decision, activity, context, asOf);
  if (Option.isNone(controller)) {
    return failCoverage(() => controllerFailureStages(responsibilities, approval.decision, activity, context, asOf));
  }
  const profileExportFields = ProfileExportFieldSchema.literals.filter((field) =>
    fieldCovered(field, activity, context),
  );
  const profileExportValidUntil = disclosureDeadline(context, evidence, approval, activity, controller.value, asOf);
  return profileExportFields.length > 0 && instantMillis(profileExportValidUntil) > instantMillis(asOf)
    ? Effect.succeed({ profileExportFields, profileExportValidUntil })
    : failCoverage(() => [
        ...(profileExportFields.length === 0 ? fieldFailureStages(activity, context) : []),
        ...failedChecks([['coverage-deadline-expired', instantMillis(profileExportValidUntil) > instantMillis(asOf)]]),
      ]);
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
    return yield* failCoverage(() => ['coverage-scope-mismatch']);
  }
  const encodedScope = yield* encodeScope(context.applicabilityAuthority.scope).pipe(
    Effect.mapError(unavailable),
    Effect.tapError(() => traceCoverageStages(() => ['coverage-scope-encoding-unavailable'])),
  );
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
    .pipe(
      Effect.mapError(unavailable),
      Effect.tapError(() => traceCoverageStages(() => ['coverage-activity-query-unavailable'])),
    );
  if (rows.length > 4096) {
    return yield* failCoverage(() => ['coverage-activity-row-bound-exceeded']);
  }
  const activities = yield* Schema.decodeUnknownEffect(Schema.Array(ProcessingActivitySchema))(
    rows.map(({ record }) => record),
  ).pipe(
    Effect.mapError(unavailable),
    Effect.tapError(() => traceCoverageStages(() => ['coverage-activity-decoding-unavailable'])),
  );
  const responsibilities = yield* repository.listResponsibilities(scope.tenantId, scope.legalEntityId).pipe(
    Effect.mapError(unavailable),
    Effect.tapError(() => traceCoverageStages(() => ['coverage-responsibilities-unavailable'])),
  );
  return yield* resolveCustomerProfileExportFields(activities, context, evidence, asOf, approval, responsibilities);
});
