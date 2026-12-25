import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { identity } from 'effect';

// <generated-governed-http-api-imports>
import { AcknowledgePrivacyNoticeActionApi } from './apis/acknowledge-privacy-notice-action.ts';
import { AddProcessingPurposeVersionActionApi } from './apis/add-processing-purpose-version-action.ts';
import { AdmitSourceProcessingSubjectsActionApi } from './apis/admit-source-processing-subjects-action.ts';
import { ApplicabilityDecisionsApi } from './apis/applicability-decisions.ts';
import { AssignDsrResolverActionApi } from './apis/assign-dsr-resolver-action.ts';
import { AssignLegalBasisActionApi } from './apis/assign-legal-basis-action.ts';
import { AssignPrivacyResponsibilityActionApi } from './apis/assign-privacy-responsibility-action.ts';
import { BindPreVerificationSubjectActionApi } from './apis/bind-pre-verification-subject-action.ts';
import { ConsentSelfServiceActionApi } from './apis/consent-self-service-action.ts';
import { CreateDsrCaseActionApi } from './apis/create-dsr-case-action.ts';
import { CreateNoticeVersionActionApi } from './apis/create-notice-version-action.ts';
import { CreatePrivacySubjectActionApi } from './apis/create-privacy-subject-action.ts';
import { CreateProcessingActivityActionApi } from './apis/create-processing-activity-action.ts';
import { CreateProcessingPurposeActionApi } from './apis/create-processing-purpose-action.ts';
import { CreateSourceProcessingAuthorizationActionApi } from './apis/create-source-processing-authorization-action.ts';
import { CurrentConsentApi } from './apis/current-consent.ts';
import { DispatchPrivacyMeasureActionApi } from './apis/dispatch-privacy-measure-action.ts';
import { DsrCasesApi } from './apis/dsr-cases.ts';
import { EndSourceProcessingAuthorizationActionApi } from './apis/end-source-processing-authorization-action.ts';
import { EnqueueRetentionEvaluationActionApi } from './apis/enqueue-retention-evaluation-action.ts';
import { EvaluateProcessingEligibilityActionApi } from './apis/evaluate-processing-eligibility-action.ts';
import { IssueDsrDeliveryAccessActionApi } from './apis/issue-dsr-delivery-access-action.ts';
import { LegalBasisAssignmentsApi } from './apis/legal-basis-assignments.ts';
import { MeasureExecutionEligibilityApi } from './apis/measure-execution-eligibility.ts';
import { NoticePresentationApi } from './apis/notice-presentation.ts';
import { NoticeVersionsApi } from './apis/notice-versions.ts';
import { OrganizationBusinessApplicabilityApi } from './apis/organization-business-applicability.ts';
import { OrganizationIcoApplicabilityApi } from './apis/organization-ico-applicability.ts';
import { OrganizationProfileIcoApplicabilityApi } from './apis/organization-profile-ico-applicability.ts';
import { OwnConsentsApi } from './apis/own-consents.ts';
import { OwnerInventoryApi } from './apis/owner-inventory.ts';
import { PreVerificationBindingsApi } from './apis/pre-verification-bindings.ts';
import { PreVerificationEligibilityApi } from '@app/privacy-contracts/pre-verification-eligibility';
import { PrivacySubjectsApi } from './apis/privacy-subjects.ts';
import { ProcessingActivitiesApi } from './apis/processing-activities.ts';
import { ProcessingEligibilityApi } from './apis/processing-eligibility.ts';
import { ProcessingPurposesApi } from './apis/processing-purposes.ts';
import { RecordAntiResurrectionProtectionActionApi } from './apis/record-anti-resurrection-protection-action.ts';
import { RecordApplicabilityPolicyActionApi } from './apis/record-applicability-policy-action.ts';
import { RecordConsentDecisionActionApi } from './apis/record-consent-decision-action.ts';
import { RecordDispositionDecisionActionApi } from './apis/record-disposition-decision-action.ts';
import { RecordDsrDeadlineActionApi } from './apis/record-dsr-deadline-action.ts';
import { RecordDsrDeliveryEvidenceActionApi } from './apis/record-dsr-delivery-evidence-action.ts';
import { RecordDsrResponseActionApi } from './apis/record-dsr-response-action.ts';
import { RecordDsrSubstantiveDecisionActionApi } from './apis/record-dsr-substantive-decision-action.ts';
import { RecordDsrVerificationActionApi } from './apis/record-dsr-verification-action.ts';
import { RecordExternalObligationActionApi } from './apis/record-external-obligation-action.ts';
import { RecordLegalHoldActionApi } from './apis/record-legal-hold-action.ts';
import { RecordNoticeProvisionActionApi } from './apis/record-notice-provision-action.ts';
import { RecordOwnerContributionActionApi } from './apis/record-owner-contribution-action.ts';
import { RecordOwnerExecutionOutcomeActionApi } from './apis/record-owner-execution-outcome-action.ts';
import { RecordPrivacyApplicabilityActionApi } from './apis/record-privacy-applicability-action.ts';
import { RecordPrivacyRepresentationActionApi } from './apis/record-privacy-representation-action.ts';
import { RecordProcessingInterventionActionApi } from './apis/record-processing-intervention-action.ts';
import { RecordRetentionExceptionActionApi } from './apis/record-retention-exception-action.ts';
import { ResponsibilityAssignmentsApi } from './apis/responsibility-assignments.ts';
import { RetentionClassificationApi } from '@app/privacy-contracts/retention-classification';
import { RetentionRulesApi } from './apis/retention-rules.ts';
import { SourceProcessingEligibilityApi } from '@app/privacy-contracts/source-processing-eligibility';
import { SourceProcessingEligibilitySetApi } from '@app/privacy-contracts/source-processing-eligibility-set';
import { TransitionProcessingActivityActionApi } from './apis/transition-processing-activity-action.ts';
import { UpdateDsrCaseActionApi } from './apis/update-dsr-case-action.ts';
import { UpsertDsrOwnerTaskActionApi } from './apis/upsert-dsr-owner-task-action.ts';
import { UpsertRetentionRuleActionApi } from './apis/upsert-retention-rule-action.ts';
import { UpsertTemporaryDsrExportActionApi } from './apis/upsert-temporary-dsr-export-action.ts';
import { WithdrawPreVerificationBindingActionApi } from './apis/withdraw-pre-verification-binding-action.ts';
// </generated-governed-http-api-imports>

