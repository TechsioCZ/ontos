import {
  checkPreparedSubjectValidity,
  resolvePreparedSubjectParty,
  validatePreparedSubjectIntent,
  validateRetainedSubjectWriteIntent,
  privacySubjectPreparationScopeMatches,
} from './privacy-subject-preparation.ts';
import type { PreparedPrivacySubject } from './privacy-subject-preparation.ts';
import { PrivacySubjectPartyOwner, privacySubjectPartyOwnerUnavailable } from './privacy-subject-party-owner.ts';
import { privacyOperationPersistenceFailureCode } from './privacy-operation-persistence-error.ts';
import { PrivacyOperationRepository, PrivacyOperationPersistenceError } from './privacy-operation-repository.ts';
import type { PrivacyOperationRepositoryService } from './privacy-operation-repository.ts';
import type { DataAccessEventInput, OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { capturePrivacyRead } from './privacy-read-evidence.ts';
import { batchEligibilityFacts } from './privacy-eligibility-facts-batch.ts';
import type { EligibilityFacts, EligibilityFactsQuery } from './privacy-eligibility-facts-batch.ts';
import { OperationContextUnavailable, trustedNow } from '@app/core-runtime';
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { Array as Arr, DateTime, Effect, Option, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import {
  AntiResurrectionProtectionSchema,
  createAntiResurrectionProtection,
} from '../../shared/domain/anti-resurrection.ts';
import {
  DsrDeliveryAccessSchema,
  DsrDeliveryEvidenceSchema,
  TemporaryDsrExportSchema,
  isSuccessfulDelivery,
} from '../../shared/domain/dsr-delivery-access.ts';
import type {
  DsrDeliveryAccess,
  DsrDeliveryAccessAuthorityResult,
  DsrDeliveryEvidence,
} from '../../shared/domain/dsr-delivery-access.ts';
import {
  createExternalObligation,
  ExternalObligationSchema,
  reviseExternalObligation,
} from '../../shared/domain/external-obligations.ts';
import { OwnerContributionSchema } from '../../shared/domain/owner-contribution.ts';
import {
  PrivacyApplicabilityDecisionSchema,
  PrivacyApplicabilityEligibilityAuthorityResultSchema,
  PrivacyApplicabilityPolicySchema,
  privacyApplicabilityDecisionsAreEquivalent,
  resolveCurrentPrivacyApplicabilityForProcessingScope,
} from '../../shared/domain/privacy-applicability.ts';
import {
  ConsentDecisionSchema,
  validateConsentDecision,
  validateRetainedConsentWithdrawal,
} from '../../shared/domain/privacy-consent-decision.ts';
import { loadPurposeVersions } from './processing-purpose-postgres-repository.ts';
import type { ConsentCurrentResolution, ConsentDecision } from '../../shared/domain/privacy-consent-decision.ts';
import type { ConsentMaterialDimension } from '../../shared/domain/privacy-consent-scope.ts';
import { ConsentScopeSchema } from '../../shared/domain/privacy-consent-scope.ts';
import {
  marketingConsentNoticeCoversScope,
  marketingConsentNoticeFacts,
} from '../../shared/domain/privacy-marketing-consent-notice.ts';
import {
  DsrCaseSchema,
  DsrDeadlineSchema,
  StoredDsrDeadlineSchema,
  dsrDeadlineHistory,
  DsrOwnerTaskSchema,
  applyDsrCaseLifecycleMutation,
  canCloseDsrCase,
  canFinalizeDsrResponse,
  hasValidDsrOwnerTaskAuthorityProvenance,
  isDsrDeliveryEvidenceNewerThanResponse,
  materializeDsrResponse,
  materializeDsrOwnerTaskAuthorityProvenance,
  resolveCurrentDsrResolver,
  sameDsrExactScopeRefs,
  sameDsrReferenceSet,
  validateDsrCaseLifecycleTransition,
  validateDsrOwnerInventoryAuthorityScope,
  validateDsrOwnerTaskAuthorityResult,
  validateDsrSubstantiveDecisionAuthorityResult,
  validateDsrResponseCoverage,
  DsrResolverAssignmentSchema,
  DsrResponseSchema,
  DsrSubstantiveDecisionSchema,
  DsrVerificationSchema,
} from '../../shared/domain/privacy-dsr.ts';
import { PrivacyLegalBasisAssignmentSchema } from '../../shared/domain/privacy-legal-basis.ts';
import {
  isSameOwnerExecutionReceipt,
  OwnerExecutionOutcomeSchema,
  PrivacyMeasureHandoffSchema,
  validateOwnerExecutionAuthorityResult,
} from '../../shared/domain/privacy-measure-handoff.ts';
import type {
  OwnerExecutionAuthorityResult,
  OwnerExecutionOutcomeRequest,
} from '../../shared/domain/privacy-measure-handoff.ts';
import type {
  DsrCase,
  DsrCaseLifecycleMutation,
  DsrDeadlineHistory,
  DsrOwnerInventoryAuthorityResult,
  DsrOwnerTask,
  DsrOwnerTaskAuthorityResult,
  DsrOwnerTaskRequest,
  DsrResolverAssignment,
  DsrResponse,
  DsrSubstantiveDecision,
  DsrVerification,
} from '../../shared/domain/privacy-dsr.ts';
import {
  comparePrivacyNoticeInstants,
  PrivacyNoticeVersionSchema,
} from '../../shared/domain/privacy-notice-version.ts';
import type { PrivacyNoticeVersion } from '../../shared/domain/privacy-notice-version.ts';
import { PrivacyNoticeProvisionSchema, isProofOfProvision } from '../../shared/domain/privacy-notice-provision.ts';
import type { PrivacyNoticeProvision } from '../../shared/domain/privacy-notice-provision.ts';
import {
  PrivacyEligibilityEvidenceSchema,
  currentProcessingIntervention,
  PrivacyProcessingInterventionSchema,
  validatePrivacyApplicabilityEligibilityAuthorityResult,
} from '../../shared/domain/privacy-processing-eligibility.ts';
import type {
  IntendedProcessingScope,
  PrivacyInputCurrentness,
  PrivacyProcessingIntervention,
  ProcessingInterventionAuthorityResult,
  StandingInterventionUse,
} from '../../shared/domain/privacy-processing-eligibility.ts';
import type { ProcessedRetentionEvaluationWork } from '../../shared/domain/privacy-retention-disposition.ts';
import { PrivacyResponsibilityAssignmentSchema } from '../../shared/domain/privacy-responsibility-assignment.ts';
import {
  ProcessedRetentionEvaluationWorkSchema,
  PrivacyDispositionDecisionSchema,
  PrivacyLegalHoldSchema,
  RetentionEvaluationSchema,
  RetentionEvaluationWorkSchema,
  RetentionExceptionSchema,
  isTimedRetentionProtectionActive,
  prepareRetentionEvaluationWork,
  validateDispositionDecisionAuthorityResult,
  validateRetentionEvaluationAgainstWork,
} from '../../shared/domain/privacy-retention-disposition.ts';
import {
  AuthoritativePrivacyRetentionRuleVersionSchema,
  PrivacyRetentionRuleVersionSchema,
  validatePrivacyRetentionRuleVersion,
} from '../../shared/domain/privacy-retention-rule.ts';
import type { AuthoritativePrivacyRetentionRuleVersion } from '../../shared/domain/privacy-retention-rule.ts';
import {
  arePrivacyInstantsEqual,
  isPrivacyInstantAfter,
  isPrivacyInstantAtOrBefore,
  PrivacySubjectRecordSchema,
  privacySourceSubjectIdentityKey,
  RepresentationSchema,
} from '../../shared/domain/privacy-subject.ts';
import { PrivacySubjectRefSchema } from '../../shared/resources/privacy-subject.ts';
import { ProcessingPurposeRefSchema } from '../../shared/resources/processing-purpose.ts';
import {
  antiResurrectionProtections,
  applicabilityDecisions,
  applicabilityPolicies,
  consentDecisions,
  consentScopeBindings,
  dispositionDecisions,
  dsrCases,
  dsrDeadlines,
  dsrDeliveryAccess,
  dsrDeliveryEvidence,
  dsrOwnerTasks,
  dsrResolverAssignments,
  dsrResponses,
  dsrSubstantiveDecisions,
  dsrVerifications,
  eligibilityEvidence,
  externalObligations,
  legalBasisAssignments,
  legalHolds,
  noticeProvisions,
  noticeVersions,
  ownerContributions,
  ownerExecutionOutcomes,
  privacyRepresentations,
  privacyMeasureDispatches,
  privacySubjects,
  processingPurposes,
  purposeVersions,
  processingInterventions,
  responsibilityAssignments,
  retentionEvaluationWork,
  retentionExceptions,
  retentionRules,
  temporaryDsrExports,
} from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
const DSR_RESOLVER_ASSIGNMENT_LABEL = 'DSR Resolver Assignment';
const DSR_CASE_INCOMPLETE_MESSAGE = 'DSR Case cannot be responded or closed before every obligation is complete';
const PRIVACY_MODULE_ID = 'privacy.core' as const;

const failure = (
  code: PrivacyOperationPersistenceError['code'],
  reason: string,
  cause?: unknown,
): PrivacyOperationPersistenceError => {
  const error = new PrivacyOperationPersistenceError({ code, reason });
  if (cause !== undefined) {
    Object.defineProperty(error, 'cause', { configurable: true, value: cause });
  }
  return error;
};

const PRIVACY_SUBJECT_LABEL = 'Privacy Subject';

const persistenceFailure = (reason: string, cause?: unknown): PrivacyOperationPersistenceError =>
  failure(privacyOperationPersistenceFailureCode(cause), reason, cause);

const date = (value: string): Date => DateTime.toDateUtc(DateTime.makeUnsafe(value));

const privacySubjectRefEquivalent = Schema.toEquivalence(PrivacySubjectRefSchema);
const processingPurposeRefEquivalent = Schema.toEquivalence(ProcessingPurposeRefSchema);

const noticeFactMatches = (
  notice: PrivacyNoticeVersion,
  dimension: PrivacyNoticeVersion['applicableScope']['facts'][number]['dimension'],
  value: string,
): boolean => {
  const values: string[] = [];
  for (const fact of notice.applicableScope.facts) {
    if (fact.dimension === dimension) {
      values.push(fact.value);
    }
  }
  return values.length === 1 && values[0] === value;
};

const noticeDimensionByConsentKind = {
  COMMUNICATION_CHANNEL: 'CHANNEL',
  JURISDICTION: 'JURISDICTION',
  SITE: 'SITE',
  TECHNOLOGY_CATEGORY: 'CATEGORY',
  TECHNOLOGY_PROVIDER_SET: null,
} as const;

const materialDimensionMatchesNotice = (dimension: ConsentMaterialDimension, notice: PrivacyNoticeVersion): boolean => {
  const noticeDimension = noticeDimensionByConsentKind[dimension.kind];
  if (noticeDimension === null) {
    // Notice applicability has no provider-set dimension, so this cannot be proven exactly yet.
    return false;
  }
  return noticeFactMatches(notice, noticeDimension, dimension.value);
};

const noticeEvidenceMatchesConsent = (
  provision: PrivacyNoticeProvision,
  notice: PrivacyNoticeVersion,
  decision: ConsentDecision,
): boolean => {
  const { channelProof: proof } = provision;
  const { scope } = decision;
  if (proof === null || proof === undefined) {
    return false;
  }
  const provisionMatches = [
    isProofOfProvision(provision.outcome) && provision.privacySubjectRef === scope.privacySubjectRef.resourceId,
    provision.controllerRef === scope.controllerRef,
    provision.processingPurposeRef === scope.processingPurposeRef.resourceId,
    provision.processingScopeRef === scope.scopeRef,
    provision.noticeVersionRef === notice.versionId,
    provision.providedLanguage === notice.language,
  ].every(Boolean);
  // A marketing Consent Notice names no Subject or scope: its Provision binds it to them (#332).
  const noticeMatches =
    marketingConsentNoticeFacts(notice) === undefined
      ? [
          notice.applicableScope.processingScopeRef.scopeId === scope.scopeRef,
          noticeFactMatches(notice, 'PRIVACY_SUBJECT', scope.privacySubjectRef.resourceId) &&
            noticeFactMatches(notice, 'CONTROLLER_SCOPE', scope.controllerRef),
          noticeFactMatches(notice, 'PROCESSING_PURPOSE', scope.processingPurposeRef.resourceId),
          noticeFactMatches(notice, 'PROCESSING_PURPOSE_VERSION', scope.purposeVersionRef),
        ].every(Boolean)
      : marketingConsentNoticeCoversScope(notice, scope) &&
        proof.proofKind === 'INTERACTIVE_ACKNOWLEDGEMENT' &&
        proof.businessInteractionRef !== null;
  const proofMatches = [
    proof.privacySubjectRef === provision.privacySubjectRef && proof.controllerRef === provision.controllerRef,
    proof.processingPurposeRef === provision.processingPurposeRef,
    proof.processingScopeRef === provision.processingScopeRef,
    proof.noticeVersionRef === provision.noticeVersionRef,
    proof.providedLanguage === provision.providedLanguage,
    proof.businessInteractionRef === provision.businessInteractionRef,
    proof.proofKind !== 'INTERACTIVE_ACKNOWLEDGEMENT' || provision.businessInteractionRef !== null,
  ].every(Boolean);
  return (
    provisionMatches &&
    noticeMatches &&
    proofMatches &&
    scope.materialDimensions.every((dimension) => materialDimensionMatchesNotice(dimension, notice))
  );
};

const noticeEvidenceRefMatchesConsent = (
  evidenceRef: string,
  provisions: readonly PrivacyNoticeProvision[],
  notices: readonly PrivacyNoticeVersion[],
  decision: ConsentDecision,
): boolean => {
  const matchingProvisions = provisions.filter(
    (provision) => provision.provisionId === evidenceRef || provision.evidenceRef === evidenceRef,
  );
  if (matchingProvisions.length !== 1) {
    return false;
  }
  const [provision] = matchingProvisions;
  if (provision === undefined) {
    return false;
  }
  const matchingNotices = notices.filter(({ versionId }) => versionId === provision.noticeVersionRef);
  const [notice] = matchingNotices;
  return matchingNotices.length === 1 && notice !== undefined
    ? noticeEvidenceMatchesConsent(provision, notice, decision)
    : false;
};

const retentionRuleMatchesWork = (
  rule: AuthoritativePrivacyRetentionRuleVersion,
  row: Readonly<{
    readonly effectiveFrom: Date;
    readonly effectiveTo: Date | null;
    readonly ruleRef: string;
    readonly ruleVersion: number;
  }>,
  work: ProcessedRetentionEvaluationWork,
): boolean => {
  const effectiveTo = Option.getOrUndefined(rule.effectiveTo);
  const evidenceRefsMatch =
    rule.evidenceRefs.length === work.evidenceRefs.length &&
    rule.evidenceRefs.toSorted().every((ref, index) => ref === work.evidenceRefs.toSorted()[index]);
  return (
    [
      rule.ruleRef === work.ruleRef,
      rule.ruleVersion === work.ruleVersion,
      rule.ruleVersionId === work.ruleVersionId,
      rule.contentScopeRef === work.contentScopeRefs[0],
      rule.controllerRef === work.controllerRef,
      rule.dispositionOutcome === work.dispositionOutcome,
      rule.policyRef === work.policyRef,
      rule.policyVersion === work.policyVersion,
      rule.provenanceRef === work.provenanceRef,
      rule.businessStartAt === work.businessStartAt,
      evidenceRefsMatch,
    ].every(Boolean) &&
    rule.ruleRef === row.ruleRef &&
    rule.ruleVersion === row.ruleVersion &&
    date(rule.effectiveFrom).getTime() === row.effectiveFrom.getTime() &&
    (effectiveTo === undefined ? null : date(effectiveTo).getTime()) ===
      (row.effectiveTo === null ? null : row.effectiveTo.getTime())
  );
};

const conflict = (reason: string): PrivacyOperationPersistenceError => failure('privacy_operation_conflict', reason);
const notFound = (reason: string): PrivacyOperationPersistenceError => failure('privacy_operation_not_found', reason);
const scopeMismatch = (reason: string): PrivacyOperationPersistenceError =>
  failure('privacy_operation_scope_mismatch', reason);

const scopeUnavailable = () =>
  new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'Privacy operations require a trusted Legal Entity scope',
  });

const iso = (value: Date): string => DateTime.formatIso(DateTime.fromDateUnsafe(value));
const optionalDate = (value: Option.Option<string>): Date | null =>
  Option.match(value, { onNone: () => null, onSome: date });

type StoredPrivacyRecord = Schema.Schema.Type<typeof Schema.Unknown>;

const decode = <A, I>(schema: Schema.Codec<A, I>, value: StoredPrivacyRecord, label: string) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError((cause) => persistenceFailure(`Stored ${label} could not be decoded`, cause)),
  );

const decodeAll = <A, I>(schema: Schema.Codec<A, I>, rows: readonly StoredPrivacyRecord[], label: string) =>
  Effect.forEach(rows, (row) => decode(schema, row, label), { concurrency: 1 });

// Values reach this boundary only after their public schemas decoded them. Keeping the
// synchronous encoder outside Effect generators avoids turning impossible encode failures
// into undeclared defects while still writing the canonical JSON representation.
const encode = <A, I>(schema: Schema.Codec<A, I>, value: A): I => Result.getOrThrow(Schema.encodeResult(schema)(value));

const DSR_OWNER_TASK_LABEL = 'DSR Owner Task';
/** Keeps every `IN (...)` reference list far below PostgreSQL's 65,535 bind-parameter ceiling. */
export const DSR_READ_REFERENCE_BATCH_SIZE = 400;

interface MutableDsrWorkflow {
  deadlines: DsrDeadlineHistory[];
  decisions: DsrSubstantiveDecision[];
  resolverAssignments: DsrResolverAssignment[];
  responses: DsrResponse[];
  tasks: DsrOwnerTask[];
  verifications: DsrVerification[];
}

const emptyDsrWorkflow = (): MutableDsrWorkflow => ({
  deadlines: [],
  decisions: [],
  resolverAssignments: [],
  responses: [],
  tasks: [],
  verifications: [],
});

const consentEquivalent = Schema.toEquivalence(ConsentDecisionSchema);
const retentionWorkEquivalent = Schema.toEquivalence(RetentionEvaluationWorkSchema);
const applicabilityPolicyEquivalent = Schema.toEquivalence(PrivacyApplicabilityPolicySchema);
const representationEquivalent = Schema.toEquivalence(RepresentationSchema);
const interventionEquivalent = Schema.toEquivalence(PrivacyProcessingInterventionSchema);
const ownerContributionEquivalent = Schema.toEquivalence(OwnerContributionSchema);
const dsrVerificationEquivalent = Schema.toEquivalence(DsrVerificationSchema);
const dsrResolverEquivalent = Schema.toEquivalence(DsrResolverAssignmentSchema);
const dsrDeadlineEquivalent = Schema.toEquivalence(DsrDeadlineSchema);
const dsrDecisionEquivalent = Schema.toEquivalence(DsrSubstantiveDecisionSchema);
const dsrResponseEquivalent = Schema.toEquivalence(DsrResponseSchema);
const dsrTaskEquivalent = Schema.toEquivalence(DsrOwnerTaskSchema);
const deliveryEvidenceEquivalent = Schema.toEquivalence(DsrDeliveryEvidenceSchema);
const temporaryExportEquivalent = Schema.toEquivalence(TemporaryDsrExportSchema);
const DSR_DELIVERY_EVIDENCE_LABEL = 'DSR Delivery Evidence';

const latestRecordsByRef = <
  Row extends { readonly record: StoredPrivacyRecord; readonly recordedAt: Date; readonly ref: string },
>(
  rows: readonly Row[],
): ReadonlyMap<string, StoredPrivacyRecord> => {
  const latest = new Map<string, StoredPrivacyRecord>();
  for (const row of rows.toSorted((left, right) => left.recordedAt.getTime() - right.recordedAt.getTime())) {
    latest.set(row.ref, row.record);
  }
  return latest;
};

const authoritativeCurrentness = (
  observedAt: string,
  revision: string,
  sourceRef: string,
  validUntil?: string,
): PrivacyInputCurrentness =>
  validUntil === undefined
    ? { authoritative: true, observedAt, revision, sourceRef }
    : { authoritative: true, observedAt, revision, sourceRef, validUntil };

const unavailableCurrentness = (asOf: string, revision: string, sourceRef: string): PrivacyInputCurrentness => ({
  authoritative: false,
  observedAt: asOf,
  revision,
  sourceRef,
});

const resolveCurrentConsent = (history: readonly ConsentDecision[]): ConsentCurrentResolution => {
  if (history.length === 0) {
    return { outcome: 'ABSENT' };
  }
  const firstSubject = history[0]?.scope.privacySubjectRef;
  if (
    firstSubject !== undefined &&
    history.some(({ scope }) => !privacySubjectRefEquivalent(scope.privacySubjectRef, firstSubject))
  ) {
    return { decisions: history, outcome: 'CONFLICT', reason: 'SUBJECT_BINDING_CONFLICT' };
  }
  const ordered = history.toSorted((left, right) =>
    `${left.effectiveAt}\u0000${left.recordedAt}\u0000${left.decisionId}`.localeCompare(
      `${right.effectiveAt}\u0000${right.recordedAt}\u0000${right.decisionId}`,
    ),
  );
  const latestEffectiveAt = ordered.at(-1)?.effectiveAt;
  const latest = ordered.filter(({ effectiveAt }) => effectiveAt === latestEffectiveAt);
  const first = latest.at(0);
  if (
    first === undefined ||
    latest.some(
      (candidate) =>
        candidate.decision !== first.decision ||
        !Schema.toEquivalence(ConsentScopeSchema)(candidate.scope, first.scope),
    )
  ) {
    return {
      decisions: latest,
      outcome: 'CONFLICT',
      reason: 'SAME_EFFECTIVE_TIME',
    };
  }
  return { decision: first, outcome: 'CURRENT' };
};