export {
  ApplicabilityDecisionsRequestSchema,
  ApplicabilityDecisionsResponseSchema,
  ApplicabilityDecisionsAuthenticationProblemSchema,
  ApplicabilityDecisionsInvalidProblemSchema,
  ApplicabilityDecisionsUnavailableProblemSchema,
  ApplicabilityDecisionsForbiddenProblemSchema,
  ApplicabilityDecisionsNotFoundProblemSchema,
  ApplicabilityDecisionsPolicyProblemSchema,
  ApplicabilityDecisionsPolicyConflictProblemSchema,
  ApplicabilityDecisionsInternalProblemSchema,
  ApplicabilityDecisionsApi,
} from './apis/applicability-decisions.ts';
export type { ApplicabilityDecisionsRequest, ApplicabilityDecisionsResponse } from './apis/applicability-decisions.ts';
export {
  CurrentConsentRequestSchema,
  CurrentConsentResponseSchema,
  CurrentConsentAuthenticationProblemSchema,
  CurrentConsentInvalidProblemSchema,
  CurrentConsentUnavailableProblemSchema,
  CurrentConsentForbiddenProblemSchema,
  CurrentConsentNotFoundProblemSchema,
  CurrentConsentPolicyProblemSchema,
  CurrentConsentPolicyConflictProblemSchema,
  CurrentConsentInternalProblemSchema,
  CurrentConsentApi,
} from './apis/current-consent.ts';
export type { CurrentConsentRequest, CurrentConsentResponse } from './apis/current-consent.ts';
export {
  DsrCasesRequestSchema,
  DsrCasesResponseSchema,
  DsrCasesAuthenticationProblemSchema,
  DsrCasesInvalidProblemSchema,
  DsrCasesUnavailableProblemSchema,
  DsrCasesForbiddenProblemSchema,
  DsrCasesNotFoundProblemSchema,
  DsrCasesPolicyProblemSchema,
  DsrCasesPolicyConflictProblemSchema,
  DsrCasesInternalProblemSchema,
  DsrCasesApi,
} from './apis/dsr-cases.ts';
export type { DsrCasesRequest, DsrCasesResponse } from './apis/dsr-cases.ts';
export {
  LegalBasisAssignmentsRequestSchema,
  LegalBasisAssignmentsResponseSchema,
  LegalBasisAssignmentsAuthenticationProblemSchema,
  LegalBasisAssignmentsInvalidProblemSchema,
  LegalBasisAssignmentsUnavailableProblemSchema,
  LegalBasisAssignmentsForbiddenProblemSchema,
  LegalBasisAssignmentsNotFoundProblemSchema,
  LegalBasisAssignmentsPolicyProblemSchema,
  LegalBasisAssignmentsPolicyConflictProblemSchema,
  LegalBasisAssignmentsInternalProblemSchema,
  LegalBasisAssignmentsApi,
} from './apis/legal-basis-assignments.ts';
export type { LegalBasisAssignmentsRequest, LegalBasisAssignmentsResponse } from './apis/legal-basis-assignments.ts';
export {
  NoticeVersionsRequestSchema,
  NoticeVersionsResponseSchema,
  NoticeVersionsAuthenticationProblemSchema,
  NoticeVersionsInvalidProblemSchema,
  NoticeVersionsUnavailableProblemSchema,
  NoticeVersionsForbiddenProblemSchema,
  NoticeVersionsNotFoundProblemSchema,
  NoticeVersionsPolicyProblemSchema,
  NoticeVersionsPolicyConflictProblemSchema,
  NoticeVersionsInternalProblemSchema,
  NoticeVersionsApi,
} from './apis/notice-versions.ts';
export type { NoticeVersionsRequest, NoticeVersionsResponse } from './apis/notice-versions.ts';
export {
  OwnerInventoryRequestSchema,
  OwnerInventoryResponseSchema,
  OwnerInventoryAuthenticationProblemSchema,
  OwnerInventoryInvalidProblemSchema,
  OwnerInventoryUnavailableProblemSchema,
  OwnerInventoryForbiddenProblemSchema,
  OwnerInventoryNotFoundProblemSchema,
  OwnerInventoryPolicyProblemSchema,
  OwnerInventoryPolicyConflictProblemSchema,
  OwnerInventoryInternalProblemSchema,
  OwnerInventoryApi,
} from './apis/owner-inventory.ts';
export type { OwnerInventoryRequest, OwnerInventoryResponse } from './apis/owner-inventory.ts';
export {
  PrivacySubjectsRequestSchema,
  PrivacySubjectsResponseSchema,
  PrivacySubjectsAuthenticationProblemSchema,
  PrivacySubjectsInvalidProblemSchema,
  PrivacySubjectsUnavailableProblemSchema,
  PrivacySubjectsForbiddenProblemSchema,
  PrivacySubjectsNotFoundProblemSchema,
  PrivacySubjectsPolicyProblemSchema,
  PrivacySubjectsPolicyConflictProblemSchema,
  PrivacySubjectsInternalProblemSchema,
  PrivacySubjectsApi,
} from './apis/privacy-subjects.ts';
export type { PrivacySubjectsRequest, PrivacySubjectsResponse } from './apis/privacy-subjects.ts';
export {
  ProcessingActivitiesRequestSchema,
  ProcessingActivitiesResponseSchema,
  ProcessingActivitiesAuthenticationProblemSchema,
  ProcessingActivitiesInvalidProblemSchema,
  ProcessingActivitiesUnavailableProblemSchema,
  ProcessingActivitiesForbiddenProblemSchema,
  ProcessingActivitiesNotFoundProblemSchema,
  ProcessingActivitiesPolicyProblemSchema,
  ProcessingActivitiesPolicyConflictProblemSchema,
  ProcessingActivitiesInternalProblemSchema,
  ProcessingActivitiesApi,
} from './apis/processing-activities.ts';
export type { ProcessingActivitiesRequest, ProcessingActivitiesResponse } from './apis/processing-activities.ts';
export {
  ProcessingEligibilityRequestSchema,
  ProcessingEligibilityResponseSchema,
  ProcessingEligibilityAuthenticationProblemSchema,
  ProcessingEligibilityInvalidProblemSchema,
  ProcessingEligibilityUnavailableProblemSchema,
  ProcessingEligibilityForbiddenProblemSchema,
  ProcessingEligibilityNotFoundProblemSchema,
  ProcessingEligibilityPolicyProblemSchema,
  ProcessingEligibilityPolicyConflictProblemSchema,
  ProcessingEligibilityInternalProblemSchema,
  ProcessingEligibilityApi,
} from './apis/processing-eligibility.ts';
export type { ProcessingEligibilityRequest, ProcessingEligibilityResponse } from './apis/processing-eligibility.ts';
export {
  ProcessingPurposesRequestSchema,
  ProcessingPurposesResponseSchema,
  ProcessingPurposesAuthenticationProblemSchema,
  ProcessingPurposesInvalidProblemSchema,
  ProcessingPurposesUnavailableProblemSchema,
  ProcessingPurposesForbiddenProblemSchema,
  ProcessingPurposesNotFoundProblemSchema,
  ProcessingPurposesPolicyProblemSchema,
  ProcessingPurposesPolicyConflictProblemSchema,
  ProcessingPurposesInternalProblemSchema,
  ProcessingPurposesApi,
} from './apis/processing-purposes.ts';
export type { ProcessingPurposesRequest, ProcessingPurposeReadItem } from './apis/processing-purposes.ts';
export {
  ResponsibilityAssignmentsRequestSchema,
  ResponsibilityAssignmentsResponseSchema,
  ResponsibilityAssignmentsAuthenticationProblemSchema,
  ResponsibilityAssignmentsInvalidProblemSchema,
  ResponsibilityAssignmentsUnavailableProblemSchema,
  ResponsibilityAssignmentsForbiddenProblemSchema,
  ResponsibilityAssignmentsNotFoundProblemSchema,
  ResponsibilityAssignmentsPolicyProblemSchema,
  ResponsibilityAssignmentsPolicyConflictProblemSchema,
  ResponsibilityAssignmentsInternalProblemSchema,
  ResponsibilityAssignmentsApi,
} from './apis/responsibility-assignments.ts';
export type {
  ResponsibilityAssignmentsRequest,
  ResponsibilityAssignmentsResponse,
} from './apis/responsibility-assignments.ts';
export {
  RetentionRulesRequestSchema,
  RetentionRulesResponseSchema,
  RetentionRulesAuthenticationProblemSchema,
  RetentionRulesInvalidProblemSchema,
  RetentionRulesUnavailableProblemSchema,
  RetentionRulesForbiddenProblemSchema,
  RetentionRulesNotFoundProblemSchema,
  RetentionRulesPolicyProblemSchema,
  RetentionRulesPolicyConflictProblemSchema,
  RetentionRulesInternalProblemSchema,
  RetentionRulesApi,
} from './apis/retention-rules.ts';
export type { RetentionRulesRequest, RetentionRulesResponse } from './apis/retention-rules.ts';

export const privacyMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type PrivacyMarker = typeof privacyMarkerSchema.Type;

export const privacyReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: privacyMarkerSchema,
});
export type PrivacyReadiness = typeof privacyReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const privacyFoundationApi = HttpApi.make('PrivacyApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/privacy/readiness', { success: privacyReadinessSchema }),
  ),
);

export const privacyApi = HttpApi.make('PrivacyApi')
  .addHttpApi(privacyFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(AcknowledgePrivacyNoticeActionApi)
  .addHttpApi(AddProcessingPurposeVersionActionApi)
  .addHttpApi(AdmitSourceProcessingSubjectsActionApi)
  .addHttpApi(ApplicabilityDecisionsApi)
  .addHttpApi(AssignDsrResolverActionApi)
  .addHttpApi(AssignLegalBasisActionApi)
  .addHttpApi(AssignPrivacyResponsibilityActionApi)
  .addHttpApi(BindPreVerificationSubjectActionApi)
  .addHttpApi(ConsentSelfServiceActionApi)
  .addHttpApi(CreateDsrCaseActionApi)
  .addHttpApi(CreateNoticeVersionActionApi)
  .addHttpApi(CreatePrivacySubjectActionApi)
  .addHttpApi(CreateProcessingActivityActionApi)
  .addHttpApi(CreateProcessingPurposeActionApi)
  .addHttpApi(CreateSourceProcessingAuthorizationActionApi)
  .addHttpApi(CurrentConsentApi)
  .addHttpApi(DispatchPrivacyMeasureActionApi)
  .addHttpApi(DsrCasesApi)
  .addHttpApi(EndSourceProcessingAuthorizationActionApi)
  .addHttpApi(EnqueueRetentionEvaluationActionApi)
  .addHttpApi(EvaluateProcessingEligibilityActionApi)
  .addHttpApi(IssueDsrDeliveryAccessActionApi)
  .addHttpApi(LegalBasisAssignmentsApi)
  .addHttpApi(MeasureExecutionEligibilityApi)
  .addHttpApi(NoticePresentationApi)
  .addHttpApi(NoticeVersionsApi)
  .addHttpApi(OrganizationBusinessApplicabilityApi)
  .addHttpApi(OrganizationIcoApplicabilityApi)
  .addHttpApi(OrganizationProfileIcoApplicabilityApi)
  .addHttpApi(OwnConsentsApi)
  .addHttpApi(OwnerInventoryApi)
  .addHttpApi(PreVerificationBindingsApi)
  .addHttpApi(PreVerificationEligibilityApi)
  .addHttpApi(PrivacySubjectsApi)
  .addHttpApi(ProcessingActivitiesApi)
  .addHttpApi(ProcessingEligibilityApi)
  .addHttpApi(ProcessingPurposesApi)
  .addHttpApi(RecordAntiResurrectionProtectionActionApi)
  .addHttpApi(RecordApplicabilityPolicyActionApi)
  .addHttpApi(RecordConsentDecisionActionApi)
  .addHttpApi(RecordDispositionDecisionActionApi)
  .addHttpApi(RecordDsrDeadlineActionApi)
  .addHttpApi(RecordDsrDeliveryEvidenceActionApi)
  .addHttpApi(RecordDsrResponseActionApi)
  .addHttpApi(RecordDsrSubstantiveDecisionActionApi)
  .addHttpApi(RecordDsrVerificationActionApi)
  .addHttpApi(RecordExternalObligationActionApi)
  .addHttpApi(RecordLegalHoldActionApi)
  .addHttpApi(RecordNoticeProvisionActionApi)
  .addHttpApi(RecordOwnerContributionActionApi)
  .addHttpApi(RecordOwnerExecutionOutcomeActionApi)
  .addHttpApi(RecordPrivacyApplicabilityActionApi)
  .addHttpApi(RecordPrivacyRepresentationActionApi)
  .addHttpApi(RecordProcessingInterventionActionApi)
  .addHttpApi(RecordRetentionExceptionActionApi)
  .addHttpApi(ResponsibilityAssignmentsApi)
  .addHttpApi(RetentionClassificationApi)
  .addHttpApi(RetentionRulesApi)
  .addHttpApi(SourceProcessingEligibilityApi)
  .addHttpApi(SourceProcessingEligibilitySetApi)
  .addHttpApi(TransitionProcessingActivityActionApi)
  .addHttpApi(UpdateDsrCaseActionApi)
  .addHttpApi(UpsertDsrOwnerTaskActionApi)
  .addHttpApi(UpsertRetentionRuleActionApi)
  .addHttpApi(UpsertTemporaryDsrExportActionApi)
  .addHttpApi(WithdrawPreVerificationBindingActionApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const privacyOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'PrivacyApi:privacy:readiness',
    routePath: '/privacy/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const privacyApiContract = {
  apiPrefix: '/privacy-api',
  basePath: '/privacy-api/privacy',
  ownerId: 'privacy',
  readinessPath: '/privacy-api/privacy/readiness',
} as const;

export {
  CreateProcessingPurposePayloadSchema,
  CreateProcessingPurposeResultSchema,
} from './actions/create-processing-purpose.ts';
export { CreateNoticeVersionPayloadSchema, CreateNoticeVersionResultSchema } from './actions/create-notice-version.ts';
export { CreatePrivacySubjectPayloadSchema } from './actions/create-privacy-subject.ts';
export { SourceProcessingContextSchema } from './domain/source-processing-context.ts';
export type { SourceProcessingContext } from './domain/source-processing-context.ts';

export {
  MeasureExecutionEligibilityRequestSchema,
  MeasureExecutionEligibilityResponseSchema,
} from './apis/measure-execution-eligibility.ts';
export type {
  MeasureExecutionEligibilityRequest,
  MeasureExecutionEligibilityResponse,
} from './apis/measure-execution-eligibility.ts';

export {
  OrganizationIcoApplicabilityContextSchema,
  OrganizationIcoApplicabilityRequestSchema,
  OrganizationIcoApplicabilityResponseSchema,
} from './apis/organization-ico-applicability.ts';
export type {
  OrganizationIcoApplicabilityContext,
  OrganizationIcoApplicabilityRequest,
  OrganizationIcoApplicabilityResponse,
} from './apis/organization-ico-applicability.ts';
export {
  OrganizationProfileIcoApplicabilityContextSchema,
  OrganizationProfileIcoApplicabilityRequestSchema,
  OrganizationProfileIcoApplicabilityResponseSchema,
} from './apis/organization-profile-ico-applicability.ts';
export type {
  OrganizationProfileIcoApplicabilityContext,
  OrganizationProfileIcoApplicabilityRequest,
  OrganizationProfileIcoApplicabilityResponse,
} from './apis/organization-profile-ico-applicability.ts';
export {
  OrganizationBusinessApplicabilityIntentSchema,
  OrganizationBusinessSourceIntentSchema,
  OrganizationBusinessApplicabilityRequestSchema,
  OrganizationBusinessApplicabilityContextSchema,
  OrganizationBusinessApplicabilityCurrentSchema,
  OrganizationBusinessApplicabilityLiveProofSchema,
  OrganizationBusinessSourceOnboardLiveProofSchema,
  OrganizationBusinessSourceProfileCreateLiveProofSchema,
  OrganizationBusinessApplicabilityResponseSchema,
} from './apis/organization-business-applicability.ts';
export type {
  OrganizationBusinessApplicabilityIntent,
  OrganizationBusinessSourceIntent,
  OrganizationBusinessApplicabilityRequest,
  OrganizationBusinessApplicabilityContext,
  OrganizationBusinessApplicabilityCurrent,
  OrganizationBusinessApplicabilityResponse,
} from './apis/organization-business-applicability.ts';