const dsrOwnerTaskIdentityMatches = (left: DsrOwnerTask, right: DsrOwnerTask): boolean =>
  left.idempotencyKey === right.idempotencyKey &&
  left.caseRef === right.caseRef &&
  left.controllerRef === right.controllerRef &&
  left.taskRef === right.taskRef &&
  sameDsrExactScopeRefs(left.exactScopeRefs, right.exactScopeRefs) &&
  left.ownerModuleId === right.ownerModuleId &&
  left.right === right.right;

const materializeDsrDeliveryAccess = (authorityResult: DsrDeliveryAccessAuthorityResult): DsrDeliveryAccess => ({
  ...authorityResult.access,
  authorityRef: authorityResult.authorityRef,
  evidenceRefs: [...authorityResult.evidenceRefs],
  receiptRef: authorityResult.receiptRef,
});

const dsrDeliveryAccessAuthorityMatches = (
  authorityResult: DsrDeliveryAccessAuthorityResult,
  access: DsrDeliveryAccess,
  actionInvocationId: string,
  tenantId: string,
  legalEntityId: string,
): boolean =>
  [
    authorityResult.actionInvocationId === actionInvocationId,
    authorityResult.tenantId === tenantId,
    authorityResult.legalEntityId === legalEntityId,
    authorityResult.issuedAt === access.issuedAt,
    authorityResult.caseRef === access.caseRef,
    authorityResult.controllerRef === access.controllerRef,
    authorityResult.authorityRef.length > 0,
    authorityResult.receiptRef.length > 0,
    authorityResult.evidenceRefs.length > 0,
  ].every(Boolean);

const interventionUsePredicate = (scope: IntendedProcessingScope, standing?: StandingInterventionUse) => {
  if (standing === undefined) {
    return eq(processingInterventions.processingScopeRef, scope.processingScopeRef.scopeId);
  }
  return and(
    inArray(
      sql<string>`${processingInterventions.interventionRecord}->'scope'->'subjectRef'->>'resourceId'`,
      standing.subjectIds,
    ),
    or(
      inArray(
        processingInterventions.processingScopeRef,
        [scope, ...standing.priorScopes].map((prior) => prior.processingScopeRef.scopeId),
      ),
      and(
        eq(sql<string>`${processingInterventions.interventionRecord}->'scope'->>'operation'`, standing.operation),
        eq(sql<string>`${processingInterventions.interventionRecord}->'scope'->>'controllerRef'`, scope.controllerRef),
      ),
    ),
  );
};

const processingInterventionAuthorityMatches = (
  authorityResult: ProcessingInterventionAuthorityResult,
  actionInvocationId: string,
  tenantId: string,
  legalEntityId: string,
): boolean =>
  [
    authorityResult.actionInvocationId === actionInvocationId,
    authorityResult.tenantId === tenantId,
    authorityResult.legalEntityId === legalEntityId,
    authorityResult.authorityRef.length > 0,
    authorityResult.intervention.scope.subjectRef.tenantId === tenantId,
    authorityResult.intervention.scope.subjectRef.resourceId.length > 0,
    authorityResult.intervention.currentness.authoritative,
  ].every(Boolean);

const dsrFinalResponseIsCurrent = (input: {
  readonly caseRecord: DsrCase;
  readonly decisions: readonly DsrSubstantiveDecision[];
  readonly deliveryEvidence: DsrDeliveryEvidence;
  readonly laterDecisions: readonly { readonly decidedAt: Date }[];
  readonly laterEvidence: readonly DsrDeliveryEvidence[];
  readonly laterTasks: readonly { readonly updatedAt: Date }[];
  readonly ownerInventory: DsrOwnerInventoryAuthorityResult;
  readonly response: DsrResponse;
  readonly tasks: readonly DsrOwnerTask[];
}): boolean =>
  [
    !input.laterDecisions.some(({ decidedAt }) =>
      isPrivacyInstantAfter(DateTime.formatIso(DateTime.fromDateUnsafe(decidedAt)), input.response.createdAt),
    ),
    !input.laterTasks.some(({ updatedAt }) =>
      isPrivacyInstantAfter(DateTime.formatIso(DateTime.fromDateUnsafe(updatedAt)), input.response.createdAt),
    ),
    !input.laterEvidence.some((candidate) => isDsrDeliveryEvidenceNewerThanResponse(input.response, candidate)),
  ].every(Boolean) &&
  canFinalizeDsrResponse({
    caseRecord: input.caseRecord,
    decisions: input.decisions,
    deliveryEvidence: input.deliveryEvidence,
    ownerInventory: input.ownerInventory,
    response: input.response,
    tasks: input.tasks,
  });

const privacyMeasureHandoffLabel = 'Privacy Measure Handoff';
const consentDecisionLabel = 'Consent Decision';

const materializeAndValidateDsrOwnerTask = (
  tenantId: string,
  legalEntityId: string,
  authority: DsrOwnerTaskAuthorityResult,
): Effect.Effect<
  { readonly request: DsrOwnerTaskRequest; readonly task: DsrOwnerTask },
  PrivacyOperationPersistenceError
> => {
  const task: DsrOwnerTask = {
    ...authority.task,
    authorityProvenance: materializeDsrOwnerTaskAuthorityProvenance(authority),
  };
  if (!hasValidDsrOwnerTaskAuthorityProvenance(task)) {
    return Effect.fail(conflict('DSR Owner Task authority provenance is incomplete or inconsistent'));
  }
  const request: DsrOwnerTaskRequest = {
    caseRef: task.caseRef,
    controllerRef: task.controllerRef,
    exactScopeRefs: task.exactScopeRefs,
    idempotencyKey: task.idempotencyKey,
    ownerModuleId: task.ownerModuleId,
    right: task.right,
    taskRef: task.taskRef,
  };
  const authorityError = validateDsrOwnerTaskAuthorityResult(request, authority, tenantId, legalEntityId);
  return authorityError === undefined ? Effect.succeed({ request, task }) : Effect.fail(conflict(authorityError));
};

/** Selects one query's facts from batch rows; row order is the statement order. */
const eligibilityFactsForQuery = (
  rows: Pick<EligibilityFacts, 'applicabilityRows' | 'basisHistory'> & {
    readonly consentRows: readonly { readonly record: StoredPrivacyRecord; readonly scopeRef: string }[];
    readonly interventionRows: readonly { readonly matches: string; readonly record: StoredPrivacyRecord }[];
  },
  { decisionRef, intendedScope }: EligibilityFactsQuery,
  index: number,
): Effect.Effect<EligibilityFacts, PrivacyOperationPersistenceError> => {
  const consentRecords = rows.consentRows.flatMap(({ record, scopeRef }) =>
    scopeRef === intendedScope.processingScopeRef.scopeId ? [record] : [],
  );
  return decodeAll(ConsentDecisionSchema, consentRecords, consentDecisionLabel).pipe(
    Effect.map((history) => ({
      applicabilityRows: rows.applicabilityRows.filter(({ decisionId }) => decisionId === decisionRef),
      basisHistory: rows.basisHistory,
      consentResolution: resolveCurrentConsent(history),
      interventionRows: rows.interventionRows.filter(({ matches }) => matches[index] === '1'),
    })),
  );
};

const makeRepository = Effect.fn('PrivacyOperationPostgresRepository.make')(function* makeRepositoryEffect(
  transaction: ScopedTransaction,
  configuration: {
    readonly batchEligibility?: true;
    readonly readEvidence?: DataAccessEventInput[] | undefined;
    readonly scope: OperationalScope;
    readonly subjectPreparation?: PreparedPrivacySubject;
  },
): Effect.fn.Return<PrivacyOperationRepositoryService, never, SecureRandom.SecureRandom> {
  const { scope: trustedScope, subjectPreparation } = configuration;
  const partyOwner = Option.getOrElse(
    yield* Effect.serviceOption(PrivacySubjectPartyOwner),
    () => privacySubjectPartyOwnerUnavailable,
  );
  const crypto = yield* SecureRandom.SecureRandom;
  const assertScope = (tenantId: string, legalEntityId: string) =>
    tenantId === trustedScope.tenantId && legalEntityId === trustedScope.legalEntityId
      ? Effect.void
      : Effect.fail(scopeMismatch('Privacy request scope does not match the trusted operation scope'));

  const resolveSourceSubjectReference: PrivacyOperationRepositoryService['resolveSourceSubjectReference'] = Effect.fn(
    'PrivacyOperationPostgresRepository.resolveSourceSubjectReference',
  )(function* resolveSourceSubject(tenantId, legalEntityId, admission) {
    yield* assertScope(tenantId, legalEntityId);
    if (admission.sourceSubjectRef.tenantId !== tenantId) {
      return yield* conflict('Source Subject admission must share its trusted tenant');
    }
    const [row] = yield* transaction
      .select({ record: privacySubjects.subjectRecord })
      .from(privacySubjects)
      .where(
        and(
          eq(privacySubjects.tenantId, tenantId),
          eq(privacySubjects.legalEntityId, legalEntityId),
          eq(privacySubjects.privacySubjectId, admission.sourceSubjectRef.resourceId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => persistenceFailure('Source Subject admission could not be resolved', cause)));
    if (row === undefined) {
      return yield* notFound('The exact Source Subject admission was not found');
    }
    const record = yield* decode(PrivacySubjectRecordSchema, row.record, 'Source Subject admission');
    if (record.subject.kind !== 'SOURCE_ASSERTED') {
      return yield* conflict('Source admission must reference a real SOURCE_ASSERTED Subject');
    }
    const { recordId, ...source } = record.subject.source;
    return { occurrenceId: admission.occurrenceId, recordId, source };
  });

  const listConsentHistories: PrivacyOperationRepositoryService['listConsentHistories'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listConsentHistories',
  )(function* listConsentHistoriesEffect(tenantId, legalEntityId, privacySubjectIds) {
    yield* assertScope(tenantId, legalEntityId);
    if (privacySubjectIds.length === 0) {
      return [];
    }
    const rows = yield* transaction
      .select({
        privacySubjectId: consentScopeBindings.privacySubjectId,
        record: consentDecisions.decisionRecord,
        scopeRef: consentScopeBindings.scopeRef,
      })
      .from(consentScopeBindings)
      .innerJoin(
        consentDecisions,
        and(
          eq(consentDecisions.tenantId, consentScopeBindings.tenantId),
          eq(consentDecisions.legalEntityId, consentScopeBindings.legalEntityId),
          eq(consentDecisions.scopeRef, consentScopeBindings.scopeRef),
        ),
      )
      .where(
        and(
          eq(consentScopeBindings.tenantId, tenantId),
          eq(consentScopeBindings.legalEntityId, legalEntityId),
          inArray(consentScopeBindings.privacySubjectId, [...privacySubjectIds]),
        ),
      )
      .orderBy(asc(consentScopeBindings.scopeRef), asc(consentDecisions.effectiveAt), asc(consentDecisions.recordedAt))
      .pipe(Effect.mapError((cause) => persistenceFailure('Subject Consent history could not be loaded', cause)));
    const decisions = yield* decodeAll(
      ConsentDecisionSchema,
      rows.map(({ record }) => record),
      consentDecisionLabel,
    );
    const histories = new Map<string, { readonly decisions: ConsentDecision[]; readonly privacySubjectId: string }>();
    for (const [index, { privacySubjectId, scopeRef }] of rows.entries()) {
      const decision = decisions[index];
      if (decision !== undefined) {
        const history = histories.get(scopeRef) ?? { decisions: [], privacySubjectId };
        history.decisions.push(decision);
        histories.set(scopeRef, history);
      }
    }
    return [...histories].map(([scopeRef, history]) => ({
      decisions: history.decisions,
      privacySubjectId: history.privacySubjectId,
      // A decision of another Subject than the one bound to the scope leaves nothing to claim about it.
      resolution: history.decisions.every(
        (decision) => decision.scope.privacySubjectRef.resourceId === history.privacySubjectId,
      )
        ? resolveCurrentConsent(history.decisions)
        : { decisions: history.decisions, outcome: 'CONFLICT' as const, reason: 'SUBJECT_BINDING_CONFLICT' as const },
      scopeRef,
    }));
  });

  /** The Data Subjects of one Party, through the Party index rather than every Subject of the Legal Entity. */
  const listPartySubjects: PrivacyOperationRepositoryService['listPartySubjects'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listPartySubjects',
  )(function* listPartySubjectsEffect(tenantId, legalEntityId, partyId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: privacySubjects.subjectRecord })
      .from(privacySubjects)
      .where(
        and(
          eq(privacySubjects.tenantId, tenantId),
          eq(privacySubjects.legalEntityId, legalEntityId),
          eq(privacySubjects.subjectKind, 'DATA_SUBJECT'),
          eq(sql<string>`${privacySubjects.subjectRecord}->'subject'->'partyRef'->>'resourceId'`, partyId),
        ),
      )
      .orderBy(asc(privacySubjects.createdAt))
      .pipe(Effect.mapError((cause) => persistenceFailure('Privacy Subjects of the Party could not be listed', cause)));
    return yield* decodeAll(
      PrivacySubjectRecordSchema,
      rows.map(({ record }) => record),
      PRIVACY_SUBJECT_LABEL,
    );
  });

  const listSubjects: PrivacyOperationRepositoryService['listSubjects'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listSubjects',
  )(function* listSubjectsEffect(tenantId, legalEntityId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: privacySubjects.subjectRecord })
      .from(privacySubjects)
      .where(and(eq(privacySubjects.tenantId, tenantId), eq(privacySubjects.legalEntityId, legalEntityId)))
      .orderBy(asc(privacySubjects.createdAt))
      .pipe(Effect.mapError((cause) => persistenceFailure('Privacy Subjects could not be listed', cause)));
    yield* capturePrivacyRead(configuration.readEvidence, {
      accessKind: 'list',
      queryHash: 'privacy.subject.for-scope.v1',
      resultCount: rows.length,
    });
    return yield* decodeAll(
      PrivacySubjectRecordSchema,
      rows.map(({ record }) => record),
      PRIVACY_SUBJECT_LABEL,
    );
  });

  const listResponsibilities: PrivacyOperationRepositoryService['listResponsibilities'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listResponsibilities',
  )(function* listResponsibilitiesEffect(tenantId, legalEntityId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: responsibilityAssignments.assignmentRecord })
      .from(responsibilityAssignments)
      .where(
        and(
          eq(responsibilityAssignments.tenantId, tenantId),
          eq(responsibilityAssignments.legalEntityId, legalEntityId),
        ),
      )
      .orderBy(asc(responsibilityAssignments.effectiveFrom))
      .pipe(Effect.mapError((cause) => persistenceFailure('Responsibility Assignments could not be listed', cause)));
    return yield* decodeAll(
      PrivacyResponsibilityAssignmentSchema,
      rows.map(({ record }) => record),
      'Responsibility Assignment',
    );
  });

  const listApplicabilityDecisions: PrivacyOperationRepositoryService['listApplicabilityDecisions'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listApplicabilityDecisions',
  )(function* listApplicabilityEffect(tenantId, legalEntityId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: applicabilityDecisions.decisionRecord })
      .from(applicabilityDecisions)
      .where(
        and(eq(applicabilityDecisions.tenantId, tenantId), eq(applicabilityDecisions.legalEntityId, legalEntityId)),
      )
      .orderBy(asc(applicabilityDecisions.evaluatedAt))
      .pipe(Effect.mapError((cause) => persistenceFailure('Applicability Decisions could not be listed', cause)));
    return yield* decodeAll(
      PrivacyApplicabilityDecisionSchema,
      rows.map(({ record }) => record),
      'Applicability Decision',
    );
  });

  const listApplicabilityPolicies: PrivacyOperationRepositoryService['listApplicabilityPolicies'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listApplicabilityPolicies',
  )(function* listApplicabilityPoliciesEffect(tenantId, legalEntityId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: applicabilityPolicies.policyRecord })
      .from(applicabilityPolicies)
      .where(and(eq(applicabilityPolicies.tenantId, tenantId), eq(applicabilityPolicies.legalEntityId, legalEntityId)))
      .orderBy(asc(applicabilityPolicies.effectiveFrom))
      .pipe(Effect.mapError((cause) => persistenceFailure('Applicability Policies could not be listed', cause)));
    return yield* decodeAll(
      PrivacyApplicabilityPolicySchema,
      rows.map(({ record }) => record),
      'Applicability Policy',
    );
  });

  const listRepresentations: PrivacyOperationRepositoryService['listRepresentations'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listRepresentations',
  )(function* listRepresentationsEffect(tenantId, legalEntityId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: privacyRepresentations.representationRecord })
      .from(privacyRepresentations)
      .where(
        and(eq(privacyRepresentations.tenantId, tenantId), eq(privacyRepresentations.legalEntityId, legalEntityId)),
      )
      .orderBy(asc(privacyRepresentations.validFrom))
      .pipe(Effect.mapError((cause) => persistenceFailure('Privacy Representations could not be listed', cause)));
    return yield* decodeAll(
      RepresentationSchema,
      rows.map(({ record }) => record),
      'Privacy Representation',
    );
  });

  const loadOwnerContributionBatch = (
    tenantId: string,
    legalEntityId: string,
    controllerObligationRefs: readonly string[],
  ) =>
    transaction
      .select({ record: ownerContributions.contributionRecord })
      .from(ownerContributions)
      .where(
        and(
          eq(ownerContributions.tenantId, tenantId),
          eq(ownerContributions.legalEntityId, legalEntityId),
          inArray(ownerContributions.controllerObligationRef, controllerObligationRefs),
        ),
      )
      .orderBy(asc(ownerContributions.controllerObligationRef), asc(ownerContributions.observedAt))
      .pipe(
        Effect.mapError((cause) => persistenceFailure('Owner Contributions could not be listed', cause)),
        Effect.flatMap((rows) =>
          decodeAll(
            OwnerContributionSchema,
            rows.map(({ record }) => record),
            'Owner Contribution',
          ),
        ),
      );

  const listOwnerContributionsForObligations: PrivacyOperationRepositoryService['listOwnerContributionsForObligations'] =
    Effect.fn('PrivacyOperationPostgresRepository.listOwnerContributionsForObligations')(
      function* listOwnerContributionsForObligationsEffect(tenantId, legalEntityId, controllerObligationRefs) {
        yield* assertScope(tenantId, legalEntityId);
        const refs = [...new Set(controllerObligationRefs)].toSorted();
        if (refs.length === 0) {
          return [];
        }
        const batches = yield* Effect.forEach(
          Arr.chunksOf(refs, DSR_READ_REFERENCE_BATCH_SIZE),
          (batch) => loadOwnerContributionBatch(tenantId, legalEntityId, batch),
          { concurrency: 1 },
        );
        return batches.flat();
      },
    );
  const listOwnerContributions: PrivacyOperationRepositoryService['listOwnerContributions'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listOwnerContributions',
  )(function* listOwnerContributionsEffect(tenantId, legalEntityId, controllerObligationRef) {
    return yield* listOwnerContributionsForObligations(tenantId, legalEntityId, [controllerObligationRef]);
  });

  const listLegalBasisAssignments: PrivacyOperationRepositoryService['listLegalBasisAssignments'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listLegalBasisAssignments',
  )(function* listLegalBasisEffect(tenantId, legalEntityId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: legalBasisAssignments.assignmentRecord })
      .from(legalBasisAssignments)
      .where(and(eq(legalBasisAssignments.tenantId, tenantId), eq(legalBasisAssignments.legalEntityId, legalEntityId)))
      .orderBy(asc(legalBasisAssignments.effectiveFrom))
      .pipe(Effect.mapError((cause) => persistenceFailure('Legal Basis Assignments could not be listed', cause)));
    return yield* decodeAll(
      PrivacyLegalBasisAssignmentSchema,
      rows.map(({ record }) => record),
      'Legal Basis Assignment',
    );
  });

  const listNoticeVersions: PrivacyOperationRepositoryService['listNoticeVersions'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listNoticeVersions',
  )(function* listNoticeVersionsEffect(tenantId, legalEntityId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: noticeVersions.noticeRecord })
      .from(noticeVersions)
      .where(and(eq(noticeVersions.tenantId, tenantId), eq(noticeVersions.legalEntityId, legalEntityId)))
      .orderBy(asc(noticeVersions.recordedAt))
      .pipe(Effect.mapError((cause) => persistenceFailure('Notice Versions could not be listed', cause)));
    return yield* decodeAll(
      PrivacyNoticeVersionSchema,
      rows.map(({ record }) => record),
      'Notice Version',
    );
  });

  const listRetentionRules: PrivacyOperationRepositoryService['listRetentionRules'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listRetentionRules',
  )(function* listRetentionRulesEffect(tenantId, legalEntityId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: retentionRules.ruleRecord })
      .from(retentionRules)
      .where(and(eq(retentionRules.tenantId, tenantId), eq(retentionRules.legalEntityId, legalEntityId)))
      .orderBy(asc(retentionRules.ruleRef), asc(retentionRules.ruleVersion))
      .pipe(Effect.mapError((cause) => persistenceFailure('Retention Rules could not be listed', cause)));
    return yield* decodeAll(
      PrivacyRetentionRuleVersionSchema,
      rows.map(({ record }) => record),
      'Retention Rule',
    );
  });

  const listDsrCases: PrivacyOperationRepositoryService['listDsrCases'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listDsrCases',
  )(function* listDsrCasesEffect(tenantId, legalEntityId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: dsrCases.caseRecord })
      .from(dsrCases)
      .where(and(eq(dsrCases.tenantId, tenantId), eq(dsrCases.legalEntityId, legalEntityId)))
      .orderBy(asc(dsrCases.originalReceivedAt))
      .pipe(Effect.mapError((cause) => persistenceFailure('DSR Cases could not be listed', cause)));
    return yield* decodeAll(
      DsrCaseSchema,
      rows.map(({ record }) => record),
      'DSR Case',
    );
  });

  const getDsrCase: PrivacyOperationRepositoryService['getDsrCase'] = Effect.fn(
    'PrivacyOperationPostgresRepository.getDsrCase',
  )(function* getDsrCaseEffect(tenantId, legalEntityId, caseRef) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: dsrCases.caseRecord })
      .from(dsrCases)
      .where(
        and(eq(dsrCases.tenantId, tenantId), eq(dsrCases.legalEntityId, legalEntityId), eq(dsrCases.caseRef, caseRef)),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => persistenceFailure('DSR Case could not be loaded', cause)));
    const row = rows.at(0);
    return row === undefined ? Option.none() : Option.some(yield* decode(DsrCaseSchema, row.record, 'DSR Case'));
  });

  const getPrivacyMeasureHandoff: PrivacyOperationRepositoryService['getPrivacyMeasureHandoff'] = Effect.fn(
    'PrivacyOperationPostgresRepository.getPrivacyMeasureHandoff',
  )(function* getPrivacyMeasureHandoffEffect(tenantId, legalEntityId, measureId) {
    yield* assertScope(tenantId, legalEntityId);
    const rows = yield* transaction
      .select({ record: privacyMeasureDispatches.handoffRecord })
      .from(privacyMeasureDispatches)
      .where(
        and(
          eq(privacyMeasureDispatches.tenantId, tenantId),
          eq(privacyMeasureDispatches.legalEntityId, legalEntityId),
          eq(privacyMeasureDispatches.measureId, measureId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => persistenceFailure('Privacy Measure Handoff could not be loaded', cause)));
    yield* capturePrivacyRead(configuration.readEvidence, {
      accessKind: 'read',
      queryHash: 'privacy.measure-handoff.for-scope.v1',
      resultCount: rows.length,
    });
    const row = rows.at(0);
    return row === undefined
      ? Option.none()
      : Option.some(yield* decode(PrivacyMeasureHandoffSchema, row.record, privacyMeasureHandoffLabel));
  });

  const loadDsrWorkflowBatch = Effect.fn('PrivacyOperationPostgresRepository.loadDsrWorkflowBatch')(
    function* loadDsrWorkflowBatchEffect(
      tenantId: string,
      legalEntityId: string,
      caseRefs: readonly string[],
      operationNow: string,
    ) {
      const [verificationRows, resolverRows, deadlineRows, decisionRows, taskRows, responseRows] = yield* Effect.all(
        [
          transaction
            .select({ caseRef: dsrVerifications.caseRef, record: dsrVerifications.verificationRecord })
            .from(dsrVerifications)
            .where(
              and(
                eq(dsrVerifications.tenantId, tenantId),
                eq(dsrVerifications.legalEntityId, legalEntityId),
                inArray(dsrVerifications.caseRef, caseRefs),
              ),
            ),
          transaction
            .select({ caseRef: dsrResolverAssignments.caseRef, record: dsrResolverAssignments.assignmentRecord })
            .from(dsrResolverAssignments)
            .where(
              and(
                eq(dsrResolverAssignments.tenantId, tenantId),
                eq(dsrResolverAssignments.legalEntityId, legalEntityId),
                inArray(dsrResolverAssignments.caseRef, caseRefs),
              ),
            ),
          transaction
            .select({ caseRef: dsrDeadlines.caseRef, record: dsrDeadlines.deadlineRecord })
            .from(dsrDeadlines)
            .where(
              and(
                eq(dsrDeadlines.tenantId, tenantId),
                eq(dsrDeadlines.legalEntityId, legalEntityId),
                inArray(dsrDeadlines.caseRef, caseRefs),
              ),
            ),
          transaction
            .select({ caseRef: dsrSubstantiveDecisions.caseRef, record: dsrSubstantiveDecisions.decisionRecord })
            .from(dsrSubstantiveDecisions)
            .where(
              and(
                eq(dsrSubstantiveDecisions.tenantId, tenantId),
                eq(dsrSubstantiveDecisions.legalEntityId, legalEntityId),
                inArray(dsrSubstantiveDecisions.caseRef, caseRefs),
              ),
            ),
          transaction
            .select({ caseRef: dsrOwnerTasks.caseRef, record: dsrOwnerTasks.taskRecord })
            .from(dsrOwnerTasks)
            .where(
              and(
                eq(dsrOwnerTasks.tenantId, tenantId),
                eq(dsrOwnerTasks.legalEntityId, legalEntityId),
                inArray(dsrOwnerTasks.caseRef, caseRefs),
              ),
            ),
          transaction
            .select({ caseRef: dsrResponses.caseRef, record: dsrResponses.responseRecord })
            .from(dsrResponses)
            .where(
              and(
                eq(dsrResponses.tenantId, tenantId),
                eq(dsrResponses.legalEntityId, legalEntityId),
                inArray(dsrResponses.caseRef, caseRefs),
              ),
            ),
        ],
        { concurrency: 1 },
      ).pipe(Effect.mapError((cause) => persistenceFailure('DSR workflow records could not be listed', cause)));
      const [deadlineRecords, decisionRecords, resolverRecords, responseRecords, taskRecords, verificationRecords] =
        yield* Effect.all(
          [
            decodeAll(
              StoredDsrDeadlineSchema,
              deadlineRows.map(({ record }) => record),
              'DSR Deadline',
            ),
            decodeAll(
              DsrSubstantiveDecisionSchema,
              decisionRows.map(({ record }) => record),
              'DSR Decision',
            ),
            decodeAll(
              DsrResolverAssignmentSchema,
              resolverRows.map(({ record }) => record),
              DSR_RESOLVER_ASSIGNMENT_LABEL,
            ),
            decodeAll(
              DsrResponseSchema,
              responseRows.map(({ record }) => record),
              'DSR Response',
            ),
            decodeAll(
              DsrOwnerTaskSchema,
              taskRows.map(({ record }) => record),
              DSR_OWNER_TASK_LABEL,
            ),
            decodeAll(
              DsrVerificationSchema,
              verificationRows.map(({ record }) => record),
              'DSR Verification',
            ),
          ],
          { concurrency: 1 },
        );
      if (responseRecords.some(({ createdAt }) => !isPrivacyInstantAtOrBefore(createdAt, operationNow))) {
        return yield* persistenceFailure('Stored DSR Response contains a future createdAt timestamp');
      }
      const workflows = new Map(caseRefs.map((caseRef) => [caseRef, emptyDsrWorkflow()] as const));
      const workflowFor = (caseRef: string): MutableDsrWorkflow => {
        const existing = workflows.get(caseRef);
        if (existing !== undefined) {
          return existing;
        }
        const created = emptyDsrWorkflow();
        workflows.set(caseRef, created);
        return created;
      };
      for (const [index, { caseRef }] of deadlineRows.entries()) {
        const deadline = deadlineRecords[index];
        if (deadline !== undefined) {
          workflowFor(caseRef).deadlines.push(dsrDeadlineHistory(deadline));
        }
      }
      for (const [index, { caseRef }] of decisionRows.entries()) {
        const decision = decisionRecords[index];
        if (decision !== undefined) {
          workflowFor(caseRef).decisions.push(decision);
        }
      }
      for (const [index, { caseRef }] of resolverRows.entries()) {
        const resolver = resolverRecords[index];
        if (resolver !== undefined) {
          workflowFor(caseRef).resolverAssignments.push(resolver);
        }
      }
      for (const [index, { caseRef }] of responseRows.entries()) {
        const response = responseRecords[index];
        if (response !== undefined) {
          workflowFor(caseRef).responses.push(response);
        }
      }
      for (const [index, { caseRef }] of taskRows.entries()) {
        const task = taskRecords[index];
        if (task !== undefined) {
          workflowFor(caseRef).tasks.push(task);
        }
      }
      for (const [index, { caseRef }] of verificationRows.entries()) {
        const verification = verificationRecords[index];
        if (verification !== undefined) {
          workflowFor(caseRef).verifications.push(verification);
        }
      }
      return caseRefs.map((caseRef) => ({ caseRef, workflow: workflowFor(caseRef) }));
    },
  );

  const loadDsrWorkflows = Effect.fn('PrivacyOperationPostgresRepository.loadDsrWorkflows')(
    function* loadDsrWorkflowsEffect(tenantId: string, legalEntityId: string, caseRefs: readonly string[]) {
      yield* assertScope(tenantId, legalEntityId);
      const refs = [...new Set(caseRefs)];
      if (refs.length === 0) {
        return [];
      }
      const operationNow = DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie));
      const batches = yield* Effect.forEach(
        Arr.chunksOf(refs, DSR_READ_REFERENCE_BATCH_SIZE),
        (batch) => loadDsrWorkflowBatch(tenantId, legalEntityId, batch, operationNow),
        { concurrency: 1 },
      );
      const byCase = new Map(batches.flat().map(({ caseRef, workflow }) => [caseRef, workflow] as const));
      return refs.map((caseRef) => ({ caseRef, workflow: byCase.get(caseRef) ?? emptyDsrWorkflow() }));
    },
  );

  const listDsrWorkflows: PrivacyOperationRepositoryService['listDsrWorkflows'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listDsrWorkflows',
  )(function* listDsrWorkflowsEffect(tenantId, legalEntityId, caseRefs) {
    return yield* loadDsrWorkflows(tenantId, legalEntityId, caseRefs);
  });

  const listDsrWorkflow: PrivacyOperationRepositoryService['listDsrWorkflow'] = Effect.fn(
    'PrivacyOperationPostgresRepository.listDsrWorkflow',
  )(function* listDsrWorkflowEffect(tenantId, legalEntityId, caseRef) {
    const workflows = yield* loadDsrWorkflows(tenantId, legalEntityId, [caseRef]);
    return workflows.at(0)?.workflow ?? emptyDsrWorkflow();
  });

  /** Locks the stored Case row so CLOSED cannot race a workflow fact write. */
  const requireDsrCaseForUpdate = Effect.fn('PrivacyOperationPostgresRepository.requireDsrCaseForUpdate')(
    function* requireDsrCaseForUpdateEffect(tenantId: string, legalEntityId: string, caseRef: string) {
      yield* assertScope(tenantId, legalEntityId);
      const rows = yield* transaction
        .select({ record: dsrCases.caseRecord })
        .from(dsrCases)
        .where(
          and(
            eq(dsrCases.tenantId, tenantId),
            eq(dsrCases.legalEntityId, legalEntityId),
            eq(dsrCases.caseRef, caseRef),
          ),
        )
        .for('update')
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure('DSR Case could not be locked', cause)));
      const row = rows.at(0);
      return row === undefined
        ? yield* notFound('DSR Case was not found')
        : yield* decode(DsrCaseSchema, row.record, 'DSR Case');
    },
  );

  const requireOpenDsrCase = Effect.fn('PrivacyOperationPostgresRepository.requireOpenDsrCase')(
    function* requireOpenDsrCaseEffect(tenantId: string, legalEntityId: string, caseRef: string) {
      const caseRecord = yield* requireDsrCaseForUpdate(tenantId, legalEntityId, caseRef);
      return caseRecord.status === 'CLOSED'
        ? yield* conflict('CLOSED DSR Cases are terminal and reject workflow writes')
        : caseRecord;
    },
  );

  const requireDsrDeliveryEvidenceCase = Effect.fn('PrivacyOperationPostgresRepository.requireDsrDeliveryEvidenceCase')(
    function* requireDsrDeliveryEvidenceCaseEffect(
      tenantId: string,
      legalEntityId: string,
      evidence: DsrDeliveryEvidence,
    ) {
      if (evidence.caseRef === undefined) {
        return yield* conflict('DSR Delivery Evidence requires an exact Case reference');
      }
      return yield* requireOpenDsrCase(tenantId, legalEntityId, evidence.caseRef);
    },
  );

  const loadDsrDeliveryAccess = Effect.fn('PrivacyOperationPostgresRepository.loadDsrDeliveryAccess')(
    function* loadDsrDeliveryAccessEffect(tenantId: string, legalEntityId: string, accessId: string) {
      const accessRows = yield* transaction
        .select({ record: dsrDeliveryAccess.accessRecord })
        .from(dsrDeliveryAccess)
        .where(
          and(
            eq(dsrDeliveryAccess.tenantId, tenantId),
            eq(dsrDeliveryAccess.legalEntityId, legalEntityId),
            eq(dsrDeliveryAccess.accessId, accessId),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure('DSR Delivery Access could not be loaded', cause)));
      const accessRow = accessRows.at(0);
      return accessRow === undefined
        ? yield* notFound('DSR Delivery Evidence Access was not found')
        : yield* decode(DsrDeliveryAccessSchema, accessRow.record, 'DSR Delivery Access');
    },
  );

  const validateDsrDeliveryEvidenceAccess = Effect.fn(
    'PrivacyOperationPostgresRepository.validateDsrDeliveryEvidenceAccess',
  )(function* validateDsrDeliveryEvidenceAccessEffect(
    caseRecord: DsrCase,
    access: DsrDeliveryAccess,
    evidence: DsrDeliveryEvidence,
  ) {
    if (access.caseRef !== caseRecord.caseRef) {
      return yield* conflict('DSR Delivery Evidence does not match the exact Case bound to its access');
    }
    const accessScopeRefs = new Set(access.deliveryScopeRefs);
    const matchesIssuedAccess = [
      access.deliveryOutputRef === evidence.deliveryOutputRef,
      access.deliveryOutputRevision === evidence.deliveryOutputRevision,
      access.channel === evidence.channel,
      access.recipientRef === evidence.recipientRef,
      access.representationRef === evidence.representationRef,
      evidence.deliveryScopeRefs.every((scopeRef) => accessScopeRefs.has(scopeRef)),
    ].every(Boolean);
    if (!matchesIssuedAccess) {
      return yield* conflict('DSR Delivery Evidence does not match the issued scoped access');
    }
    return yield* Effect.void;
  });

  const loadDsrDeliveryEvidenceReplay = Effect.fn('PrivacyOperationPostgresRepository.loadDsrDeliveryEvidenceReplay')(
    function* loadDsrDeliveryEvidenceReplayEffect(tenantId: string, legalEntityId: string, actionInvocationId: string) {
      const replayRows = yield* transaction
        .select({ record: dsrDeliveryEvidence.evidenceRecord })
        .from(dsrDeliveryEvidence)
        .where(
          and(
            eq(dsrDeliveryEvidence.tenantId, tenantId),
            eq(dsrDeliveryEvidence.legalEntityId, legalEntityId),
            eq(dsrDeliveryEvidence.actionInvocationId, actionInvocationId),
          ),
        )
        .limit(1)
        .pipe(
          Effect.mapError((cause) => persistenceFailure('DSR Delivery Evidence replay could not be resolved', cause)),
        );
      const replay = replayRows.at(0);
      return replay === undefined
        ? undefined
        : yield* decode(DsrDeliveryEvidenceSchema, replay.record, DSR_DELIVERY_EVIDENCE_LABEL);
    },
  );

  const loadConsentHistory = Effect.fn('PrivacyOperationPostgresRepository.loadConsentHistory')(
    function* loadConsentHistoryEffect(tenantId: string, legalEntityId: string, scopeRef: string) {
      yield* assertScope(tenantId, legalEntityId);
      const rows = yield* transaction
        .select({ record: consentDecisions.decisionRecord })
        .from(consentDecisions)
        .where(
          and(
            eq(consentDecisions.tenantId, tenantId),
            eq(consentDecisions.legalEntityId, legalEntityId),
            eq(consentDecisions.scopeRef, scopeRef),
          ),
        )
        .orderBy(asc(consentDecisions.effectiveAt), asc(consentDecisions.recordedAt))
        .pipe(Effect.mapError((cause) => persistenceFailure('Consent history could not be loaded', cause)));
      yield* capturePrivacyRead(configuration.readEvidence, {
        accessKind: 'list',
        queryHash: 'privacy.consent-history.for-scope.v1',
        resultCount: rows.length,
      });
      return yield* decodeAll(
        ConsentDecisionSchema,
        rows.map(({ record }) => record),
        consentDecisionLabel,
      );
    },
  );

  /**
   * Serializes every write to one Consent scope until the owner transaction ends, so a revision read after the lock is
   * the revision the next decision is appended to (#332, If-Match). The scope may have no row yet, hence the advisory
   * lock rather than a row lock. The key is colon-joined, never NUL-joined (PostgreSQL text holds no NUL); only the last part, the scope, is free.
   */
  const lockConsentScopeWrites = (tenantId: string, legalEntityId: string, scopeRef: string) => {
    const lockKey = ['privacy.consent-scope', tenantId, legalEntityId, scopeRef].join(':');
    return transaction
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))` })
      .from(sql`(values (1)) as privacy_consent_scope_lock_anchor(value)`)
      .pipe(
        Effect.mapError((cause) => persistenceFailure('Consent scope could not be locked', cause)),
        Effect.asVoid,
      );
  };

  const requireConsentPurpose = Effect.fn('PrivacyOperationPostgresRepository.requireConsentPurpose')(
    function* requireConsentPurposeEffect(tenantId: string, legalEntityId: string, decision: ConsentDecision) {
      const rows = yield* transaction
        .select({
          processingPurposeId: processingPurposes.processingPurposeId,
          tenantId: processingPurposes.tenantId,
          version: purposeVersions,
        })
        .from(purposeVersions)
        .innerJoin(
          processingPurposes,
          and(
            eq(processingPurposes.tenantId, purposeVersions.tenantId),
            eq(processingPurposes.legalEntityId, purposeVersions.legalEntityId),
            eq(processingPurposes.processingPurposeId, purposeVersions.processingPurposeId),
          ),
        )
        .where(
          and(
            eq(purposeVersions.tenantId, tenantId),
            eq(purposeVersions.legalEntityId, legalEntityId),
            eq(purposeVersions.purposeVersionId, decision.scope.purposeVersionRef),
            eq(processingPurposes.processingPurposeId, decision.scope.processingPurposeRef.resourceId),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure('Consent Purpose Version could not be resolved', cause)));
      const row = rows.at(0);
      const authoritativePurposeRef =
        row === undefined
          ? undefined
          : {
              moduleId: PRIVACY_MODULE_ID,
              resourceId: row.processingPurposeId,
              resourceType: 'privacy.core.processing-purpose' as const,
              tenantId: row.tenantId,
            };
      if (
        row?.version.meaning !== decision.scope.purposeMeaning ||
        authoritativePurposeRef === undefined ||
        !processingPurposeRefEquivalent(authoritativePurposeRef, decision.scope.processingPurposeRef)
      ) {
        return yield* notFound('Consent scope does not match a retained Purpose Version');
      }
      const versions = yield* loadPurposeVersions(transaction, tenantId, legalEntityId, row.processingPurposeId).pipe(
        Effect.mapError((cause) => persistenceFailure('Consent Purpose Version timeline could not be resolved', cause)),
      );
      const version = versions.find(({ versionId }) => versionId === decision.scope.purposeVersionRef);
      return version ?? (yield* notFound('Consent scope does not match a retained Purpose Version'));
    },
  );

  const requireConsentSubject = Effect.fn('PrivacyOperationPostgresRepository.requireConsentSubject')(
    function* requireConsentSubjectEffect(tenantId: string, legalEntityId: string, decision: ConsentDecision) {
      const rows = yield* transaction
        .select({ privacySubjectId: privacySubjects.privacySubjectId, tenantId: privacySubjects.tenantId })
        .from(privacySubjects)
        .where(
          and(
            eq(privacySubjects.tenantId, tenantId),
            eq(privacySubjects.legalEntityId, legalEntityId),
            eq(privacySubjects.privacySubjectId, decision.scope.privacySubjectRef.resourceId),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure('Consent Privacy Subject could not be resolved', cause)));
      const row = rows.at(0);
      const authoritativeSubjectRef =
        row === undefined
          ? undefined
          : {
              moduleId: PRIVACY_MODULE_ID,
              resourceId: row.privacySubjectId,
              resourceType: 'privacy.core.privacy-subject' as const,
              tenantId: row.tenantId,
            };
      if (
        authoritativeSubjectRef === undefined ||
        !privacySubjectRefEquivalent(authoritativeSubjectRef, decision.scope.privacySubjectRef)
      ) {
        return yield* notFound('Consent scope does not match an authoritative Privacy Subject identity');
      }
      return yield* Effect.void;
    },
  );

  const consentNoticeEvidenceIsValid = Effect.fn('PrivacyOperationPostgresRepository.consentNoticeEvidenceIsValid')(
    function* consentNoticeEvidenceIsValidEffect(tenantId: string, legalEntityId: string, decision: ConsentDecision) {
      const [provisions, notices] = yield* Effect.all(
        [
          transaction
            .select({ record: noticeProvisions.provisionRecord })
            .from(noticeProvisions)
            .where(and(eq(noticeProvisions.tenantId, tenantId), eq(noticeProvisions.legalEntityId, legalEntityId)))
            .pipe(
              Effect.mapError((cause) => persistenceFailure('Notice provision evidence could not be resolved', cause)),
              Effect.flatMap((rows) =>
                decodeAll(
                  PrivacyNoticeProvisionSchema,
                  rows.map(({ record }) => record),
                  'Notice Provision',
                ),
              ),
            ),
          transaction
            .select({ record: noticeVersions.noticeRecord })
            .from(noticeVersions)
            .where(and(eq(noticeVersions.tenantId, tenantId), eq(noticeVersions.legalEntityId, legalEntityId)))
            .pipe(
              Effect.mapError((cause) => persistenceFailure('Notice Version evidence could not be resolved', cause)),
              Effect.flatMap((rows) =>
                decodeAll(
                  PrivacyNoticeVersionSchema,
                  rows.map(({ record }) => record),
                  'Notice Version',
                ),
              ),
            ),
        ],
        { concurrency: 1 },
      );
      return decision.noticeEvidenceRefs.every((evidenceRef) =>
        noticeEvidenceRefMatchesConsent(evidenceRef, provisions, notices, decision),
      );
    },
  );

  const resolveRetentionRuleForEvaluation = Effect.fn(
    'PrivacyOperationPostgresRepository.resolveRetentionRuleForEvaluation',
  )(function* resolveRetentionRuleForEvaluationEffect(
    tenantId: string,
    legalEntityId: string,
    ruleRef: string,
    ruleVersion: number,
  ) {
    const rows = yield* transaction
      .select({
        contentScopeRef: retentionRules.contentScopeRef,
        effectiveFrom: retentionRules.effectiveFrom,
        effectiveTo: retentionRules.effectiveTo,
        record: retentionRules.ruleRecord,
        ruleRef: retentionRules.ruleRef,
        ruleVersion: retentionRules.ruleVersion,
      })
      .from(retentionRules)
      .where(
        and(
          eq(retentionRules.tenantId, tenantId),
          eq(retentionRules.legalEntityId, legalEntityId),
          eq(retentionRules.ruleRef, ruleRef),
          eq(retentionRules.ruleVersion, ruleVersion),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => persistenceFailure('Retention Rule could not be resolved', cause)));
    const row = rows.at(0);
    if (row === undefined) {
      return yield* notFound('The requested authoritative Retention Rule Version was not found');
    }
    const rule = yield* Schema.decodeUnknownEffect(AuthoritativePrivacyRetentionRuleVersionSchema)(row.record).pipe(
      Effect.mapError((cause) =>
        failure(
          'privacy_operation_conflict',
          'Retention Evaluation requires a complete authoritative Retention Rule Version',
          cause,
        ),
      ),
    );
    const effectiveTo = Option.getOrUndefined(rule.effectiveTo);
    if (
      rule.ruleRef !== row.ruleRef ||
      rule.ruleVersion !== row.ruleVersion ||
      rule.contentScopeRef !== row.contentScopeRef ||
      date(rule.effectiveFrom).getTime() !== row.effectiveFrom.getTime() ||
      (effectiveTo === undefined ? null : date(effectiveTo).getTime()) !==
        (row.effectiveTo === null ? null : row.effectiveTo.getTime())
    ) {
      return yield* conflict('Stored Retention Rule identity is inconsistent');
    }
    return rule;
  });

  const loadRetentionEvaluationWork = Effect.fn('PrivacyOperationPostgresRepository.loadRetentionEvaluationWork')(
    function* loadRetentionEvaluationWorkEffect(tenantId: string, legalEntityId: string, evaluationRef: string) {
      const rows = yield* transaction
        .select({
          evaluatedAt: retentionEvaluationWork.evaluatedAt,
          record: retentionEvaluationWork.workRecord,
          ruleRef: retentionEvaluationWork.ruleRef,
          ruleVersion: retentionEvaluationWork.ruleVersion,
          status: retentionEvaluationWork.status,
          workRef: retentionEvaluationWork.workRef,
        })
        .from(retentionEvaluationWork)
        .where(
          and(
            eq(retentionEvaluationWork.tenantId, tenantId),
            eq(retentionEvaluationWork.legalEntityId, legalEntityId),
            eq(retentionEvaluationWork.workRef, evaluationRef),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure('Retention Evaluation could not be resolved', cause)));
      const row = rows.at(0);
      if (row === undefined) {
        return yield* notFound('The requested Retention Evaluation was not found');
      }
      if (!['READY', 'BLOCKED', 'COMPLETED'].includes(row.status) || row.evaluatedAt === null) {
        return yield* conflict('Disposition Decision requires a determinate completed Retention Evaluation');
      }
      const work = yield* decode(ProcessedRetentionEvaluationWorkSchema, row.record, 'Retention Evaluation Work');
      const evaluatedAt = iso(row.evaluatedAt);
      const workEvaluatedAt = Option.match(work.evaluatedAt, {
        onNone: () => null,
        onSome: (value) => value,
      });
      if (
        work.workRef !== row.workRef ||
        work.ruleRef !== row.ruleRef ||
        work.ruleVersion !== row.ruleVersion ||
        work.status !== row.status ||
        workEvaluatedAt !== evaluatedAt
      ) {
        return yield* conflict('Retention Evaluation persisted identity or state is inconsistent');
      }
      if (work.workerEvaluation.evaluatedAt !== evaluatedAt) {
        return yield* conflict('Retention Evaluation worker time does not match persisted evaluation time');
      }
      return { evaluatedAt, row, work };
    },
  );

  const loadCurrentRetentionRule = Effect.fn('PrivacyOperationPostgresRepository.loadCurrentRetentionRule')(
    function* loadCurrentRetentionRuleEffect(
      tenantId: string,
      legalEntityId: string,
      work: ProcessedRetentionEvaluationWork,
      asOf: string,
    ) {
      const rows = yield* transaction
        .select({
          effectiveFrom: retentionRules.effectiveFrom,
          effectiveTo: retentionRules.effectiveTo,
          record: retentionRules.ruleRecord,
          ruleRef: retentionRules.ruleRef,
          ruleVersion: retentionRules.ruleVersion,
        })
        .from(retentionRules)
        .where(
          and(
            eq(retentionRules.tenantId, tenantId),
            eq(retentionRules.legalEntityId, legalEntityId),
            eq(retentionRules.ruleRef, work.ruleRef),
            eq(retentionRules.ruleVersion, work.ruleVersion),
            // The decision gate is evaluated against the current trusted instant, not the caller's timestamps.
            sql`${retentionRules.effectiveFrom} <= ${date(asOf)}`,
            sql`${retentionRules.effectiveTo} is null or ${date(asOf)} < ${retentionRules.effectiveTo}`,
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure('Current Retention Rule could not be resolved', cause)));
      const row = rows.at(0);
      if (row === undefined) {
        return yield* conflict('Disposition Decision requires a current authoritative Retention Rule');
      }
      const rule = yield* decode(AuthoritativePrivacyRetentionRuleVersionSchema, row.record, 'Current Retention Rule');
      if (!retentionRuleMatchesWork(rule, row, work)) {
        return yield* conflict('Current Retention Rule does not match the stored evaluation');
      }
      return rule;
    },
  );

  const ensureNoActiveRetentionProtections = Effect.fn(
    'PrivacyOperationPostgresRepository.ensureNoActiveRetentionProtections',
  )(function* ensureNoActiveRetentionProtectionsEffect(
    tenantId: string,
    legalEntityId: string,
    work: ProcessedRetentionEvaluationWork,
    asOf: string,
  ) {
    const [protectionRows, holdRows] = yield* Effect.all(
      [
        transaction
          .select({
            record: retentionExceptions.exceptionRecord,
            recordedAt: retentionExceptions.recordedAt,
            ref: retentionExceptions.exceptionRef,
          })
          .from(retentionExceptions)
          .where(
            and(
              eq(retentionExceptions.tenantId, tenantId),
              eq(retentionExceptions.legalEntityId, legalEntityId),
              sql`${retentionExceptions.recordedAt} <= ${date(asOf)}`,
            ),
          )
          .pipe(Effect.mapError((cause) => persistenceFailure('Retention Exceptions could not be resolved', cause))),
        transaction
          .select({ record: legalHolds.holdRecord, recordedAt: legalHolds.recordedAt, ref: legalHolds.holdRef })
          .from(legalHolds)
          .where(
            and(
              eq(legalHolds.tenantId, tenantId),
              eq(legalHolds.legalEntityId, legalEntityId),
              sql`${legalHolds.recordedAt} <= ${date(asOf)}`,
            ),
          )
          .pipe(Effect.mapError((cause) => persistenceFailure('Legal Holds could not be resolved', cause))),
      ],
      { concurrency: 1 },
    );
    const [protections, holds] = yield* Effect.all(
      [
        decodeAll(RetentionExceptionSchema, [...latestRecordsByRef(protectionRows).values()], 'Retention Exception'),
        decodeAll(PrivacyLegalHoldSchema, [...latestRecordsByRef(holdRows).values()], 'Legal Hold'),
      ],
      { concurrency: 1 },
    );
    const currentScope = new Set(work.contentScopeRefs);
    if (
      [...protections, ...holds].some(
        (protection) =>
          isTimedRetentionProtectionActive(protection, asOf) &&
          protection.contentScopeRefs.some((scopeRef) => currentScope.has(scopeRef)),
      )
    ) {
      return yield* conflict('Disposition Decision requires no current Retention Exception or Legal Hold');
    }
    return yield* Effect.void;
  });

  const resolveRetentionEvaluation: PrivacyOperationRepositoryService['resolveRetentionEvaluation'] = Effect.fn(
    'PrivacyOperationPostgresRepository.resolveRetentionEvaluation',
  )(function* resolveRetentionEvaluationEffect(tenantId, legalEntityId, evaluationRef, asOf) {
    yield* assertScope(tenantId, legalEntityId);
    const { evaluatedAt, row, work } = yield* loadRetentionEvaluationWork(tenantId, legalEntityId, evaluationRef);
    yield* loadCurrentRetentionRule(tenantId, legalEntityId, work, asOf);
    yield* ensureNoActiveRetentionProtections(tenantId, legalEntityId, work, asOf);
    const evaluationRecord = {
      blockerRefs: work.workerEvaluation.blockerRefs,
      contentScopeRefs: work.contentScopeRefs,
      controllerRef: work.workerEvaluation.controllerRef,
      evaluatedAt,
      evaluationRef: work.workerEvaluation.evaluationRef,
      evidenceRefs: work.workerEvaluation.evidenceRefs,
      outcome: work.workerEvaluation.outcome,
      policyRef: work.workerEvaluation.policyRef,
      policyVersion: work.workerEvaluation.policyVersion,
      provenanceRef: work.workerEvaluation.provenanceRef,
      ruleRef: work.ruleRef,
      ruleVersion: work.ruleVersion,
      ruleVersionId: work.ruleVersionId,
      status: row.status,
    };
    const evaluation = yield* decode(RetentionEvaluationSchema, evaluationRecord, 'Retention Evaluation');
    const validation = validateRetentionEvaluationAgainstWork(evaluation, work);
    return validation.valid ? evaluation : yield* conflict(validation.errors.join('; '));
  });

  const resolveValidatedOwnerExecutionHandoff = Effect.fn(
    'PrivacyOperationPostgresRepository.resolveValidatedOwnerExecutionHandoff',
  )(function* resolveValidatedOwnerExecutionHandoffEffect(
    tenantId: string,
    legalEntityId: string,
    request: OwnerExecutionOutcomeRequest,
    authority: OwnerExecutionAuthorityResult,
  ) {
    yield* assertScope(tenantId, legalEntityId);
    const handoff = yield* getPrivacyMeasureHandoff(tenantId, legalEntityId, request.measureId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => notFound('Privacy Measure dispatch was not found'),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );
    const authorityError = validateOwnerExecutionAuthorityResult(handoff, request, authority);
    if (authorityError !== undefined) {
      return yield* conflict(authorityError);
    }
    return handoff;
  });

  const requireDsrOwnerTaskObligation = Effect.fn('PrivacyOperationPostgresRepository.requireDsrOwnerTaskObligation')(
    function* requireDsrOwnerTaskObligationEffect(tenantId: string, legalEntityId: string, task: DsrOwnerTask) {
      const caseRecord = yield* requireOpenDsrCase(tenantId, legalEntityId, task.caseRef);
      if (
        !caseRecord.controllerObligations.some(
          (obligation) =>
            obligation.controllerRef === task.controllerRef &&
            obligation.requestedRights.includes(task.right) &&
            sameDsrExactScopeRefs(obligation.exactScopeRefs, task.exactScopeRefs),
        )
      ) {
        return yield* conflict('DSR Owner Task does not match a requested Controller-and-right obligation');
      }
      return caseRecord;
    },
  );

  const loadDsrOwnerTaskReplay = Effect.fn('PrivacyOperationPostgresRepository.loadDsrOwnerTaskReplay')(
    function* loadDsrOwnerTaskReplayEffect(tenantId: string, legalEntityId: string, actionInvocationId: string) {
      const rows = yield* transaction
        .select({ record: dsrOwnerTasks.taskRecord })
        .from(dsrOwnerTasks)
        .where(
          and(
            eq(dsrOwnerTasks.tenantId, tenantId),
            eq(dsrOwnerTasks.legalEntityId, legalEntityId),
            eq(dsrOwnerTasks.actionInvocationId, actionInvocationId),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure('DSR Owner Task replay could not be resolved', cause)));
      return rows.at(0);
    },
  );

  const loadCurrentDsrOwnerTask = Effect.fn('PrivacyOperationPostgresRepository.loadCurrentDsrOwnerTask')(
    function* loadCurrentDsrOwnerTaskEffect(tenantId: string, legalEntityId: string, taskRef: string) {
      const rows = yield* transaction
        .select({ record: dsrOwnerTasks.taskRecord })
        .from(dsrOwnerTasks)
        .where(
          and(
            eq(dsrOwnerTasks.tenantId, tenantId),
            eq(dsrOwnerTasks.legalEntityId, legalEntityId),
            eq(dsrOwnerTasks.taskId, taskRef),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure('DSR Owner Task could not be loaded', cause)));
      return rows.at(0);
    },
  );

  const insertDsrOwnerTask = Effect.fn('PrivacyOperationPostgresRepository.insertDsrOwnerTask')(
    function* insertDsrOwnerTaskEffect(
      tenantId: string,
      legalEntityId: string,
      actionInvocationId: string,
      task: DsrOwnerTask,
    ) {
      const persistedTask = { ...task, updatedAt: DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie)) };
      yield* transaction
        .insert(dsrOwnerTasks)
        .values({
          actionInvocationId,
          caseRef: task.caseRef,
          idempotencyKey: task.idempotencyKey,
          legalEntityId,
          owningCapability: task.ownerModuleId,
          status: task.status,
          taskId: task.taskRef,
          taskRecord: encode(DsrOwnerTaskSchema, persistedTask),
          tenantId,
        })
        .pipe(Effect.mapError((cause) => persistenceFailure('DSR Owner Task could not be recorded', cause)));
      return persistedTask;
    },
  );

  const updateDsrOwnerTask = Effect.fn('PrivacyOperationPostgresRepository.updateDsrOwnerTask')(
    function* updateDsrOwnerTaskEffect(
      tenantId: string,
      legalEntityId: string,
      actionInvocationId: string,
      currentRow: { readonly record: unknown },
      task: DsrOwnerTask,
    ) {
      const current = yield* decode(DsrOwnerTaskSchema, currentRow.record, DSR_OWNER_TASK_LABEL);
      if (!dsrOwnerTaskIdentityMatches(current, task)) {
        return yield* conflict('DSR Owner Task immutable identity changed');
      }
      const persistedTask = {
        ...task,
        exactScopeRefs: current.exactScopeRefs,
        updatedAt: DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie)),
      };
      yield* transaction
        .update(dsrOwnerTasks)
        .set({
          actionInvocationId,
          status: persistedTask.status,
          taskRecord: encode(DsrOwnerTaskSchema, persistedTask),
          updatedAt: date(persistedTask.updatedAt),
        })
        .where(
          and(
            eq(dsrOwnerTasks.tenantId, tenantId),
            eq(dsrOwnerTasks.legalEntityId, legalEntityId),
            eq(dsrOwnerTasks.taskId, task.taskRef),
          ),
        )
        .pipe(Effect.mapError((cause) => persistenceFailure('DSR Owner Task could not be updated', cause)));
      return persistedTask;
    },
  );

  const ensureDsrCaseClosure = Effect.fn('PrivacyOperationPostgresRepository.ensureDsrCaseClosure')(
    function* ensureDsrCaseClosureEffect(
      tenantId: string,
      legalEntityId: string,
      caseRecord: DsrCase,
      ownerInventory: DsrOwnerInventoryAuthorityResult | undefined,
    ) {
      if (ownerInventory === undefined) {
        return yield* conflict('DSR Case closure requires an authoritative Owner Inventory');
      }
      const inventoryError = validateDsrOwnerInventoryAuthorityScope(
        ownerInventory,
        caseRecord.caseRef,
        tenantId,
        legalEntityId,
        DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie)),
      );
      if (inventoryError !== undefined) {
        return yield* conflict(inventoryError);
      }
      const workflow = yield* listDsrWorkflow(tenantId, legalEntityId, caseRecord.caseRef);
      const finalResponse = workflow.responses.find(({ final }) => final);
      if (finalResponse === undefined || Option.isNone(finalResponse.deliveryEvidenceRef)) {
        return yield* conflict(DSR_CASE_INCOMPLETE_MESSAGE);
      }
      const evidenceRows = yield* transaction
        .select({ record: dsrDeliveryEvidence.evidenceRecord })
        .from(dsrDeliveryEvidence)
        .where(
          and(
            eq(dsrDeliveryEvidence.tenantId, tenantId),
            eq(dsrDeliveryEvidence.legalEntityId, legalEntityId),
            eq(dsrDeliveryEvidence.evidenceId, finalResponse.deliveryEvidenceRef.value),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure('Final DSR Response evidence could not be loaded', cause)));
      const evidenceRow = evidenceRows.at(0);
      if (evidenceRow === undefined) {
        return yield* conflict(DSR_CASE_INCOMPLETE_MESSAGE);
      }
      const [evidence, laterEvidence, laterDecisions, laterTasks] = yield* Effect.all(
        [
          decode(DsrDeliveryEvidenceSchema, evidenceRow.record, DSR_DELIVERY_EVIDENCE_LABEL),
          transaction
            .select({ record: dsrDeliveryEvidence.evidenceRecord })
            .from(dsrDeliveryEvidence)
            .where(
              and(eq(dsrDeliveryEvidence.tenantId, tenantId), eq(dsrDeliveryEvidence.legalEntityId, legalEntityId)),
            )
            .pipe(
              Effect.mapError((cause) =>
                persistenceFailure('Final DSR Response currentness could not be checked', cause),
              ),
              Effect.flatMap((rows) =>
                decodeAll(
                  DsrDeliveryEvidenceSchema,
                  rows.map(({ record }) => record),
                  DSR_DELIVERY_EVIDENCE_LABEL,
                ),
              ),
            ),
          transaction
            .select({ decidedAt: dsrSubstantiveDecisions.decidedAt })
            .from(dsrSubstantiveDecisions)
            .where(
              and(
                eq(dsrSubstantiveDecisions.tenantId, tenantId),
                eq(dsrSubstantiveDecisions.legalEntityId, legalEntityId),
                eq(dsrSubstantiveDecisions.caseRef, caseRecord.caseRef),
              ),
            )
            .pipe(
              Effect.mapError((cause) =>
                persistenceFailure('Final DSR Response decisions could not be checked', cause),
              ),
            ),
          transaction
            .select({ updatedAt: dsrOwnerTasks.updatedAt })
            .from(dsrOwnerTasks)
            .where(
              and(
                eq(dsrOwnerTasks.tenantId, tenantId),
                eq(dsrOwnerTasks.legalEntityId, legalEntityId),
                eq(dsrOwnerTasks.caseRef, caseRecord.caseRef),
              ),
            )
            .pipe(
              Effect.mapError((cause) =>
                persistenceFailure('Final DSR Response owner tasks could not be checked', cause),
              ),
            ),
        ],
        { concurrency: 1 },
      );
      const finalResponseCurrent = dsrFinalResponseIsCurrent({
        caseRecord,
        decisions: workflow.decisions,
        deliveryEvidence: evidence,
        laterDecisions,
        laterEvidence,
        laterTasks,
        ownerInventory,
        response: finalResponse,
        tasks: workflow.tasks,
      });
      if (!finalResponseCurrent || !canCloseDsrCase(caseRecord, workflow.decisions, workflow.tasks, ownerInventory)) {
        return yield* conflict(DSR_CASE_INCOMPLETE_MESSAGE);
      }
      return yield* Effect.void;
    },
  );

  const validateDsrCaseUpdate = Effect.fn('PrivacyOperationPostgresRepository.validateDsrCaseUpdate')(
    function* validateDsrCaseUpdateEffect(
      tenantId: string,
      legalEntityId: string,
      mutation: DsrCaseLifecycleMutation,
      ownerInventory: DsrOwnerInventoryAuthorityResult | undefined,
    ) {
      const existing = yield* requireDsrCaseForUpdate(tenantId, legalEntityId, mutation.caseRef);
      const lifecycleError = validateDsrCaseLifecycleTransition(existing.status, mutation.status);
      if (lifecycleError !== undefined) {
        return yield* conflict(lifecycleError);
      }
      const caseRecord = applyDsrCaseLifecycleMutation(existing, mutation);
      if (caseRecord.status === 'RESPONDED' || caseRecord.status === 'CLOSED') {
        yield* ensureDsrCaseClosure(tenantId, legalEntityId, caseRecord, ownerInventory);
      }
      return caseRecord;
    },
  );

  const reconcileExistingDsrDeliveryAccess = Effect.fn(
    'PrivacyOperationPostgresRepository.reconcileExistingDsrDeliveryAccess',
  )(function* reconcileExistingDsrDeliveryAccessEffect(
    tenantId: string,
    legalEntityId: string,
    access: DsrDeliveryAccess,
    existing: readonly { readonly accessId: string; readonly record: StoredPrivacyRecord }[],
  ) {
    const decoded = yield* Effect.forEach(
      existing,
      (row) =>
        decode(DsrDeliveryAccessSchema, row.record, 'DSR Delivery Access').pipe(
          Effect.map((current) => ({ current, row })),
        ),
      { concurrency: 1 },
    );
    const replay = decoded.find(({ current }) => current.idempotencyKey === access.idempotencyKey);
    if (replay !== undefined) {
      return Schema.toEquivalence(DsrDeliveryAccessSchema)(replay.current, access)
        ? Option.some(replay.current)
        : yield* conflict('DSR Delivery Access idempotency conflict');
    }
    yield* Effect.forEach(
      decoded.filter(({ current }) => current.revokedAt === null),
      ({ current, row }) => {
        const revokedAt = access.issuedAt;
        const revoked: DsrDeliveryAccess = {
          ...current,
          revocationReason: `superseded-by:${access.accessId}`,
          revokedAt,
        };
        return transaction
          .update(dsrDeliveryAccess)
          .set({
            accessRecord: encode(DsrDeliveryAccessSchema, revoked),
            revokedAt: date(revokedAt),
            updatedAt: date(revokedAt),
          })
          .where(
            and(
              eq(dsrDeliveryAccess.tenantId, tenantId),
              eq(dsrDeliveryAccess.legalEntityId, legalEntityId),
              eq(dsrDeliveryAccess.accessId, row.accessId),
            ),
          )
          .pipe(Effect.mapError((cause) => persistenceFailure('Prior delivery access could not be revoked', cause)));
      },
      { concurrency: 1 },
    );
    return Option.none();
  });

  const admitMeasureDispatch: PrivacyOperationRepositoryService['admitMeasureDispatch'] = Effect.fn(
    'PrivacyOperationPostgresRepository.admitMeasureDispatch',
  )(function* admitMeasureDispatchEffect(tenantId, legalEntityId, actionInvocationId, handoff, compositionRevision) {
    yield* assertScope(tenantId, legalEntityId);
    if (
      compositionRevision !== undefined &&
      (!Schema.is(Schema.String.check(Schema.isUUID()))(actionInvocationId) ||
        !Schema.is(Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)))(compositionRevision))
    ) {
      return yield* conflict('Privacy dispatch originator must be an actual Core invocation and admitted composition');
    }
    // The unique business key chooses the inserting transaction, including concurrent requests.
    // No update occurs on replay: preserve the original handoff, status and owner receipts.
    const inserted = yield* transaction
      .insert(privacyMeasureDispatches)
      .values({
        dispatchActionInvocationId: compositionRevision === undefined ? null : actionInvocationId,
        dispatchCompositionRevision: compositionRevision ?? null,
        handoffRecord: encode(PrivacyMeasureHandoffSchema, handoff),
        idempotencyKey: handoff.idempotencyKey,
        legalEntityId,
        measureId: handoff.measureId,
        status: 'RECEIVED',
        tenantId,
      })
      .onConflictDoNothing({
        target: [
          privacyMeasureDispatches.tenantId,
          privacyMeasureDispatches.legalEntityId,
          privacyMeasureDispatches.idempotencyKey,
        ],
      })
      .returning({ record: privacyMeasureDispatches.handoffRecord })
      .pipe(Effect.mapError((cause) => persistenceFailure('Privacy Measure could not be dispatched', cause)));
    const created = inserted.at(0);
    if (created !== undefined) {
      return {
        created: true,
        handoff: yield* decode(PrivacyMeasureHandoffSchema, created.record, privacyMeasureHandoffLabel),
      };
    }
    // READ COMMITTED observes the winner after ON CONFLICT has waited for its commit.
    const existing = yield* transaction
      .select({ record: privacyMeasureDispatches.handoffRecord })
      .from(privacyMeasureDispatches)
      .where(
        and(
          eq(privacyMeasureDispatches.tenantId, tenantId),
          eq(privacyMeasureDispatches.legalEntityId, legalEntityId),
          eq(privacyMeasureDispatches.idempotencyKey, handoff.idempotencyKey),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError((cause) => persistenceFailure('Privacy Measure dispatch could not be loaded', cause)));
    const replay = existing.at(0);
    if (replay === undefined) {
      return yield* conflict('Privacy Measure idempotency record is unavailable');
    }
    const previous = yield* decode(PrivacyMeasureHandoffSchema, replay.record, privacyMeasureHandoffLabel);
    return Schema.toEquivalence(PrivacyMeasureHandoffSchema)(previous, handoff)
      ? { created: false, handoff: previous }
      : yield* conflict('Privacy Measure idempotency conflict');
  });

  const readCurrentConsent: PrivacyOperationRepositoryService['readCurrentConsent'] = Effect.fn(
    'PrivacyOperationPostgresRepository.readCurrentConsent',
  )(function* readCurrentConsentEffect(tenantId, legalEntityId, scopeRef) {
    return resolveCurrentConsent(yield* loadConsentHistory(tenantId, legalEntityId, scopeRef));
  });

  // Callers assert the requested scope first, so the trusted scope is the requested one.
  const { tenantId: factsTenantId } = trustedScope;
  const factsLegalEntityId = trustedScope.legalEntityId ?? '';

  const loadScalarEligibilityFacts = Effect.fn('PrivacyOperationPostgresRepository.loadEligibilityFacts')(
    function* loadScalarEligibilityFactsEffect({ decisionRef, intendedScope, standing }: EligibilityFactsQuery) {
      const [applicabilityRows, basisHistory, consentResolution, interventionRows] = yield* Effect.all(
        [
          transaction
            .select({ decisionId: applicabilityDecisions.decisionId, record: applicabilityDecisions.decisionRecord })
            .from(applicabilityDecisions)
            .where(
              and(
                eq(applicabilityDecisions.tenantId, factsTenantId),
                eq(applicabilityDecisions.legalEntityId, factsLegalEntityId),
                eq(applicabilityDecisions.decisionId, decisionRef),
              ),
            )
            .limit(1)
            .pipe(
              Effect.mapError((cause) => persistenceFailure('Applicability Decision could not be resolved', cause)),
            ),
          listLegalBasisAssignments(factsTenantId, factsLegalEntityId),
          readCurrentConsent(factsTenantId, factsLegalEntityId, intendedScope.processingScopeRef.scopeId),
          transaction
            .select({ record: processingInterventions.interventionRecord })
            .from(processingInterventions)
            .where(
              and(
                eq(processingInterventions.tenantId, factsTenantId),
                eq(processingInterventions.legalEntityId, factsLegalEntityId),
                interventionUsePredicate(intendedScope, standing),
              ),
            )
            .orderBy(desc(processingInterventions.observedAt))
            .pipe(
              Effect.mapError((cause) => persistenceFailure('Processing Interventions could not be resolved', cause)),
            ),
        ],
        { concurrency: 1 },
      );
      const facts: EligibilityFacts = { applicabilityRows, basisHistory, consentResolution, interventionRows };
      return facts;
    },
  );

  /** Reads the same facts as the scalar loader for every query with one statement per fact kind. */
  const loadEligibilityFactsBatch = Effect.fn('PrivacyOperationPostgresRepository.loadEligibilityFactsBatch')(
    function* loadEligibilityFactsBatchEffect(queries: readonly EligibilityFactsQuery[]) {
      const decisionRefs = [...new Set(queries.map(({ decisionRef }) => decisionRef))];
      const consentScopeRefs = [
        ...new Set(queries.map(({ intendedScope }) => intendedScope.processingScopeRef.scopeId)),
      ];
      const interventionUses = queries.map(({ intendedScope, standing }) =>
        interventionUsePredicate(intendedScope, standing),
      );
      const [applicabilityRows, basisHistory, consentRows, interventionRows] = yield* Effect.all(
        [
          transaction
            .select({ decisionId: applicabilityDecisions.decisionId, record: applicabilityDecisions.decisionRecord })
            .from(applicabilityDecisions)
            .where(
              and(
                eq(applicabilityDecisions.tenantId, factsTenantId),
                eq(applicabilityDecisions.legalEntityId, factsLegalEntityId),
                inArray(applicabilityDecisions.decisionId, decisionRefs),
              ),
            )
            .pipe(
              Effect.mapError((cause) => persistenceFailure('Applicability Decision could not be resolved', cause)),
            ),
          listLegalBasisAssignments(factsTenantId, factsLegalEntityId),
          transaction
            .select({ record: consentDecisions.decisionRecord, scopeRef: consentDecisions.scopeRef })
            .from(consentDecisions)
            .where(
              and(
                eq(consentDecisions.tenantId, factsTenantId),
                eq(consentDecisions.legalEntityId, factsLegalEntityId),
                inArray(consentDecisions.scopeRef, consentScopeRefs),
              ),
            )
            .orderBy(asc(consentDecisions.effectiveAt), asc(consentDecisions.recordedAt))
            .pipe(Effect.mapError((cause) => persistenceFailure('Consent history could not be loaded', cause))),
          transaction
            .select({
              // One '1' or '0' per query, in query order: PostgreSQL alone decides which evaluations a row belongs to.
              matches: sql<string>`${sql.join(
                interventionUses.map((use) => sql`case when ${use} then '1' else '0' end`),
                sql` || `,
              )}`,
              record: processingInterventions.interventionRecord,
            })
            .from(processingInterventions)
            .where(
              and(
                eq(processingInterventions.tenantId, factsTenantId),
                eq(processingInterventions.legalEntityId, factsLegalEntityId),
                or(...interventionUses),
              ),
            )
            .orderBy(desc(processingInterventions.observedAt))
            .pipe(
              Effect.mapError((cause) => persistenceFailure('Processing Interventions could not be resolved', cause)),
            ),
        ],
        { concurrency: 1 },
      );
      const rows = { applicabilityRows, basisHistory, consentRows, interventionRows };
      return queries.map((query, index) => eligibilityFactsForQuery(rows, query, index));
    },
  );

  const loadEligibilityFacts =
    configuration.batchEligibility === true
      ? batchEligibilityFacts(loadEligibilityFactsBatch)
      : loadScalarEligibilityFacts;

  const repository: PrivacyOperationRepositoryService = {
    admitMeasureDispatch,
    assignDsrResolver: Effect.fn('PrivacyOperationPostgresRepository.assignDsrResolver')(
      function* assignDsrResolverEffect(tenantId, legalEntityId, actionInvocationId, assignment) {
        yield* assertScope(tenantId, legalEntityId);
        const caseRecord = yield* requireOpenDsrCase(tenantId, legalEntityId, assignment.caseRef);
        if (!caseRecord.controllerObligations.some(({ controllerRef }) => controllerRef === assignment.controllerRef)) {
          return yield* conflict('DSR Resolver Assignment does not match a Controller obligation on the Case');
        }
        const replayRows = yield* transaction
          .select({ record: dsrResolverAssignments.assignmentRecord })
          .from(dsrResolverAssignments)
          .where(
            and(
              eq(dsrResolverAssignments.tenantId, tenantId),
              eq(dsrResolverAssignments.legalEntityId, legalEntityId),
              eq(dsrResolverAssignments.actionInvocationId, actionInvocationId),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Resolver replay could not be resolved', cause)));
        const replay = replayRows.at(0);
        if (replay !== undefined) {
          const retained = yield* decode(DsrResolverAssignmentSchema, replay.record, DSR_RESOLVER_ASSIGNMENT_LABEL);
          return dsrResolverEquivalent(retained, assignment)
            ? retained
            : yield* conflict('DSR Resolver Action invocation was replayed with a different assignment');
        }
        const historyRows = yield* transaction
          .select({ record: dsrResolverAssignments.assignmentRecord })
          .from(dsrResolverAssignments)
          .where(
            and(
              eq(dsrResolverAssignments.tenantId, tenantId),
              eq(dsrResolverAssignments.legalEntityId, legalEntityId),
              eq(dsrResolverAssignments.caseRef, assignment.caseRef),
              eq(dsrResolverAssignments.controllerRef, assignment.controllerRef),
            ),
          )
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Resolver history could not be resolved', cause)));
        const history = yield* decodeAll(
          DsrResolverAssignmentSchema,
          historyRows.map(({ record }) => record),
          DSR_RESOLVER_ASSIGNMENT_LABEL,
        );
        const current = resolveCurrentDsrResolver(
          history,
          assignment.caseRef,
          assignment.controllerRef,
          assignment.assignedAt,
        );
        if (current.status === 'CONFLICT') {
          return yield* conflict('DSR Resolver history has multiple or invalid current assignments');
        }
        if (current.status === 'CURRENT') {
          if (
            Option.isNone(assignment.supersedesAssignmentRef) ||
            assignment.supersedesAssignmentRef.value !== current.assignment.assignmentRef ||
            isPrivacyInstantAtOrBefore(assignment.assignedAt, current.assignment.assignedAt)
          ) {
            return yield* conflict('A new DSR Resolver Assignment must explicitly supersede the current assignment');
          }
        } else if (Option.isSome(assignment.supersedesAssignmentRef)) {
          return yield* conflict('DSR Resolver Assignment supersedes a missing current assignment');
        }
        yield* transaction
          .insert(dsrResolverAssignments)
          .values({
            actionInvocationId,
            assignedAt: date(assignment.assignedAt),
            assignmentRecord: encode(DsrResolverAssignmentSchema, assignment),
            assignmentRef: assignment.assignmentRef,
            caseRef: assignment.caseRef,
            controllerRef: assignment.controllerRef,
            legalEntityId,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Resolver Assignment could not be recorded', cause)));
        return assignment;
      },
    ),
    assignLegalBasis: Effect.fn('PrivacyOperationPostgresRepository.assignLegalBasis')(
      function* assignLegalBasisEffect(tenantId, legalEntityId, actionInvocationId, assignment) {
        yield* assertScope(tenantId, legalEntityId);
        const applicabilityHistory = yield* listApplicabilityDecisions(tenantId, legalEntityId);
        const authoritativeApplicability = resolveCurrentPrivacyApplicabilityForProcessingScope(
          applicabilityHistory,
          assignment.scope.operation,
          assignment.scope.processingScopeRef,
          assignment.effectiveFrom,
        );
        if (
          authoritativeApplicability.outcome !== 'CURRENT' ||
          !privacyApplicabilityDecisionsAreEquivalent(
            authoritativeApplicability.decision,
            assignment.applicabilityDecision,
          )
        ) {
          return yield* conflict(
            'Legal Basis Assignment must retain the exact authoritative current applicability decision',
          );
        }
        yield* transaction
          .insert(legalBasisAssignments)
          .values({
            actionInvocationId,
            assignmentRecord: encode(PrivacyLegalBasisAssignmentSchema, assignment),
            assignmentRef: assignment.assignmentRef.resourceId,
            decision: assignment.decision,
            effectiveFrom: date(assignment.effectiveFrom),
            effectiveTo: assignment.effectiveTo === null ? null : date(assignment.effectiveTo),
            legalEntityId,
            processingScopeRef: assignment.scope.processingScopeRef.scopeId,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Legal Basis Assignment could not be recorded', cause)));
        return assignment;
      },
    ),
    assignResponsibility: Effect.fn('PrivacyOperationPostgresRepository.assignResponsibility')(
      function* assignResponsibilityEffect(tenantId, legalEntityId, actionInvocationId, assignment) {
        yield* assertScope(tenantId, legalEntityId);
        yield* transaction
          .insert(responsibilityAssignments)
          .values({
            actionInvocationId,
            assignmentRecord: encode(PrivacyResponsibilityAssignmentSchema, assignment),
            assignmentRef: assignment.assignmentRef.resourceId,
            effectiveFrom: date(assignment.effectiveFrom),
            effectiveTo: optionalDate(assignment.effectiveTo),
            legalEntityId,
            role: assignment.role,
            scopeRef: assignment.scopeRef.scopeId,
            tenantId,
          })
          .pipe(
            Effect.mapError((cause) => persistenceFailure('Responsibility Assignment could not be recorded', cause)),
          );
        return assignment;
      },
    ),
    createDsrCase: Effect.fn('PrivacyOperationPostgresRepository.createDsrCase')(function* createDsrCaseEffect(
      { legalEntityId, tenantId },
      { actionInvocationId: _actionInvocationId, caseRecord },
    ) {
      yield* assertScope(tenantId, legalEntityId);
      const existing = yield* getDsrCase(tenantId, legalEntityId, caseRecord.caseRef);
      if (Option.isSome(existing)) {
        return yield* conflict('DSR Case identity already exists');
      }
      yield* transaction
        .insert(dsrCases)
        .values({
          caseRecord: encode(DsrCaseSchema, caseRecord),
          caseRef: caseRecord.caseRef,
          caseStatus: caseRecord.status,
          legalEntityId,
          originalReceivedAt: date(caseRecord.originalReceivedAt),
          tenantId,
          updatedAt: date(caseRecord.createdAt),
        })
        .pipe(Effect.mapError((cause) => persistenceFailure('DSR Case could not be created', cause)));
      return caseRecord;
    }),
    createNoticeVersion: Effect.fn('PrivacyOperationPostgresRepository.createNoticeVersion')(
      // fallow-ignore-next-line complexity -- The owner transaction keeps notice version ordering, replay, scope, and evidence invariants in one atomic operation.
      function* createNoticeVersionEffect(
        { legalEntityId, tenantId },
        { actionInvocationId: _actionInvocationId, input, noticeId },
      ) {
        yield* assertScope(tenantId, legalEntityId);
        if (input.wording === null && input.evidenceArtifactRef === null) {
          return yield* conflict('Notice Version requires wording or an evidence artifact reference');
        }
        const prior = yield* transaction
          .select({
            record: noticeVersions.noticeRecord,
            versionNumber: noticeVersions.versionNumber,
          })
          .from(noticeVersions)
          .where(
            and(
              eq(noticeVersions.tenantId, tenantId),
              eq(noticeVersions.legalEntityId, legalEntityId),
              eq(noticeVersions.noticeId, noticeId),
            ),
          )
          .orderBy(desc(noticeVersions.versionNumber))
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('Notice Version history could not be loaded', cause)));
        const nowDateTime = yield* trustedNow.pipe(Effect.orDie);
        const recordedAt = DateTime.formatIso(nowDateTime);
        const effectiveFrom = input.effectiveFrom ?? recordedAt;
        if (comparePrivacyNoticeInstants(effectiveFrom, effectiveFrom) !== 0) {
          return yield* conflict('Notice Version effective start is invalid');
        }
        if (
          input.effectiveTo !== undefined &&
          input.effectiveTo !== null &&
          (comparePrivacyNoticeInstants(effectiveFrom, input.effectiveTo) ?? 1) >= 0
        ) {
          return yield* conflict('Notice Version effective period is invalid');
        }
        const previous = prior.at(0);
        if (previous !== undefined) {
          const retained = yield* decode(PrivacyNoticeVersionSchema, previous.record, 'Previous Notice Version');
          if ((comparePrivacyNoticeInstants(retained.effectiveFrom, effectiveFrom) ?? 1) >= 0) {
            return yield* conflict('Notice Version effective time must follow the latest retained version');
          }
        }
        const versionId = yield* crypto.uuidV4();
        const version: PrivacyNoticeVersion = {
          applicableScope: input.applicableScope,
          contentIdentity: input.contentIdentity,
          effectiveFrom,
          effectiveTo: input.effectiveTo ?? null,
          evidenceArtifactRef: input.evidenceArtifactRef,
          language: input.language,
          noticeRef: {
            moduleId: PRIVACY_MODULE_ID,
            resourceId: noticeId,
            resourceType: 'privacy.core.privacy-notice-version',
            tenantId,
          },
          recordedAt,
          versionId,
          versionNumber: (previous?.versionNumber ?? 0) + 1,
          wording: input.wording,
        };
        yield* transaction
          .insert(noticeVersions)
          .values({
            contentIdentity: version.contentIdentity,
            effectiveFrom: date(version.effectiveFrom),
            effectiveTo: version.effectiveTo === null ? null : date(version.effectiveTo),
            language: version.language,
            legalEntityId,
            noticeId,
            noticeRecord: encode(PrivacyNoticeVersionSchema, version),
            noticeVersionId: version.versionId,
            recordedAt: DateTime.toDateUtc(nowDateTime),
            tenantId,
            versionNumber: version.versionNumber,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Notice Version could not be recorded', cause)));
        return version;
      },
    ),
    createSubject: Effect.fn('PrivacyOperationPostgresRepository.createSubject')(function* createSubjectEffect(
      { legalEntityId, tenantId },
      { actionInvocationId, subject },
    ) {
      yield* assertScope(tenantId, legalEntityId);
      const sourceIdentityKey =
        subject.subject.kind === 'SOURCE_ASSERTED' ? privacySourceSubjectIdentityKey(subject.subject.source) : null;
      if (sourceIdentityKey !== null) {
        const [collision] = yield* transaction
          .select({ subjectId: privacySubjects.privacySubjectId })
          .from(privacySubjects)
          .where(
            and(
              eq(privacySubjects.tenantId, tenantId),
              eq(privacySubjects.legalEntityId, legalEntityId),
              eq(privacySubjects.sourceIdentityKey, sourceIdentityKey),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('Source Subject identity could not be resolved', cause)));
        if (collision !== undefined && collision.subjectId !== subject.subjectRef.resourceId) {
          return yield* conflict('The qualified source subject is already bound to a different Privacy Subject');
        }
      }
      const rows = yield* transaction
        .select({ record: privacySubjects.subjectRecord })
        .from(privacySubjects)
        .where(
          and(
            eq(privacySubjects.tenantId, tenantId),
            eq(privacySubjects.legalEntityId, legalEntityId),
            eq(privacySubjects.privacySubjectId, subject.subjectRef.resourceId),
          ),
        )
        .limit(1)
        .pipe(Effect.mapError((cause) => persistenceFailure('Privacy Subject could not be loaded', cause)));
      const row = rows.at(0);
      if (subjectPreparation !== undefined) {
        const current =
          row === undefined ? undefined : yield* decode(PrivacySubjectRecordSchema, row.record, PRIVACY_SUBJECT_LABEL);
        yield* validatePreparedSubjectIntent(subjectPreparation, { actionInvocationId, current, subject });
      }
      if (row !== undefined) {
        const current = yield* decode(PrivacySubjectRecordSchema, row.record, PRIVACY_SUBJECT_LABEL);
        yield* validateRetainedSubjectWriteIntent(current, subject);
        if (current.subject.kind === 'DATA_SUBJECT') {
          if (subjectPreparation === undefined) {
            const sourceReference =
              current.subject.sourceAdmission === undefined
                ? undefined
                : yield* resolveSourceSubjectReference(tenantId, legalEntityId, current.subject.sourceAdmission);
            yield* partyOwner.resolve(
              current.subject.partyRef,
              trustedScope,
              false,
              sourceReference,
              sourceReference === undefined
                ? 'privacy.core.requirement.create-subject-party-detail'
                : 'privacy.core.requirement.create-subject-source-person',
            );
          } else {
            yield* resolvePreparedSubjectParty(subjectPreparation, {
              partyRef: current.subject.partyRef,
              scope: trustedScope,
              write: false,
            });
          }
        }
        return current;
      }
      // Caller-supplied receipt JSON never supplies identity assurance.
      const { ownerAdmission: _suppliedAdmission, ...intent } = subject;
      const recordedSubject =
        subject.subject.kind === 'DATA_SUBJECT'
          ? {
              ...intent,
              ownerAdmission: yield* subjectPreparation === undefined
                ? partyOwner.resolve(
                    subject.subject.partyRef,
                    trustedScope,
                    true,
                    subject.subject.sourceAdmission === undefined
                      ? undefined
                      : yield* resolveSourceSubjectReference(tenantId, legalEntityId, subject.subject.sourceAdmission),
                    subject.subject.sourceAdmission === undefined
                      ? 'privacy.core.requirement.create-subject-party-detail'
                      : 'privacy.core.requirement.create-subject-source-person',
                  )
                : resolvePreparedSubjectParty(subjectPreparation, {
                    partyRef: subject.subject.partyRef,
                    scope: trustedScope,
                    write: true,
                  }),
            }
          : intent;
      yield* transaction
        .insert(privacySubjects)
        .values({
          createdAt: date(subject.createdAt),
          legalEntityId,
          privacySubjectId: subject.subjectRef.resourceId,
          sourceIdentityKey,
          subjectKind: subject.subject.kind,
          subjectRecord: encode(PrivacySubjectRecordSchema, recordedSubject),
          tenantId,
          updatedAt: date(subject.updatedAt),
        })
        .pipe(Effect.mapError((cause) => persistenceFailure('Privacy Subject could not be created', cause)));
      if (subjectPreparation !== undefined) {
        yield* checkPreparedSubjectValidity(subjectPreparation);
      }
      return recordedSubject;
    }),
    // Compatibility for the pinned legacy producer and existing owner callers.
    dispatchMeasure: (tenantId, legalEntityId, actionInvocationId, handoff) =>
      admitMeasureDispatch(tenantId, legalEntityId, actionInvocationId, handoff).pipe(
        Effect.map((admission) => admission.handoff),
      ),
    enqueueRetentionEvaluation: Effect.fn('PrivacyOperationPostgresRepository.enqueueRetentionEvaluation')(
      function* enqueueRetentionEffect(tenantId, legalEntityId, _actionInvocationId, request) {
        yield* assertScope(tenantId, legalEntityId);
        const rule = yield* resolveRetentionRuleForEvaluation(
          tenantId,
          legalEntityId,
          request.ruleRef,
          request.ruleVersion,
        );
        const preparation = prepareRetentionEvaluationWork(rule, request);
        if (!preparation.valid) {
          return yield* conflict(preparation.reasons.join('; '));
        }
        const { work } = preparation;
        const existing = yield* transaction
          .select({ record: retentionEvaluationWork.workRecord })
          .from(retentionEvaluationWork)
          .where(
            and(
              eq(retentionEvaluationWork.tenantId, tenantId),
              eq(retentionEvaluationWork.legalEntityId, legalEntityId),
              eq(retentionEvaluationWork.idempotencyRef, work.idempotencyRef),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('Retention Evaluation work could not be loaded', cause)));
        const replay = existing.at(0);
        if (replay !== undefined) {
          const previous = yield* decode(RetentionEvaluationWorkSchema, replay.record, 'Retention Evaluation Work');
          return retentionWorkEquivalent(previous, work)
            ? previous
            : yield* conflict('Retention Evaluation idempotency conflict');
        }
        yield* transaction
          .insert(retentionEvaluationWork)
          .values({
            dueAt: date(work.dueAt),
            evaluatedAt: optionalDate(work.evaluatedAt),
            idempotencyRef: work.idempotencyRef,
            legalEntityId,
            ruleRef: work.ruleRef,
            ruleVersion: work.ruleVersion,
            status: work.status,
            tenantId,
            workRecord: encode(RetentionEvaluationWorkSchema, work),
            workRef: work.workRef,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Retention Evaluation work could not be queued', cause)));
        return work;
      },
    ),
    getDsrCase,
    getPrivacyMeasureDispatchOriginator: Effect.fn('PrivacyOperationPostgresRepository.getMeasureOriginator')(
      function* getMeasureOriginator(tenantId, legalEntityId, measureId) {
        yield* assertScope(tenantId, legalEntityId);
        const [originator] = yield* transaction
          .select({
            actionInvocationId: privacyMeasureDispatches.dispatchActionInvocationId,
            compositionRevision: privacyMeasureDispatches.dispatchCompositionRevision,
          })
          .from(privacyMeasureDispatches)
          .where(
            and(
              eq(privacyMeasureDispatches.tenantId, tenantId),
              eq(privacyMeasureDispatches.legalEntityId, legalEntityId),
              eq(privacyMeasureDispatches.measureId, measureId),
            ),
          )
          .limit(1)
          .pipe(
            Effect.mapError((cause) => persistenceFailure('Privacy dispatch originator could not be resolved', cause)),
          );
        return originator === undefined ||
          originator.actionInvocationId === null ||
          originator.compositionRevision === null
          ? Option.none()
          : Option.some({
              actionInvocationId: originator.actionInvocationId,
              compositionRevision: originator.compositionRevision,
            });
      },
    ),
    getPrivacyMeasureHandoff,
    issueDeliveryAccess: Effect.fn('PrivacyOperationPostgresRepository.issueDeliveryAccess')(
      function* issueDeliveryAccessEffect(tenantId, legalEntityId, actionInvocationId, authorityResult) {
        yield* assertScope(tenantId, legalEntityId);
        const access = materializeDsrDeliveryAccess(authorityResult);
        if (!dsrDeliveryAccessAuthorityMatches(authorityResult, access, actionInvocationId, tenantId, legalEntityId)) {
          return yield* conflict('DSR Delivery Access authority provenance is incomplete or mismatched');
        }
        yield* requireOpenDsrCase(tenantId, legalEntityId, access.caseRef);
        const existing = yield* transaction
          .select({
            accessId: dsrDeliveryAccess.accessId,
            record: dsrDeliveryAccess.accessRecord,
          })
          .from(dsrDeliveryAccess)
          .where(
            and(
              eq(dsrDeliveryAccess.tenantId, tenantId),
              eq(dsrDeliveryAccess.legalEntityId, legalEntityId),
              eq(dsrDeliveryAccess.deliveryOutputRef, access.deliveryOutputRef),
            ),
          )
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Delivery Access could not be loaded', cause)));
        const replay = yield* reconcileExistingDsrDeliveryAccess(tenantId, legalEntityId, access, existing);
        if (Option.isSome(replay)) {
          return replay.value;
        }
        yield* transaction
          .insert(dsrDeliveryAccess)
          .values({
            accessId: access.accessId,
            accessRecord: encode(DsrDeliveryAccessSchema, access),
            actionInvocationId,
            createdAt: date(access.issuedAt),
            deliveryOutputRef: access.deliveryOutputRef,
            expiresAt: date(access.expiresAt),
            idempotencyKey: access.idempotencyKey,
            legalEntityId,
            revokedAt: access.revokedAt === null ? null : date(access.revokedAt),
            tenantId,
            updatedAt: date(access.issuedAt),
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Delivery Access could not be issued', cause)));
        return access;
      },
    ),
    listApplicabilityDecisions,
    listApplicabilityPolicies,
    listConsentHistories,
    listDsrCases,
    listDsrWorkflow,
    listDsrWorkflows,
    listLegalBasisAssignments,
    listNoticeVersions,
    listOwnerContributions,
    listOwnerContributionsForObligations,
    listPartySubjects,
    listRepresentations,
    listResponsibilities,
    listRetentionRules,
    listSubjects,
    lockConsentScopeRevision: Effect.fn('PrivacyOperationPostgresRepository.lockConsentScopeRevision')(
      function* lockConsentScopeRevisionEffect(tenantId, legalEntityId, scopeRef) {
        yield* assertScope(tenantId, legalEntityId);
        yield* lockConsentScopeWrites(tenantId, legalEntityId, scopeRef);
        return (yield* loadConsentHistory(tenantId, legalEntityId, scopeRef)).length;
      },
    ),
    readCurrentConsent,
    recordAntiResurrectionProtection: Effect.fn('PrivacyOperationPostgresRepository.recordAntiResurrectionProtection')(
      function* recordProtectionEffect(
        tenantId,
        legalEntityId,
        _actionInvocationId,
        request,
        authority,
        enforcementReceipt,
      ) {
        const [handoff, protectionId] = yield* Effect.all(
          [resolveValidatedOwnerExecutionHandoff(tenantId, legalEntityId, request, authority), crypto.uuidV4()],
          { concurrency: 1 },
        );
        const protection = yield* createAntiResurrectionProtection({
          authority,
          enforcementReceipt,
          handoff,
          protectedAt: DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie)),
          protectionId,
        }).pipe(Effect.mapError(({ reason }) => conflict(reason)));
        yield* transaction
          .insert(antiResurrectionProtections)
          .values({
            legalEntityId,
            measure: protection.measure,
            protectedAt: date(protection.protectedAt),
            protectionId: protection.protectionId,
            protectionRecord: encode(AntiResurrectionProtectionSchema, protection),
            subjectRef: protection.subjectRef,
            tenantId,
          })
          .pipe(
            Effect.mapError((cause) => persistenceFailure('Anti-resurrection protection could not be recorded', cause)),
          );
        return protection;
      },
    ),
    recordApplicability: Effect.fn('PrivacyOperationPostgresRepository.recordApplicability')(
      function* recordApplicabilityEffect(tenantId, legalEntityId, actionInvocationId, decisionId, decision) {
        yield* assertScope(tenantId, legalEntityId);
        const { authority } = decision;
        if (
          authority === undefined ||
          authority.tenantId !== tenantId ||
          authority.controllerRef.tenantId !== tenantId ||
          authority.purposeRef.tenantId !== tenantId ||
          authority.purposeVersionRef.tenantId !== tenantId
        ) {
          return yield* conflict('Applicability Decision requires trusted tenant-bound typed authority references');
        }
        yield* transaction
          .insert(applicabilityDecisions)
          .values({
            actionInvocationId,
            decisionId,
            decisionRecord: encode(PrivacyApplicabilityDecisionSchema, decision),
            evaluatedAt: date(decision.evaluatedAt),
            legalEntityId,
            operation: decision.evaluatedScope.operation,
            outcome: decision.outcome,
            processingScopeRef: decision.evaluatedScope.processingScopeRef.scopeId,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Applicability Decision could not be recorded', cause)));
        return decision;
      },
    ),
    recordApplicabilityPolicy: Effect.fn('PrivacyOperationPostgresRepository.recordApplicabilityPolicy')(
      function* recordApplicabilityPolicyEffect(tenantId, legalEntityId, actionInvocationId, policy) {
        yield* assertScope(tenantId, legalEntityId);
        const replayRows = yield* transaction
          .select({ record: applicabilityPolicies.policyRecord })
          .from(applicabilityPolicies)
          .where(
            and(
              eq(applicabilityPolicies.tenantId, tenantId),
              eq(applicabilityPolicies.legalEntityId, legalEntityId),
              eq(applicabilityPolicies.actionInvocationId, actionInvocationId),
            ),
          )
          .limit(1)
          .pipe(
            Effect.mapError((cause) => persistenceFailure('Applicability Policy replay could not be resolved', cause)),
          );
        const replay = replayRows.at(0);
        if (replay !== undefined) {
          const retained = yield* decode(PrivacyApplicabilityPolicySchema, replay.record, 'Applicability Policy');
          return applicabilityPolicyEquivalent(retained, policy)
            ? retained
            : yield* conflict('Applicability Policy Action invocation was replayed with different input');
        }
        yield* transaction
          .insert(applicabilityPolicies)
          .values({
            actionInvocationId,
            effectiveFrom: date(policy.effectiveFrom),
            effectiveTo: policy.effectiveTo === null ? null : date(policy.effectiveTo),
            legalEntityId,
            policyKey: policy.policyKey,
            policyRecord: encode(PrivacyApplicabilityPolicySchema, policy),
            policyVersion: policy.policyVersion,
            scopeKey: policy.scopeKey,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Applicability Policy could not be recorded', cause)));
        return policy;
      },
    ),
    recordConsentDecision: Effect.fn('PrivacyOperationPostgresRepository.recordConsentDecision')(
      function* recordConsentDecisionEffect(tenantId, legalEntityId, actionInvocationId, decision) {
        yield* assertScope(tenantId, legalEntityId);
        const replayRows = yield* transaction
          .select({ record: consentDecisions.decisionRecord })
          .from(consentDecisions)
          .where(
            and(
              eq(consentDecisions.tenantId, tenantId),
              eq(consentDecisions.legalEntityId, legalEntityId),
              eq(consentDecisions.actionInvocationId, actionInvocationId),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('Consent replay could not be resolved', cause)));
        const replay = replayRows.at(0);
        if (replay !== undefined) {
          const previous = yield* decode(ConsentDecisionSchema, replay.record, consentDecisionLabel);
          return consentEquivalent(previous, decision)
            ? previous
            : yield* conflict('Consent Action invocation was replayed with a different decision');
        }
        yield* lockConsentScopeWrites(tenantId, legalEntityId, decision.scope.scopeRef);
        const purposeVersion = yield* requireConsentPurpose(tenantId, legalEntityId, decision);
        yield* requireConsentSubject(tenantId, legalEntityId, decision);
        const validNoticeEvidence = yield* consentNoticeEvidenceIsValid(tenantId, legalEntityId, decision);
        if (!validNoticeEvidence) {
          return yield* notFound(
            'Consent Decision notice evidence is not authoritative for the exact subject, controller, purpose version, scope, dimensions, language, and interaction',
          );
        }
        const history = yield* loadConsentHistory(tenantId, legalEntityId, decision.scope.scopeRef);
        const validation =
          validateConsentDecision(decision, purposeVersion) ??
          validateRetainedConsentWithdrawal(decision, purposeVersion, history);
        if (validation !== undefined) {
          return yield* conflict(validation);
        }
        const prior = resolveCurrentConsent(history);
        if (
          (prior.outcome === 'CONFLICT' && prior.reason === 'SUBJECT_BINDING_CONFLICT') ||
          (prior.outcome === 'CURRENT' &&
            !privacySubjectRefEquivalent(prior.decision.scope.privacySubjectRef, decision.scope.privacySubjectRef)) ||
          (prior.outcome === 'CONFLICT' &&
            prior.decisions.some(
              (previous) =>
                !privacySubjectRefEquivalent(previous.scope.privacySubjectRef, decision.scope.privacySubjectRef),
            ))
        ) {
          return yield* conflict('Retained Consent history conflicts with the exact Privacy Subject binding');
        }
        // A unique scope claim serializes competing first writes in this same owner transaction.
        // No binding is committed if retained history or the eventual decision fails validation.
        yield* transaction
          .insert(consentScopeBindings)
          .values({
            legalEntityId,
            privacySubjectId: decision.scope.privacySubjectRef.resourceId,
            scopeRef: decision.scope.scopeRef,
            tenantId,
          })
          .onConflictDoNothing()
          .pipe(Effect.mapError((cause) => persistenceFailure('Consent scope binding could not be claimed', cause)));
        const bindings = yield* transaction
          .select()
          .from(consentScopeBindings)
          .where(
            and(
              eq(consentScopeBindings.tenantId, tenantId),
              eq(consentScopeBindings.legalEntityId, legalEntityId),
              eq(consentScopeBindings.scopeRef, decision.scope.scopeRef),
            ),
          )
          .pipe(Effect.mapError((cause) => persistenceFailure('Consent scope binding could not be resolved', cause)));
        if (bindings[0]?.privacySubjectId !== decision.scope.privacySubjectRef.resourceId) {
          return yield* conflict('Consent scope is already bound to a different Privacy Subject');
        }
        yield* transaction
          .insert(consentDecisions)
          .values({
            actionInvocationId,
            decision: decision.decision,
            decisionId: decision.decisionId,
            decisionRecord: encode(ConsentDecisionSchema, decision),
            effectiveAt: date(decision.effectiveAt),
            idempotencyKey: decision.idempotencyKey ?? null,
            legalEntityId,
            recordedAt: date(decision.recordedAt),
            scopeRef: decision.scope.scopeRef,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Consent Decision could not be recorded', cause)));
        return decision;
      },
    ),
    recordDispositionDecision: Effect.fn('PrivacyOperationPostgresRepository.recordDispositionDecision')(
      function* recordDispositionEffect(tenantId, legalEntityId, _actionInvocationId, authority) {
        yield* assertScope(tenantId, legalEntityId);
        const gateAsOf = DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie));
        const { decision } = authority;
        const evaluation = yield* resolveRetentionEvaluation(tenantId, legalEntityId, decision.evaluationRef, gateAsOf);
        const authorityError = validateDispositionDecisionAuthorityResult(
          {
            decisionRef: decision.decisionRef,
            evaluationRef: decision.evaluationRef,
          },
          authority,
          evaluation,
          decision.actorPrincipalRef,
          tenantId,
          legalEntityId,
          authority.asOf,
        );
        if (authorityError !== undefined || authority.asOf > gateAsOf) {
          return yield* conflict(
            authorityError ?? 'Retention Disposition governance is from the future and cannot be persisted',
          );
        }
        yield* transaction
          .insert(dispositionDecisions)
          .values({
            decidedAt: date(decision.decidedAt),
            decisionRecord: encode(PrivacyDispositionDecisionSchema, decision),
            decisionRef: decision.decisionRef,
            legalEntityId,
            outcome: decision.outcome,
            ruleRef: decision.ruleRef,
            ruleVersion: decision.ruleVersion,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Disposition Decision could not be recorded', cause)));
        return decision;
      },
    ),
    recordDsrDeadline: Effect.fn('PrivacyOperationPostgresRepository.recordDsrDeadline')(
      function* recordDsrDeadlineEffect(tenantId, legalEntityId, actionInvocationId, deadline) {
        yield* assertScope(tenantId, legalEntityId);
        const caseRecord = yield* requireOpenDsrCase(tenantId, legalEntityId, deadline.caseRef);
        const obligation = caseRecord.controllerObligations.find(
          ({ controllerRef, obligationRef }) =>
            controllerRef === deadline.controllerRef && obligationRef === deadline.obligationRef,
        );
        if (
          obligation === undefined ||
          obligation.receiptBasisRef !== deadline.receiptBasisRef ||
          !arePrivacyInstantsEqual(obligation.receivedAt, deadline.receivedAt)
        ) {
          return yield* conflict(
            'DSR Deadline must preserve the exact Controller obligation and original receipt facts',
          );
        }
        const replayRows = yield* transaction
          .select({ record: dsrDeadlines.deadlineRecord })
          .from(dsrDeadlines)
          .where(
            and(
              eq(dsrDeadlines.tenantId, tenantId),
              eq(dsrDeadlines.legalEntityId, legalEntityId),
              eq(dsrDeadlines.actionInvocationId, actionInvocationId),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Deadline replay could not be resolved', cause)));
        const replay = replayRows.at(0);
        if (replay !== undefined) {
          const retained = yield* decode(DsrDeadlineSchema, replay.record, 'DSR Deadline');
          return dsrDeadlineEquivalent(retained, deadline)
            ? retained
            : yield* conflict('DSR Deadline Action invocation was replayed with different input');
        }
        yield* transaction
          .insert(dsrDeadlines)
          .values({
            actionInvocationId,
            caseRef: deadline.caseRef,
            controllerRef: deadline.controllerRef,
            deadlineAt: date(deadline.deadlineAt),
            deadlineRecord: encode(DsrDeadlineSchema, deadline),
            legalEntityId,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Deadline could not be recorded', cause)));
        return deadline;
      },
    ),
    recordDsrDeliveryEvidence: Effect.fn('PrivacyOperationPostgresRepository.recordDsrDeliveryEvidence')(
      function* recordDsrDeliveryEvidenceEffect(tenantId, legalEntityId, actionInvocationId, evidence) {
        yield* assertScope(tenantId, legalEntityId);
        const caseRecord = yield* requireDsrDeliveryEvidenceCase(tenantId, legalEntityId, evidence);
        const access = yield* loadDsrDeliveryAccess(tenantId, legalEntityId, evidence.accessId);
        yield* validateDsrDeliveryEvidenceAccess(caseRecord, access, evidence);
        const replay = yield* loadDsrDeliveryEvidenceReplay(tenantId, legalEntityId, actionInvocationId);
        if (replay !== undefined) {
          return deliveryEvidenceEquivalent(replay, evidence)
            ? replay
            : yield* conflict('DSR Delivery Evidence Action invocation was replayed with different input');
        }
        yield* transaction
          .insert(dsrDeliveryEvidence)
          .values({
            accessId: evidence.accessId,
            actionInvocationId,
            deliveryOutputRef: evidence.deliveryOutputRef,
            evidenceId: evidence.evidenceId,
            evidenceRecord: encode(DsrDeliveryEvidenceSchema, evidence),
            legalEntityId,
            occurredAt: date(evidence.occurredAt),
            outcome: evidence.outcome,
            recordedAt: date(evidence.recordedAt),
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Delivery Evidence could not be recorded', cause)));
        return evidence;
      },
    ),
    recordDsrResponse: Effect.fn('PrivacyOperationPostgresRepository.recordDsrResponse')(
      // fallow-ignore-next-line complexity -- A DSR response is accepted only after every workflow, decision, owner-task, and replay invariant is checked atomically.
      function* recordDsrResponseEffect(tenantId, legalEntityId, actionInvocationId, responseRequest, ownerInventory) {
        yield* assertScope(tenantId, legalEntityId);
        const response = materializeDsrResponse(
          responseRequest,
          DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie)),
        );
        const caseRecord = yield* requireOpenDsrCase(tenantId, legalEntityId, response.caseRef);
        const workflow = yield* listDsrWorkflow(tenantId, legalEntityId, response.caseRef);
        if (response.final) {
          const [laterDecisionRows, laterTaskRows, laterEvidenceRows] = yield* Effect.all(
            [
              transaction
                .select({ decidedAt: dsrSubstantiveDecisions.decidedAt })
                .from(dsrSubstantiveDecisions)
                .where(
                  and(
                    eq(dsrSubstantiveDecisions.tenantId, tenantId),
                    eq(dsrSubstantiveDecisions.legalEntityId, legalEntityId),
                    eq(dsrSubstantiveDecisions.caseRef, response.caseRef),
                  ),
                ),
              transaction
                .select({ updatedAt: dsrOwnerTasks.updatedAt })
                .from(dsrOwnerTasks)
                .where(
                  and(
                    eq(dsrOwnerTasks.tenantId, tenantId),
                    eq(dsrOwnerTasks.legalEntityId, legalEntityId),
                    eq(dsrOwnerTasks.caseRef, response.caseRef),
                  ),
                ),
              transaction
                .select({ record: dsrDeliveryEvidence.evidenceRecord })
                .from(dsrDeliveryEvidence)
                .where(
                  and(eq(dsrDeliveryEvidence.tenantId, tenantId), eq(dsrDeliveryEvidence.legalEntityId, legalEntityId)),
                ),
            ],
            { concurrency: 1 },
          ).pipe(
            Effect.mapError((cause) =>
              persistenceFailure('DSR final response currentness could not be resolved', cause),
            ),
          );
          const laterEvidence = yield* decodeAll(
            DsrDeliveryEvidenceSchema,
            laterEvidenceRows.map(({ record }) => record),
            DSR_DELIVERY_EVIDENCE_LABEL,
          );
          if (
            laterDecisionRows.some(({ decidedAt }) =>
              isPrivacyInstantAfter(DateTime.formatIso(DateTime.fromDateUnsafe(decidedAt)), response.createdAt),
            ) ||
            laterTaskRows.some(({ updatedAt }) =>
              isPrivacyInstantAfter(DateTime.formatIso(DateTime.fromDateUnsafe(updatedAt)), response.createdAt),
            ) ||
            laterEvidence.some((evidence) => isDsrDeliveryEvidenceNewerThanResponse(response, evidence))
          ) {
            return yield* conflict(
              'DSR final response is stale after a later trusted decision, owner task, or delivery evidence',
            );
          }
        }
        if (response.final && Option.isNone(response.deliveryEvidenceRef)) {
          return yield* conflict('A final DSR Response requires delivery evidence');
        }
        if (ownerInventory === undefined) {
          return yield* conflict('Every DSR Response requires an authoritative Owner Inventory');
        }
        {
          const inventoryError = validateDsrOwnerInventoryAuthorityScope(
            ownerInventory,
            response.caseRef,
            tenantId,
            legalEntityId,
            response.createdAt,
          );
          if (inventoryError !== undefined) {
            return yield* conflict(inventoryError);
          }
        }
        let deliveryEvidence: DsrDeliveryEvidence | undefined;
        if (Option.isSome(response.deliveryEvidenceRef)) {
          const evidenceRows = yield* transaction
            .select({ record: dsrDeliveryEvidence.evidenceRecord })
            .from(dsrDeliveryEvidence)
            .where(
              and(
                eq(dsrDeliveryEvidence.tenantId, tenantId),
                eq(dsrDeliveryEvidence.legalEntityId, legalEntityId),
                eq(dsrDeliveryEvidence.evidenceId, response.deliveryEvidenceRef.value),
              ),
            )
            .limit(1)
            .pipe(Effect.mapError((cause) => persistenceFailure('DSR Delivery Evidence could not be loaded', cause)));
          const evidenceRow = evidenceRows.at(0);
          if (evidenceRow === undefined) {
            return yield* notFound('DSR Response delivery evidence was not found');
          }
          const evidence = yield* decode(DsrDeliveryEvidenceSchema, evidenceRow.record, DSR_DELIVERY_EVIDENCE_LABEL);
          deliveryEvidence = evidence;
          if (!isSuccessfulDelivery(evidence) || !sameDsrReferenceSet(response.scopeRefs, evidence.deliveryScopeRefs)) {
            return yield* conflict('DSR Response requires successful delivery evidence for every response scope');
          }
        }
        const responseCoverageError =
          deliveryEvidence === undefined
            ? validateDsrResponseCoverage({
                caseRecord,
                decisions: workflow.decisions,
                ownerInventory,
                response,
                tasks: workflow.tasks,
              })
            : validateDsrResponseCoverage({
                caseRecord,
                decisions: workflow.decisions,
                deliveryEvidence,
                ownerInventory,
                response,
                tasks: workflow.tasks,
              });
        if (responseCoverageError !== undefined) {
          return yield* conflict(responseCoverageError);
        }
        if (
          response.final &&
          (deliveryEvidence === undefined ||
            !canFinalizeDsrResponse({
              caseRecord,
              decisions: workflow.decisions,
              deliveryEvidence,
              ownerInventory,
              response,
              tasks: workflow.tasks,
            }))
        ) {
          return yield* conflict(
            'A final DSR Response requires a complete closeable workflow and exact delivery proof',
          );
        }
        const replayRows = yield* transaction
          .select({ record: dsrResponses.responseRecord })
          .from(dsrResponses)
          .where(
            and(
              eq(dsrResponses.tenantId, tenantId),
              eq(dsrResponses.legalEntityId, legalEntityId),
              eq(dsrResponses.actionInvocationId, actionInvocationId),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Response replay could not be resolved', cause)));
        const replay = replayRows.at(0);
        if (replay !== undefined) {
          const retained = yield* decode(DsrResponseSchema, replay.record, 'DSR Response');
          return dsrResponseEquivalent(retained, response)
            ? retained
            : yield* conflict('DSR Response Action invocation was replayed with different input');
        }
        yield* transaction
          .insert(dsrResponses)
          .values({
            actionInvocationId,
            caseRef: response.caseRef,
            createdAt: date(response.createdAt),
            final: response.final,
            legalEntityId,
            responseRecord: encode(DsrResponseSchema, response),
            responseRef: response.responseRef,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Response could not be recorded', cause)));
        return response;
      },
    ),
    recordDsrSubstantiveDecision: Effect.fn('PrivacyOperationPostgresRepository.recordDsrSubstantiveDecision')(
      function* recordDsrSubstantiveDecisionEffect(tenantId, legalEntityId, actionInvocationId, authority) {
        yield* assertScope(tenantId, legalEntityId);
        const gateAsOf = DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie));
        const { decision } = authority;
        const authorityError = validateDsrSubstantiveDecisionAuthorityResult(
          {
            caseRef: decision.caseRef,
            controllerRef: decision.controllerRef,
            decisionRef: decision.decisionRef,
            exactScopeRefs: decision.exactScopeRefs,
            right: decision.right,
          },
          authority,
          tenantId,
          legalEntityId,
          authority.asOf,
        );
        if (authorityError !== undefined || !isPrivacyInstantAtOrBefore(authority.asOf, gateAsOf)) {
          return yield* conflict(
            authorityError ?? 'DSR substantive decision authority is from the future and cannot be persisted',
          );
        }
        const caseRecord = yield* requireOpenDsrCase(tenantId, legalEntityId, decision.caseRef);
        const matches = caseRecord.controllerObligations.some(
          (obligation) =>
            obligation.controllerRef === decision.controllerRef &&
            obligation.requestedRights.includes(decision.right) &&
            sameDsrExactScopeRefs(decision.exactScopeRefs, obligation.exactScopeRefs),
        );
        if (!matches) {
          return yield* conflict('DSR Decision does not match a requested Controller-and-right obligation');
        }
        const replayRows = yield* transaction
          .select({ record: dsrSubstantiveDecisions.decisionRecord })
          .from(dsrSubstantiveDecisions)
          .where(
            and(
              eq(dsrSubstantiveDecisions.tenantId, tenantId),
              eq(dsrSubstantiveDecisions.legalEntityId, legalEntityId),
              eq(dsrSubstantiveDecisions.actionInvocationId, actionInvocationId),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Decision replay could not be resolved', cause)));
        const replay = replayRows.at(0);
        if (replay !== undefined) {
          const retained = yield* decode(DsrSubstantiveDecisionSchema, replay.record, 'DSR Decision');
          return dsrDecisionEquivalent(retained, decision)
            ? retained
            : yield* conflict('DSR Decision Action invocation was replayed with different input');
        }
        yield* transaction
          .insert(dsrSubstantiveDecisions)
          .values({
            actionInvocationId,
            caseRef: decision.caseRef,
            controllerRef: decision.controllerRef,
            decidedAt: date(decision.decidedAt),
            decisionRecord: encode(DsrSubstantiveDecisionSchema, decision),
            decisionRef: decision.decisionRef,
            legalEntityId,
            outcome: decision.outcome,
            right: decision.right,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Decision could not be recorded', cause)));
        return decision;
      },
    ),
    recordDsrVerification: Effect.fn('PrivacyOperationPostgresRepository.recordDsrVerification')(
      function* recordDsrVerificationEffect(tenantId, legalEntityId, actionInvocationId, verification) {
        yield* assertScope(tenantId, legalEntityId);
        yield* requireOpenDsrCase(tenantId, legalEntityId, verification.caseRef);
        const replayRows = yield* transaction
          .select({ record: dsrVerifications.verificationRecord })
          .from(dsrVerifications)
          .where(
            and(
              eq(dsrVerifications.tenantId, tenantId),
              eq(dsrVerifications.legalEntityId, legalEntityId),
              eq(dsrVerifications.actionInvocationId, actionInvocationId),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Verification replay could not be resolved', cause)));
        const replay = replayRows.at(0);
        if (replay !== undefined) {
          const retained = yield* decode(DsrVerificationSchema, replay.record, 'DSR Verification');
          return dsrVerificationEquivalent(retained, verification)
            ? retained
            : yield* conflict('DSR Verification Action invocation was replayed with different input');
        }
        yield* transaction
          .insert(dsrVerifications)
          .values({
            actionInvocationId,
            caseRef: verification.caseRef,
            legalEntityId,
            outcome: verification.outcome,
            subjectRef: verification.subjectRef,
            tenantId,
            verificationRecord: encode(DsrVerificationSchema, verification),
            verificationRef: verification.verificationRef,
            verificationScope: verification.scope,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Verification could not be recorded', cause)));
        return verification;
      },
    ),
    recordEligibility: Effect.fn('PrivacyOperationPostgresRepository.recordEligibility')(
      function* recordEligibilityEffect(tenantId, legalEntityId, actionInvocationId, record) {
        yield* assertScope(tenantId, legalEntityId);
        yield* transaction
          .insert(eligibilityEvidence)
          .values({
            actionInvocationId,
            evaluatedAt: date(record.evidence.trustedDecisionTime),
            evidenceId: record.evidenceId,
            evidenceRecord: encode(PrivacyEligibilityEvidenceSchema, record.evidence),
            legalEntityId,
            outcome: record.outcome.outcome,
            processingScopeRef: record.outcome.evaluatedScope.processingScopeRef.scopeId,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Eligibility Evidence could not be recorded', cause)));
        return record;
      },
    ),
    recordExternalObligation: Effect.fn('PrivacyOperationPostgresRepository.recordExternalObligation')(
      function* recordExternalObligationEffect(tenantId, legalEntityId, actionInvocationId, requested) {
        yield* assertScope(tenantId, legalEntityId);
        const rows = yield* transaction
          .select({ record: externalObligations.obligationRecord })
          .from(externalObligations)
          .where(
            and(
              eq(externalObligations.tenantId, tenantId),
              eq(externalObligations.legalEntityId, legalEntityId),
              eq(externalObligations.obligationId, requested.obligationId),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('External Obligation could not be loaded', cause)));
        const row = rows.at(0);
        if (row !== undefined) {
          const current = yield* decode(ExternalObligationSchema, row.record, 'External Obligation');
          // first: a refused content stays refused whatever revision it names, unlike a stale revision
          const obligation = yield* reviseExternalObligation(current, requested);
          if (obligation.revision !== current.revision + 1) {
            return yield* conflict('External Obligation revision must advance exactly once');
          }
          const changed = yield* transaction
            .update(externalObligations)
            .set({
              actionInvocationId,
              obligationRecord: encode(ExternalObligationSchema, obligation),
              revision: obligation.revision,
              status: obligation.executionStatus,
              updatedAt: date(obligation.updatedAt),
            })
            .where(
              and(
                eq(externalObligations.tenantId, tenantId),
                eq(externalObligations.legalEntityId, legalEntityId),
                eq(externalObligations.obligationId, obligation.obligationId),
                eq(externalObligations.revision, current.revision),
              ),
            )
            .returning({ obligationId: externalObligations.obligationId })
            .pipe(Effect.mapError((cause) => persistenceFailure('External Obligation could not be updated', cause)));
          if (changed.length !== 1) {
            return yield* conflict('External Obligation changed concurrently');
          }
          return obligation;
        }
        if (requested.revision !== 1) {
          return yield* conflict('A new External Obligation must start at revision one');
        }
        const obligation = yield* createExternalObligation(requested);
        yield* transaction
          .insert(externalObligations)
          .values({
            actionInvocationId,
            createdAt: date(obligation.createdAt),
            legalEntityId,
            measureId: obligation.measureId,
            obligationId: obligation.obligationId,
            obligationRecord: encode(ExternalObligationSchema, obligation),
            revision: obligation.revision,
            status: obligation.executionStatus,
            tenantId,
            updatedAt: date(obligation.updatedAt),
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('External Obligation could not be recorded', cause)));
        return obligation;
      },
    ),
    recordLegalHold: Effect.fn('PrivacyOperationPostgresRepository.recordLegalHold')(
      function* recordLegalHoldEffect(tenantId, legalEntityId, actionInvocationId, hold) {
        yield* assertScope(tenantId, legalEntityId);
        yield* transaction
          .insert(legalHolds)
          .values({
            actionInvocationId,
            effectiveFrom: date(hold.effectiveFrom),
            effectiveTo: date(hold.effectiveTo),
            holdRecord: encode(PrivacyLegalHoldSchema, hold),
            holdRef: hold.holdRef,
            legalEntityId,
            releasedAt: optionalDate(hold.releasedAt),
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Legal Hold could not be recorded', cause)));
        return hold;
      },
    ),
    recordOwnerContribution: Effect.fn('PrivacyOperationPostgresRepository.recordOwnerContribution')(
      function* recordOwnerContributionEffect(tenantId, legalEntityId, actionInvocationId, contribution) {
        yield* assertScope(tenantId, legalEntityId);
        const cases = yield* listDsrCases(tenantId, legalEntityId);
        if (
          !cases.some((caseRecord) =>
            caseRecord.controllerObligations.some(
              ({ obligationRef }) => obligationRef === contribution.controllerObligationRef,
            ),
          )
        ) {
          return yield* notFound('Owner Contribution does not match a retained Controller obligation');
        }
        const replayRows = yield* transaction
          .select({ record: ownerContributions.contributionRecord })
          .from(ownerContributions)
          .where(
            and(
              eq(ownerContributions.tenantId, tenantId),
              eq(ownerContributions.legalEntityId, legalEntityId),
              eq(ownerContributions.actionInvocationId, actionInvocationId),
            ),
          )
          .limit(1)
          .pipe(
            Effect.mapError((cause) => persistenceFailure('Owner Contribution replay could not be resolved', cause)),
          );
        const replay = replayRows.at(0);
        if (replay !== undefined) {
          const retained = yield* decode(OwnerContributionSchema, replay.record, 'Owner Contribution');
          return ownerContributionEquivalent(retained, contribution)
            ? retained
            : yield* conflict('Owner Contribution Action invocation was replayed with different input');
        }
        const latestRows = yield* transaction
          .select({ revision: ownerContributions.revision })
          .from(ownerContributions)
          .where(
            and(
              eq(ownerContributions.tenantId, tenantId),
              eq(ownerContributions.legalEntityId, legalEntityId),
              eq(ownerContributions.controllerObligationRef, contribution.controllerObligationRef),
              eq(ownerContributions.ownerModuleId, contribution.owningCapability),
              eq(ownerContributions.subjectRef, contribution.subjectRef),
              eq(ownerContributions.right, contribution.right),
            ),
          )
          .orderBy(desc(ownerContributions.revision))
          .limit(1)
          .pipe(
            Effect.mapError((cause) => persistenceFailure('Owner Contribution history could not be loaded', cause)),
          );
        if (contribution.revision !== (latestRows.at(0)?.revision ?? 0) + 1) {
          return yield* conflict('Owner Contribution revision must advance exactly once');
        }
        yield* transaction
          .insert(ownerContributions)
          .values({
            actionInvocationId,
            contributionId: contribution.contributionId,
            contributionRecord: encode(OwnerContributionSchema, contribution),
            controllerObligationRef: contribution.controllerObligationRef,
            legalEntityId,
            observedAt: date(contribution.observationTime),
            ownerModuleId: contribution.owningCapability,
            revision: contribution.revision,
            right: contribution.right,
            subjectRef: contribution.subjectRef,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Owner Contribution could not be recorded', cause)));
        return contribution;
      },
    ),
    recordOwnerOutcome: Effect.fn('PrivacyOperationPostgresRepository.recordOwnerOutcome')(
      function* recordOwnerOutcomeEffect(tenantId, legalEntityId, _actionInvocationId, request, authority) {
        yield* resolveValidatedOwnerExecutionHandoff(tenantId, legalEntityId, request, authority);
        const { outcome } = authority;
        const [held] = yield* transaction
          .select({ record: ownerExecutionOutcomes.outcomeRecord })
          .from(ownerExecutionOutcomes)
          .where(
            and(
              eq(ownerExecutionOutcomes.tenantId, tenantId),
              eq(ownerExecutionOutcomes.legalEntityId, legalEntityId),
              eq(ownerExecutionOutcomes.measureId, outcome.measureId),
              eq(ownerExecutionOutcomes.attempt, outcome.attempt),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('Owner Execution Outcome could not be read', cause)));
        if (held !== undefined) {
          // a second report of an attempt Privacy already holds: the same receipt is the same fact, anything else conflicts
          const stored = yield* decode(OwnerExecutionOutcomeSchema, held.record, 'Owner Execution Outcome');
          return isSameOwnerExecutionReceipt(stored, outcome)
            ? stored
            : yield* conflict('This Owner Execution Outcome attempt already holds another owner receipt');
        }
        yield* transaction
          .insert(ownerExecutionOutcomes)
          .values({
            attempt: outcome.attempt,
            legalEntityId,
            measureId: outcome.measureId,
            outcomeId: outcome.outcomeId,
            outcomeRecord: encode(OwnerExecutionOutcomeSchema, outcome),
            recordedAt: date(outcome.recordedAt),
            status: outcome.status,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Owner Execution Outcome could not be recorded', cause)));
        yield* transaction
          .update(privacyMeasureDispatches)
          .set({ status: outcome.status, updatedAt: date(outcome.recordedAt) })
          .where(
            and(
              eq(privacyMeasureDispatches.tenantId, tenantId),
              eq(privacyMeasureDispatches.legalEntityId, legalEntityId),
              eq(privacyMeasureDispatches.measureId, outcome.measureId),
            ),
          )
          .pipe(Effect.mapError((cause) => persistenceFailure('Privacy Measure status could not be updated', cause)));
        return outcome;
      },
    ),
    recordProcessingIntervention: Effect.fn('PrivacyOperationPostgresRepository.recordProcessingIntervention')(
      function* recordProcessingInterventionEffect(
        tenantId,
        legalEntityId,
        actionInvocationId,
        authorityResult: ProcessingInterventionAuthorityResult,
      ) {
        yield* assertScope(tenantId, legalEntityId);
        const { intervention } = authorityResult;
        if (!processingInterventionAuthorityMatches(authorityResult, actionInvocationId, tenantId, legalEntityId)) {
          return yield* conflict('Processing Intervention must come from an authoritative source');
        }
        const observed = comparePrivacyNoticeInstants(intervention.currentness.observedAt, authorityResult.asOf);
        if (observed === undefined || observed > 0 || authorityResult.receiptRef.length === 0) {
          return yield* conflict('Processing Intervention authority receipt does not match its materialized state');
        }
        const replayRows = yield* transaction
          .select({ record: processingInterventions.interventionRecord })
          .from(processingInterventions)
          .where(
            and(
              eq(processingInterventions.tenantId, tenantId),
              eq(processingInterventions.legalEntityId, legalEntityId),
              eq(processingInterventions.actionInvocationId, actionInvocationId),
            ),
          )
          .limit(1)
          .pipe(
            Effect.mapError((cause) =>
              persistenceFailure('Processing Intervention replay could not be resolved', cause),
            ),
          );
        const replay = replayRows.at(0);
        if (replay !== undefined) {
          const retained = yield* decode(PrivacyProcessingInterventionSchema, replay.record, 'Processing Intervention');
          return interventionEquivalent(retained, intervention)
            ? retained
            : yield* conflict('Processing Intervention Action invocation was replayed with different input');
        }
        yield* transaction
          .insert(processingInterventions)
          .values({
            actionInvocationId,
            interventionKind: intervention.kind,
            interventionRecord: encode(PrivacyProcessingInterventionSchema, intervention),
            interventionRef: intervention.interventionRef,
            legalEntityId,
            observedAt: date(intervention.currentness.observedAt),
            processingScopeRef: intervention.scope.processingScopeRef.scopeId,
            status: intervention.status,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Processing Intervention could not be recorded', cause)));
        return intervention;
      },
    ),
    recordRepresentation: Effect.fn('PrivacyOperationPostgresRepository.recordRepresentation')(
      function* recordRepresentationEffect(
        tenantId,
        legalEntityId,
        actionInvocationId,
        representationId,
        representation,
      ) {
        yield* assertScope(tenantId, legalEntityId);
        if (
          representation.representativePrincipal.tenantId !== tenantId ||
          representation.scope.subjectRef.tenantId !== tenantId
        ) {
          return yield* scopeMismatch('Privacy Representation references another tenant');
        }
        const subjectRows = yield* transaction
          .select({ id: privacySubjects.privacySubjectId })
          .from(privacySubjects)
          .where(
            and(
              eq(privacySubjects.tenantId, tenantId),
              eq(privacySubjects.legalEntityId, legalEntityId),
              eq(privacySubjects.privacySubjectId, representation.scope.subjectRef.resourceId),
            ),
          )
          .limit(1)
          .pipe(
            Effect.mapError((cause) => persistenceFailure('Representation Privacy Subject could not be loaded', cause)),
          );
        if (subjectRows.length === 0) {
          return yield* notFound('Representation Privacy Subject was not found');
        }
        const replayRows = yield* transaction
          .select({ record: privacyRepresentations.representationRecord })
          .from(privacyRepresentations)
          .where(
            and(
              eq(privacyRepresentations.tenantId, tenantId),
              eq(privacyRepresentations.legalEntityId, legalEntityId),
              eq(privacyRepresentations.actionInvocationId, actionInvocationId),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('Representation replay could not be resolved', cause)));
        const replay = replayRows.at(0);
        if (replay !== undefined) {
          const retained = yield* decode(RepresentationSchema, replay.record, 'Privacy Representation');
          return representationEquivalent(retained, representation)
            ? retained
            : yield* conflict('Representation Action invocation was replayed with different input');
        }
        yield* transaction
          .insert(privacyRepresentations)
          .values({
            actionInvocationId,
            legalEntityId,
            representationId,
            representationRecord: encode(RepresentationSchema, representation),
            representativePrincipalId: representation.representativePrincipal.principalId,
            subjectRef: representation.scope.subjectRef.resourceId,
            tenantId,
            validFrom: date(representation.validFrom),
            validTo: optionalDate(representation.validTo),
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Privacy Representation could not be recorded', cause)));
        return representation;
      },
    ),
    recordRetentionException: Effect.fn('PrivacyOperationPostgresRepository.recordRetentionException')(
      function* recordRetentionExceptionEffect(tenantId, legalEntityId, actionInvocationId, exception) {
        yield* assertScope(tenantId, legalEntityId);
        yield* transaction
          .insert(retentionExceptions)
          .values({
            actionInvocationId,
            effectiveFrom: date(exception.effectiveFrom),
            effectiveTo: date(exception.effectiveTo),
            exceptionRecord: encode(RetentionExceptionSchema, exception),
            exceptionRef: exception.exceptionRef,
            legalEntityId,
            releasedAt: optionalDate(exception.releasedAt),
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Retention Exception could not be recorded', cause)));
        return exception;
      },
    ),
    resolveDsrDeadlinePolicy: Effect.fn('PrivacyOperationPostgresRepository.resolveDsrDeadlinePolicy')(
      function* resolveDsrDeadlinePolicyEffect(tenantId, legalEntityId, _controllerRef, _receivedAt) {
        yield* assertScope(tenantId, legalEntityId);
        // No versioned Controller-policy catalog exists in this deployment yet. A
        // process-wide default would turn an unproven legal deadline into a fact, so
        // production remains explicitly fail-closed until the authoritative catalog
        // is available behind this repository port.
        return yield* failure(
          'privacy_operation_persistence_unavailable',
          'No authoritative versioned DSR deadline policy is configured',
        );
      },
    ),
    resolveEligibilityInputs: Effect.fn('PrivacyOperationPostgresRepository.resolveEligibilityInputs')(
      // fallow-ignore-next-line complexity -- Eligibility resolution atomically reconciles all independently versioned evidence streams before returning a decision input.
      function* resolveEligibilityInputsEffect(tenantId, legalEntityId, intendedScope, asOf, authority, standing) {
        yield* assertScope(tenantId, legalEntityId);
        const authorityResult = yield* decode(
          PrivacyApplicabilityEligibilityAuthorityResultSchema,
          authority,
          'Applicability Eligibility Authority',
        );
        const { applicabilityRows, basisHistory, consentResolution, interventionRows } = yield* loadEligibilityFacts({
          decisionRef: authorityResult.decisionRef,
          intendedScope,
          standing,
        });
        const interventions = yield* decodeAll(
          PrivacyProcessingInterventionSchema,
          interventionRows.map(({ record }) => record),
          'Processing Intervention',
        );
        const applicabilityRow = applicabilityRows.at(0);
        if (applicabilityRow === undefined) {
          return yield* notFound('Applicability Decision confirmed by authority was not found');
        }
        const persistedApplicability = yield* decode(
          PrivacyApplicabilityDecisionSchema,
          applicabilityRow.record,
          'Applicability Decision',
        );
        const applicabilityAuthorityError = validatePrivacyApplicabilityEligibilityAuthorityResult({
          asOf,
          authorityResult,
          decision: persistedApplicability,
          decisionRef: applicabilityRow.decisionId,
          intendedScope,
          legalEntityId,
          tenantId,
        });
        if (applicabilityAuthorityError !== undefined) {
          return yield* conflict(applicabilityAuthorityError);
        }
        const applicability = authorityResult.decisionOutcome === 'APPLICABLE' ? persistedApplicability : null;
        const applicabilityCurrentness =
          authorityResult.decisionOutcome === 'APPLICABLE'
            ? authoritativeCurrentness(
                authorityResult.decisionEvaluatedAt,
                authorityResult.decisionRef,
                'privacy.core.applicability-authority',
                authorityResult.validUntil,
              )
            : unavailableCurrentness(
                asOf,
                `authority_decision_${authorityResult.decisionOutcome.toLowerCase()}`,
                authorityResult.receiptRef,
              );

        const matchingBasis = basisHistory.filter(
          (assignment) =>
            assignment.scope.operation === intendedScope.operation &&
            assignment.effectiveFrom <= asOf &&
            (assignment.effectiveTo === null || asOf < assignment.effectiveTo) &&
            assignment.scope.controllerRef === intendedScope.controllerRef &&
            assignment.scope.processingScopeRef.scopeId === intendedScope.processingScopeRef.scopeId &&
            assignment.scope.processingScopeRef.scopeType === intendedScope.processingScopeRef.scopeType &&
            assignment.scope.purposeRef.resourceId === intendedScope.purposeRef &&
            assignment.scope.purposeVersionId === intendedScope.purposeVersionId,
        );
        const basisAssignment =
          matchingBasis.length === 1
            ? matchingBasis.find((assignment) => assignment.decision === 'APPROVED')
            : undefined;
        const legalBasis =
          basisAssignment === undefined
            ? null
            : {
                basisRef: `legal-basis:${basisAssignment.basis.toLowerCase()}`,
                basisVersion: basisAssignment.basisVersion,
                currentness: authoritativeCurrentness(
                  basisAssignment.provenance.recordedAt,
                  basisAssignment.assignmentRef.resourceId,
                  'privacy.core.legal-basis-assignments',
                  basisAssignment.effectiveTo ?? undefined,
                ),
                scope: intendedScope,
              };

        const consent = consentResolution.outcome === 'CURRENT' ? consentResolution.decision : null;
        let consentCurrentness: PrivacyInputCurrentness | null = null;
        if (consentResolution.outcome === 'CURRENT') {
          consentCurrentness = authoritativeCurrentness(
            consentResolution.decision.recordedAt,
            consentResolution.decision.decisionId,
            'privacy.core.consent-decisions',
          );
        } else if (consentResolution.outcome === 'CONFLICT') {
          consentCurrentness = unavailableCurrentness(asOf, 'conflict', 'privacy.core.consent-decisions');
        }

        const currentIntervention = (kind: PrivacyProcessingIntervention['kind']) =>
          currentProcessingIntervention(interventions, kind, intendedScope, asOf, standing);
        const objectionRecord = currentIntervention('OBJECTION');
        const restrictionRecord = currentIntervention('RESTRICTION');
        const objection = {
          currentness: objectionRecord.currentness,
          objectionRef: objectionRecord.interventionRef,
          scope: objectionRecord.scope,
          status: objectionRecord.status,
        };
        const restriction = {
          currentness: restrictionRecord.currentness,
          restrictionRef: restrictionRecord.interventionRef,
          scope: restrictionRecord.scope,
          status: restrictionRecord.status,
        };
        const authoritativeReferences = [
          ...(applicability === null
            ? []
            : [
                {
                  kind: 'PRIVACY_APPLICABILITY_DECISION',
                  reference: applicability.evaluatedAt,
                  revision: applicabilityCurrentness?.revision ?? 'unknown',
                },
              ]),
          ...(basisAssignment === undefined
            ? []
            : [
                {
                  kind: 'PRIVACY_LEGAL_BASIS_ASSIGNMENT',
                  reference: basisAssignment.assignmentRef.resourceId,
                  revision: basisAssignment.basisVersion,
                },
              ]),
          ...(consent === null
            ? []
            : [
                {
                  kind: 'PRIVACY_CONSENT_DECISION',
                  reference: consent.decisionId,
                  revision: consent.recordedAt,
                },
              ]),
          {
            kind: 'PRIVACY_PROCESSING_OBJECTION',
            reference: objection.objectionRef,
            revision: objection.currentness.revision,
          },
          {
            kind: 'PRIVACY_PROCESSING_RESTRICTION',
            reference: restriction.restrictionRef,
            revision: restriction.currentness.revision,
          },
        ];
        return {
          authoritativeReferences,
          input: {
            applicability,
            applicabilityCurrentness,
            applicabilityScope: authorityResult.scope,
            asOf,
            consent,
            consentCurrentness,
            intendedScope,
            legalBasis,
            legalEntityId,
            objection,
            restriction,
            tenantId,
          },
          policyRevisions:
            applicability?.policyIdentities.map(({ policyKey, policyVersion }) => ({
              policyRef: policyKey,
              revision: policyVersion,
            })) ?? [],
        };
      },
    ),
    resolveLegalHoldGovernance: Effect.fn('PrivacyOperationPostgresRepository.resolveLegalHoldGovernance')(
      function* resolveLegalHoldGovernanceEffect(tenantId, legalEntityId, _actorPrincipalRef, _request) {
        yield* assertScope(tenantId, legalEntityId);
        return yield* failure(
          'privacy_operation_persistence_unavailable',
          'Legal Hold governance authority is not configured for this deployment',
        );
      },
    ),
    resolveRetentionEvaluation,
    resolveRetentionExceptionGovernance: Effect.fn(
      'PrivacyOperationPostgresRepository.resolveRetentionExceptionGovernance',
    )(function* resolveRetentionExceptionGovernanceEffect(tenantId, legalEntityId, _actorPrincipalRef, _request) {
      yield* assertScope(tenantId, legalEntityId);
      return yield* failure(
        'privacy_operation_persistence_unavailable',
        'Retention Exception governance authority is not configured for this deployment',
      );
    }),
    resolveSourceSubjectReference,
    updateDsrCase: Effect.fn('PrivacyOperationPostgresRepository.updateDsrCase')(
      function* updateDsrCaseEffect(
        tenantId,
        legalEntityId,
        _actionInvocationId,
        mutation,
        expectedUpdatedAt,
        ownerInventory,
      ) {
        yield* assertScope(tenantId, legalEntityId);
        const caseRecord = yield* validateDsrCaseUpdate(tenantId, legalEntityId, mutation, ownerInventory);
        const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie));
        const predicate = and(
          eq(dsrCases.tenantId, tenantId),
          eq(dsrCases.legalEntityId, legalEntityId),
          eq(dsrCases.caseRef, caseRecord.caseRef),
          ...(caseRecord.status === 'CLOSED' ? [] : [sql`${dsrCases.caseStatus} <> 'CLOSED'`]),
          ...(expectedUpdatedAt === null ? [] : [eq(dsrCases.updatedAt, date(expectedUpdatedAt))]),
        );
        const changed = yield* transaction
          .update(dsrCases)
          .set({
            caseRecord: encode(DsrCaseSchema, caseRecord),
            caseStatus: caseRecord.status,
            updatedAt: now,
          })
          .where(predicate)
          .returning({ caseRef: dsrCases.caseRef })
          .pipe(Effect.mapError((cause) => persistenceFailure('DSR Case could not be updated', cause)));
        if (changed.length !== 1) {
          const concurrent = yield* getDsrCase(tenantId, legalEntityId, caseRecord.caseRef);
          return yield* Option.isNone(concurrent)
            ? notFound('DSR Case was not found')
            : conflict('DSR Case changed concurrently');
        }
        return caseRecord;
      },
    ),
    upsertDsrOwnerTask: Effect.fn('PrivacyOperationPostgresRepository.upsertDsrOwnerTask')(
      function* upsertDsrOwnerTaskEffect(tenantId, legalEntityId, actionInvocationId, authority) {
        yield* assertScope(tenantId, legalEntityId);
        const { request, task } = yield* materializeAndValidateDsrOwnerTask(tenantId, legalEntityId, authority);
        yield* requireDsrOwnerTaskObligation(tenantId, legalEntityId, task);
        const replay = yield* loadDsrOwnerTaskReplay(tenantId, legalEntityId, actionInvocationId);
        if (replay !== undefined) {
          const retained = yield* decode(DsrOwnerTaskSchema, replay.record, DSR_OWNER_TASK_LABEL);
          return dsrTaskEquivalent(retained, task)
            ? retained
            : yield* conflict('DSR Owner Task Action invocation was replayed with different input');
        }
        const currentRow = yield* loadCurrentDsrOwnerTask(tenantId, legalEntityId, request.taskRef);
        if (currentRow === undefined) {
          return yield* insertDsrOwnerTask(tenantId, legalEntityId, actionInvocationId, task);
        }
        return yield* updateDsrOwnerTask(tenantId, legalEntityId, actionInvocationId, currentRow, task);
      },
    ),
    upsertRetentionRule: Effect.fn('PrivacyOperationPostgresRepository.upsertRetentionRule')(
      function* upsertRetentionRuleEffect(tenantId, legalEntityId, actionInvocationId, resolution) {
        yield* assertScope(tenantId, legalEntityId);
        const { rule } = resolution;
        const gateAsOf = DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie));
        if (
          resolution.status !== 'CURRENT' ||
          resolution.tenantId !== tenantId ||
          resolution.legalEntityId !== legalEntityId ||
          resolution.asOf > gateAsOf ||
          !validatePrivacyRetentionRuleVersion(rule).valid
        ) {
          return yield* conflict('Retention Rule persistence requires an exact current trusted governance result');
        }
        const rows = yield* transaction
          .select({ ruleVersion: retentionRules.ruleVersion })
          .from(retentionRules)
          .where(
            and(
              eq(retentionRules.tenantId, tenantId),
              eq(retentionRules.legalEntityId, legalEntityId),
              eq(retentionRules.ruleRef, rule.ruleRef),
            ),
          )
          .orderBy(desc(retentionRules.ruleVersion))
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('Retention Rule history could not be loaded', cause)));
        const latest = rows.at(0)?.ruleVersion ?? 0;
        if (rule.ruleVersion !== latest + 1) {
          return yield* conflict('Retention Rule version must advance exactly once');
        }
        const retentionRuleId = yield* crypto.uuidV4();
        yield* transaction
          .insert(retentionRules)
          .values({
            actionInvocationId,
            contentScopeRef: rule.contentScopeRef,
            effectiveFrom: date(rule.effectiveFrom),
            effectiveTo: optionalDate(rule.effectiveTo),
            legalEntityId,
            retentionRuleId,
            ruleRecord: encode(PrivacyRetentionRuleVersionSchema, rule),
            ruleRef: rule.ruleRef,
            ruleVersion: rule.ruleVersion,
            tenantId,
          })
          .pipe(Effect.mapError((cause) => persistenceFailure('Retention Rule could not be recorded', cause)));
        return rule;
      },
    ),
    upsertTemporaryDsrExport: Effect.fn('PrivacyOperationPostgresRepository.upsertTemporaryDsrExport')(
      // fallow-ignore-next-line complexity -- Temporary export persistence deliberately keeps replay, expiry, scope, and immutable-evidence checks in one transaction.
      function* upsertTemporaryDsrExportEffect(tenantId, legalEntityId, actionInvocationId, temporaryExport) {
        yield* assertScope(tenantId, legalEntityId);
        const rows = yield* transaction
          .select({
            actionInvocationId: temporaryDsrExports.actionInvocationId,
            record: temporaryDsrExports.exportRecord,
          })
          .from(temporaryDsrExports)
          .where(
            and(
              eq(temporaryDsrExports.tenantId, tenantId),
              eq(temporaryDsrExports.legalEntityId, legalEntityId),
              eq(temporaryDsrExports.exportRef, temporaryExport.exportRef),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError((cause) => persistenceFailure('Temporary DSR Export could not be loaded', cause)));
        const row = rows.at(0);
        if (row === undefined) {
          yield* transaction
            .insert(temporaryDsrExports)
            .values({
              actionInvocationId,
              createdAt: date(temporaryExport.createdAt),
              deliveryOutputRef: temporaryExport.deliveryOutputRef,
              deliveryOutputRevision: temporaryExport.deliveryOutputRevision,
              disposedAt: temporaryExport.disposedAt === null ? null : date(temporaryExport.disposedAt),
              exportRecord: encode(TemporaryDsrExportSchema, temporaryExport),
              exportRef: temporaryExport.exportRef,
              legalEntityId,
              retainUntil: date(temporaryExport.retainUntil),
              tenantId,
              updatedAt: date(temporaryExport.createdAt),
            })
            .pipe(Effect.mapError((cause) => persistenceFailure('Temporary DSR Export could not be recorded', cause)));
          return temporaryExport;
        }
        const current = yield* decode(TemporaryDsrExportSchema, row.record, 'Temporary DSR Export');
        if (row.actionInvocationId === actionInvocationId) {
          return temporaryExportEquivalent(current, temporaryExport)
            ? current
            : yield* conflict('Temporary DSR Export Action invocation was replayed with different input');
        }
        if (
          current.deliveryOutputRef !== temporaryExport.deliveryOutputRef ||
          current.deliveryOutputRevision !== temporaryExport.deliveryOutputRevision ||
          current.createdAt !== temporaryExport.createdAt ||
          current.retainUntil !== temporaryExport.retainUntil ||
          current.storageRef !== temporaryExport.storageRef ||
          (current.disposedAt !== null && temporaryExport.disposedAt === null)
        ) {
          return yield* conflict('Temporary DSR Export immutable identity or disposition changed invalidly');
        }
        yield* transaction
          .update(temporaryDsrExports)
          .set({
            actionInvocationId,
            disposedAt: temporaryExport.disposedAt === null ? null : date(temporaryExport.disposedAt),
            exportRecord: encode(TemporaryDsrExportSchema, temporaryExport),
            updatedAt: DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie)),
          })
          .where(
            and(
              eq(temporaryDsrExports.tenantId, tenantId),
              eq(temporaryDsrExports.legalEntityId, legalEntityId),
              eq(temporaryDsrExports.exportRef, temporaryExport.exportRef),
            ),
          )
          .pipe(Effect.mapError((cause) => persistenceFailure('Temporary DSR Export could not be updated', cause)));
        return temporaryExport;
      },
    ),
  };
  return repository;
});

export const privacyOperationRepositoryForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): Effect.Effect<PrivacyOperationRepositoryService, OperationContextUnavailable, SecureRandom.SecureRandom> => {
  const { legalEntityId } = scope;
  return legalEntityId === undefined
    ? Effect.fail(scopeUnavailable())
    : makeRepository(transaction, { scope }).pipe(
        Effect.map((repository) => PrivacyOperationRepository.of(repository)),
      );
};

/**
 * The same owner service for one intake envelope: concurrent `resolveEligibilityInputs` calls share their reads.
 * Batches live only in the returned instance, so construct it once per request transaction.
 */
export const privacyIntakeRepositoryForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): Effect.Effect<PrivacyOperationRepositoryService, OperationContextUnavailable, SecureRandom.SecureRandom> =>
  scope.legalEntityId === undefined
    ? Effect.fail(scopeUnavailable())
    : makeRepository(transaction, { batchEligibility: true, scope }).pipe(
        Effect.map((repository) => PrivacyOperationRepository.of(repository)),
      );

/** Collect only actual owner SQL observations for the invoking Action. */
export const privacyOperationRepositoryWithReadEvidence = (
  transaction: ScopedTransaction,
  input: { readonly readEvidence: DataAccessEventInput[]; readonly scope: OperationalScope },
): Effect.Effect<PrivacyOperationRepositoryService, OperationContextUnavailable, SecureRandom.SecureRandom> =>
  // The exact trusted scope object is retained: its verified gateway provenance is not copied by a spread.
  input.scope.legalEntityId === undefined
    ? Effect.fail(scopeUnavailable())
    : makeRepository(transaction, { readEvidence: input.readEvidence, scope: input.scope });

export const privacyOperationRepositoryForPreparedSubject = Effect.fn('PrivacySubjectPreparation.repository')(
  function* preparedRepository(
    transaction: ScopedTransaction,
    input: { readonly prepared: PreparedPrivacySubject; readonly revision: string; readonly scope: OperationalScope },
  ): Effect.fn.Return<PrivacyOperationRepositoryService, OperationContextUnavailable, SecureRandom.SecureRandom> {
    const { prepared, revision, scope } = input;
    if (
      scope.legalEntityId === undefined ||
      revision !== prepared.compositionRevision ||
      !privacySubjectPreparationScopeMatches(prepared.scope, scope)
    ) {
      return yield* scopeUnavailable();
    }
    return yield* makeRepository(transaction, { scope, subjectPreparation: prepared });
  },
);
