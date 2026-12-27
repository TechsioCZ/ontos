import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import type { OwnerActionApprovals } from '@app/core-runtime/access/approvals/owner-runtime';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { PrivacyStaffFirstBuildLive } from '../src/persistence/privacy-staff-entries.ts';
import { dsrCaseStaffIndexUnit } from '../src/search/dsr-case.staff-index.ts';
import { privacyStaffSearchDeployment } from '../src/staff-search.registrations.ts';
import { privacyBackendRegistration as privacyRegistration } from '../vertical.runtime-declaration.ts';
import { PrivacySubjectPartyCredentialsLive } from '../src/persistence/privacy-subject-party-credentials.ts';
import { PrivacySubjectPartyOwnerLive } from '../src/persistence/privacy-subject-party-owner.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  gatewayAssertionRedemptionPgClient,
} from '../src/auth/gateway-assertion-redemption-runtime.ts';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import {
  ActionAuthorizationPreflightDatabaseLive,
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  DatabaseConfigLive,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import type { ActionRuntime, GatewayAssertionRedemptionService, ReadRuntime } from '@app/core-runtime';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  ActionPermissionLive,
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { FetchHttpClient } from 'effect/http';
import { PgClient } from '@effect/sql-pg';
import { Reactivity } from 'effect/reactivity';
import { ultramodernDeliveryUnit, ultramodernApiMarker } from '../shared/ultramodern-build.ts';
import { Effect, HttpApiBuilder, Layer, Schema } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import { Layer as GovernedReadLayer, References, Tracer, Logger } from 'effect';

// <generated-governed-http-handler-support-imports>
import {
  ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive,
  authenticateOperationPrincipal as authenticateOwnerApprovalPrincipal,
} from './auth/action-principal.ts';
import { GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive } from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>

// <generated-governed-http-handler-imports>
import { acknowledgePrivacyNoticeActionApiLive } from './acknowledge-privacy-notice-action-server.ts';
import { addProcessingPurposeVersionActionApiLive } from './add-processing-purpose-version-action-server.ts';
import { admitSourceProcessingSubjectsActionApiLive } from './admit-source-processing-subjects-action-server.ts';
import { applicabilityDecisionsReadApiLive } from './applicability-decisions-read-server.ts';
import { assignDsrResolverActionApiLive } from './assign-dsr-resolver-action-server.ts';
import { assignLegalBasisActionApiLive } from './assign-legal-basis-action-server.ts';
import { assignPrivacyResponsibilityActionApiLive } from './assign-privacy-responsibility-action-server.ts';
import { bindPreVerificationSubjectActionApiLive } from './bind-pre-verification-subject-action-server.ts';
import { consentSelfServiceActionApiLive } from './consent-self-service-action-server.ts';
import { createDsrCaseActionApiLive } from './create-dsr-case-action-server.ts';
import { createNoticeVersionActionApiLive } from './create-notice-version-action-server.ts';
import { createPrivacySubjectActionApiLive } from './create-privacy-subject-action-server.ts';
import { createProcessingActivityActionApiLive } from './create-processing-activity-action-server.ts';
import { createProcessingPurposeActionApiLive } from './create-processing-purpose-action-server.ts';
import { createSourceProcessingAuthorizationActionApiLive } from './create-source-processing-authorization-action-server.ts';
import { currentConsentReadApiLive } from './current-consent-read-server.ts';
import { dispatchPrivacyMeasureActionApiLive } from './dispatch-privacy-measure-action-server.ts';
import { dsrCasesReadApiLive } from './dsr-cases-read-server.ts';
import { endSourceProcessingAuthorizationActionApiLive } from './end-source-processing-authorization-action-server.ts';
import { enqueueRetentionEvaluationActionApiLive } from './enqueue-retention-evaluation-action-server.ts';
import { evaluateProcessingEligibilityActionApiLive } from './evaluate-processing-eligibility-action-server.ts';
import { issueDsrDeliveryAccessActionApiLive } from './issue-dsr-delivery-access-action-server.ts';
import { legalBasisAssignmentsReadApiLive } from './legal-basis-assignments-read-server.ts';
import { measureExecutionEligibilityReadApiLive } from './measure-execution-eligibility-read-server.ts';
import { noticePresentationReadApiLive } from './notice-presentation-read-server.ts';
import { noticeVersionsReadApiLive } from './notice-versions-read-server.ts';
import { organizationBusinessApplicabilityReadApiLive } from './organization-business-applicability-read-server.ts';
import { organizationIcoApplicabilityReadApiLive } from './organization-ico-applicability-read-server.ts';
import { organizationProfileIcoApplicabilityReadApiLive } from './organization-profile-ico-applicability-read-server.ts';
import { ownConsentsReadApiLive } from './own-consents-read-server.ts';
import { ownerInventoryReadApiLive } from './owner-inventory-read-server.ts';
import { preVerificationBindingsReadApiLive } from './pre-verification-bindings-read-server.ts';
import { preVerificationEligibilityReadApiLive } from './pre-verification-eligibility-read-server.ts';
import { privacySubjectsReadApiLive } from './privacy-subjects-read-server.ts';
import { processingActivitiesReadApiLive } from './processing-activities-read-server.ts';
import { processingEligibilityReadApiLive } from './processing-eligibility-read-server.ts';
import { processingPurposesReadApiLive } from './processing-purposes-read-server.ts';
import { recordAntiResurrectionProtectionActionApiLive } from './record-anti-resurrection-protection-action-server.ts';
import { recordApplicabilityPolicyActionApiLive } from './record-applicability-policy-action-server.ts';
import { recordConsentDecisionActionApiLive } from './record-consent-decision-action-server.ts';
import { recordDispositionDecisionActionApiLive } from './record-disposition-decision-action-server.ts';
import { recordDsrDeadlineActionApiLive } from './record-dsr-deadline-action-server.ts';
import { recordDsrDeliveryEvidenceActionApiLive } from './record-dsr-delivery-evidence-action-server.ts';
import { recordDsrResponseActionApiLive } from './record-dsr-response-action-server.ts';
import { recordDsrSubstantiveDecisionActionApiLive } from './record-dsr-substantive-decision-action-server.ts';
import { recordDsrVerificationActionApiLive } from './record-dsr-verification-action-server.ts';
import { recordExternalObligationActionApiLive } from './record-external-obligation-action-server.ts';
import { recordLegalHoldActionApiLive } from './record-legal-hold-action-server.ts';
import { recordNoticeProvisionActionApiLive } from './record-notice-provision-action-server.ts';
import { recordOwnerContributionActionApiLive } from './record-owner-contribution-action-server.ts';
import { recordOwnerExecutionOutcomeActionApiLive } from './record-owner-execution-outcome-action-server.ts';
import { recordPrivacyApplicabilityActionApiLive } from './record-privacy-applicability-action-server.ts';
import { recordPrivacyRepresentationActionApiLive } from './record-privacy-representation-action-server.ts';
import { recordProcessingInterventionActionApiLive } from './record-processing-intervention-action-server.ts';
import { recordRetentionExceptionActionApiLive } from './record-retention-exception-action-server.ts';
import { responsibilityAssignmentsReadApiLive } from './responsibility-assignments-read-server.ts';
import { retentionClassificationReadApiLive } from './retention-classification-read-server.ts';
import { retentionRulesReadApiLive } from './retention-rules-read-server.ts';
import { sourceProcessingEligibilityReadApiLive } from './source-processing-eligibility-read-server.ts';
import { sourceProcessingEligibilitySetReadApiLive } from './source-processing-eligibility-set-read-server.ts';
import { transitionProcessingActivityActionApiLive } from './transition-processing-activity-action-server.ts';
import { updateDsrCaseActionApiLive } from './update-dsr-case-action-server.ts';
import { upsertDsrOwnerTaskActionApiLive } from './upsert-dsr-owner-task-action-server.ts';
import { upsertRetentionRuleActionApiLive } from './upsert-retention-rule-action-server.ts';
import { upsertTemporaryDsrExportActionApiLive } from './upsert-temporary-dsr-export-action-server.ts';
import { withdrawPreVerificationBindingActionApiLive } from './withdraw-pre-verification-binding-action-server.ts';
// </generated-governed-http-handler-imports>

import { privacyApi, privacyMarkerSchema, privacyOperationContexts } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import { ConsentSelfServiceAuthorityUnavailableLive } from '../src/actions/consent-self-service-authority.ts';
import { OwnConsentAuthorityLive } from '../src/integrations/commerce-customer-context/own-consent-authority.service.ts';
import { PrivacyApplicabilityBusinessFactAuthorityLive } from '../src/actions/privacy-applicability-business-fact-authority-service.ts';
import { DsrIntakeReceiptAuthorityUnavailableLive } from '../src/actions/create-dsr-case.action.ts';
import { DsrOwnerTaskAuthorityUnavailableLive } from '../src/actions/privacy-dsr-owner-task-authority.ts';
import { DsrOwnerInventoryAuthorityUnavailableLive } from '../src/actions/privacy-dsr-owner-inventory-authority.ts';
import { DsrSubstantiveDecisionAuthorityUnavailableLive } from '../src/actions/privacy-dsr-substantive-decision-authority.ts';
import { ProcessingActivityCoverageAuthorityUnavailableLive } from '../src/actions/processing-activity-coverage-authority.ts';
import { RetentionRuleGovernanceAuthorityFromApprovalsLive } from '../src/actions/retention-rule-approvals.ts';
import { CommunicationsOwnerExecutionAuthorityLive } from '../src/integrations/communications-owner-execution-authority.ts';
import { SymmyOwnerExecutionAuthorityLive } from '../src/integrations/symmy-owner-execution-authority.ts';
import { AntiResurrectionEnforcementAuthorityUnavailableLive } from '../src/actions/privacy-anti-resurrection-enforcement-authority.ts';
import { RetentionDispositionAuthorityUnavailableLive } from '../src/actions/privacy-retention-disposition-authority.ts';
import { DsrDeadlineAuthorityUnavailableLive } from '../src/actions/record-dsr-deadline.action.ts';
import { DsrDeliveryAuthorityUnavailableLive } from '../src/actions/record-dsr-delivery-evidence.action.ts';
import { DsrVerificationAuthorityUnavailableLive } from '../src/actions/record-dsr-verification.action.ts';
import { NoticeChannelDeliveryAuthorityUnavailableLive } from '../src/actions/record-notice-provision.action.ts';
import { PrivacyNoticePresentationUnavailableLive } from '../src/services/privacy-notice-presentation.service.ts';
import { CommerceCustomerContextNoticeSubjectAuthorityUnavailableLive } from '../src/integrations/commerce-customer-context/commerce-customer-context-notice-subject-authority.service.ts';
import { DsrDeliveryAccessAuthorityUnavailableLive } from '../src/actions/dsr-delivery-access-authority.ts';
import { ProcessingInterventionAuthorityUnavailableLive } from '../src/actions/processing-intervention-authority.ts';
import { privacyNoticeInformationStepLive } from '../src/services/privacy-notice-acknowledgement-authority.service.ts';
import { privacyConsentAwareActionRuntimeLive } from './consent-aware-action-runtime.ts';

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const operationAttributes = (operationContext: OperationContext) => {
  const attributes = {
    'modernjs.operation.id': operationContext.operationId,
    'modernjs.operation.method': operationContext.method,
    'modernjs.operation.route': operationContext.routePath,
    'modernjs.operation.source': operationContext.source,
  };
  if (operationContext.traceId !== undefined) {
    Object.assign(attributes, { 'modernjs.trace.id': operationContext.traceId });
  }
  return attributes;
};

// fallow-ignore-next-line code-duplication -- Generated MicroVertical readiness and runtime-layer assembly follows the shared deployable-owner contract.
const privacyReadinessLayer = HttpApiBuilder.group(privacyApi, 'foundation', (handlers) =>
  handlers.handle('readiness', () =>
    Schema.decodeEffect(privacyMarkerSchema)(ultramodernApiMarker).pipe(
      Effect.orDie,
      Effect.map((marker) => ({
        checks: {
          api: 'ready' as const,
          moduleFederation: 'ready' as const,
          ssr: 'ready' as const,
          translations: 'ready' as const,
        },
        marker,
        status: 'ready' as const,
        versionSkew: 'none' as const,
      })),
      Effect.withSpan('ultramodern.api.privacy.readiness', {
        attributes: operationAttributes(privacyOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

const localObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);
const tenantModuleStateServiceLive = TenantModuleStateServiceLive.pipe(Layer.provide(corePersistenceLive));
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(
  Layer.provide(
    FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
    ),
  ),
);
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(compositionSourceLive),
);

const moduleStateGateLive = ModuleStateGateLive.pipe(Layer.provide(tenantModuleStateServiceLive));
const accessEnforcementLive = AccessDecisionLive.pipe(
  Layer.provideMerge(AccessEnforcementPortsLive),
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(corePersistenceLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(nodeCryptoLayer),
);
const operationalScopeResolverLive = Layer.provide(
  OperationalScopeResolverLive,
  Layer.mergeAll(corePersistenceLive, ContextAccessLive, accessEnforcementLive),
);
const moduleEntrypointGatewayLive = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive));

const noticeInformationStepLive = privacyNoticeInformationStepLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      nodeCryptoLayer,
      PrivacyNoticePresentationUnavailableLive,
      CommerceCustomerContextNoticeSubjectAuthorityUnavailableLive,
    ),
  ),
);

const privacySubjectPartyOwnerLive = PrivacySubjectPartyOwnerLive.pipe(
  Layer.provide(PrivacySubjectPartyCredentialsLive.pipe(Layer.provide(nodeCryptoLayer))),
);

/** The module route's fetch client: no cache, no redirect, so the delegated credential reaches only the named provider. */
const moduleCallHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
/** The customer's own binding, asked of Customer Context as the customer (#332, ADR-0035 pair privacy → commerce-customer-context). */
const ownConsentAuthorityLive = OwnConsentAuthorityLive.pipe(Layer.provide(nodeCryptoLayer));
const productionReadRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, privacyRegistration).pipe(
  Layer.provide(
    Layer.mergeAll(
      corePersistenceLive,
      ContextAccessLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, nodeCryptoLayer)),
  Layer.provide(databaseIdentitiesLive),
  Layer.provideMerge(
    Layer.mergeAll(
      noticeInformationStepLive,
      PrivacyApplicabilityBusinessFactAuthorityLive.pipe(Layer.provide(nodeCryptoLayer)),
      privacySubjectPartyOwnerLive,
      ownConsentAuthorityLive,
      PrivacyNoticePresentationUnavailableLive,
      CommerceCustomerContextNoticeSubjectAuthorityUnavailableLive,
    ),
  ),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, moduleCallHttpClientLive)))),
);

const privacyActionAuthorityUnavailableLive = Layer.mergeAll(
  ConsentSelfServiceAuthorityUnavailableLive,
  ownConsentAuthorityLive,
  PrivacyApplicabilityBusinessFactAuthorityLive.pipe(Layer.provide(nodeCryptoLayer)),
  DsrDeadlineAuthorityUnavailableLive,
  DsrDeliveryAuthorityUnavailableLive,
  DsrDeliveryAccessAuthorityUnavailableLive,
  DsrIntakeReceiptAuthorityUnavailableLive,
  DsrOwnerInventoryAuthorityUnavailableLive,
  DsrOwnerTaskAuthorityUnavailableLive,
  DsrSubstantiveDecisionAuthorityUnavailableLive,
  CommunicationsOwnerExecutionAuthorityLive.pipe(
    Layer.provide(SymmyOwnerExecutionAuthorityLive),
    Layer.provide(nodeCryptoLayer),
  ),
  AntiResurrectionEnforcementAuthorityUnavailableLive,
  RetentionDispositionAuthorityUnavailableLive,
  ProcessingActivityCoverageAuthorityUnavailableLive,
  RetentionRuleGovernanceAuthorityFromApprovalsLive,
  DsrVerificationAuthorityUnavailableLive,
  NoticeChannelDeliveryAuthorityUnavailableLive,
  PrivacyNoticePresentationUnavailableLive,
  CommerceCustomerContextNoticeSubjectAuthorityUnavailableLive,
  ProcessingInterventionAuthorityUnavailableLive,
  privacySubjectPartyOwnerLive,
);

/**
 * Privacy's OntOS Search staff writers: its Actions write the Case, Purpose and Notice Version entries in their own
 * transactions, and the first build fills the units Core provisioned, each as Privacy's own writer only.
 */
const privacyStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: privacyStaffSearchDeployment,
  writerModuleKey: dsrCaseStaffIndexUnit.writerModuleKey,
});
const privacyStaffFirstBuildLive = PrivacyStaffFirstBuildLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, privacyStaffWritersLive, databaseIdentitiesLive)),
  Layer.provide(DatabaseConfigLive),
);
// The demo consent seam: each invocation prepares fresh Commerce consent authority and notice
// information before the owner transaction opens, then runs the Action with that authority provided.
const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(ultramodernDeliveryUnit, privacyRegistration).pipe(
  Layer.provideMerge(noticeInformationStepLive),
  Layer.provide(
    Layer.mergeAll(
      corePersistenceLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      ContextAccessLive,
      moduleStateGateLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      ActionAuthorizationPreflightDatabaseLive.pipe(Layer.provideMerge(corePersistenceLive)),
      activeApplicationCompositionLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, nodeCryptoLayer)),
  Layer.provide(databaseIdentitiesLive),
  Layer.provideMerge(privacyActionAuthorityUnavailableLive),
);

const productionActionRuntimeLive = privacyConsentAwareActionRuntimeLive.pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
  Layer.provideMerge(noticeInformationStepLive),
  Layer.provide(
    Layer.mergeAll(
      corePersistenceLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      ContextAccessLive,
      moduleStateGateLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      ActionAuthorizationPreflightDatabaseLive.pipe(Layer.provideMerge(corePersistenceLive)),
      activeApplicationCompositionLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, nodeCryptoLayer)),
  Layer.provide(databaseIdentitiesLive),
  Layer.provideMerge(privacyActionAuthorityUnavailableLive),
  // The Actions write their OntOS Search staff entries in their own transactions with Core's staff writers, and the
  // first build of the staff units runs for the lifetime of the runtime.
  Layer.provideMerge(privacyStaffWritersLive),
  Layer.merge(privacyStaffFirstBuildLive),
);

const redemptionDatabaseLive = GatewayAssertionRedemptionDatabaseLive.pipe(
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Reactivity.layer),
  Layer.provide(DatabaseConfigLive),
);
const configuredGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(redemptionDatabaseLive),
);
type PrivacyApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  actionRuntime: Layer.Layer<ActionRuntime | OwnerActionApprovals, Layer.Error<typeof productionActionRuntimeLive>>,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof configuredGatewayAssertionRedemptionLive>
  >,
];

export const makePrivacyApiRuntime = (
  ...args: PrivacyApiRuntimeArguments
): EffectBffDefinition<typeof privacyApi> & EffectBffRuntime<typeof privacyApi> => {
  const [readRuntimeLive, actionRuntimeLive, gatewayAssertionRedemption] = args;
  const governedReadRuntimeLive = Layer.merge(nodeCryptoLayer, readRuntimeLive);
  const governedActionRuntimeLive = Layer.merge(nodeCryptoLayer, actionRuntimeLive);
  const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(
    Layer.provide(governedActionRuntimeLive),
  );
  const apiHandlersLive = Layer.mergeAll(
    privacyReadinessLayer,
    HttpApiBuilder.group(privacyApi, 'ownerActionApprovals', (handlers) =>
      handlers
        .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
        .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
    ).pipe(
      GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
      GovernedReadLayer.provide(governedActionRuntimeLive),
    ),
    // <generated-governed-http-handler-layers>
    acknowledgePrivacyNoticeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    addProcessingPurposeVersionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    admitSourceProcessingSubjectsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    applicabilityDecisionsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    assignDsrResolverActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assignLegalBasisActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assignPrivacyResponsibilityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    bindPreVerificationSubjectActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    consentSelfServiceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createDsrCaseActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createNoticeVersionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createPrivacySubjectActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createProcessingActivityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createProcessingPurposeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createSourceProcessingAuthorizationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    currentConsentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    dispatchPrivacyMeasureActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    dsrCasesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    endSourceProcessingAuthorizationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    enqueueRetentionEvaluationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    evaluateProcessingEligibilityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    issueDsrDeliveryAccessActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    legalBasisAssignmentsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    measureExecutionEligibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    noticePresentationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    noticeVersionsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    organizationBusinessApplicabilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    organizationIcoApplicabilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    organizationProfileIcoApplicabilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    ownConsentsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    ownerInventoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    preVerificationBindingsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    preVerificationEligibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    privacySubjectsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    processingActivitiesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    processingEligibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    processingPurposesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    recordAntiResurrectionProtectionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordApplicabilityPolicyActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordConsentDecisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordDispositionDecisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordDsrDeadlineActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordDsrDeliveryEvidenceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordDsrResponseActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordDsrSubstantiveDecisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordDsrVerificationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordExternalObligationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordLegalHoldActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordNoticeProvisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordOwnerContributionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordOwnerExecutionOutcomeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordPrivacyApplicabilityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordPrivacyRepresentationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordProcessingInterventionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordRetentionExceptionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    responsibilityAssignmentsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    retentionClassificationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    retentionRulesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sourceProcessingEligibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sourceProcessingEligibilitySetReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    transitionProcessingActivityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    updateDsrCaseActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    upsertDsrOwnerTaskActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    upsertRetentionRuleActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    upsertTemporaryDsrExportActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    withdrawPreVerificationBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(
    Layer.provide(Layer.mergeAll(actionPrincipalVerifierLive, gatewayAssertionRedemption)),
    Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, compositionSourceLive)),
    Layer.provide(runtimeObservabilityLive),
    Layer.orDie,
  );
  return assembleEffectBffRuntime({
    api: privacyApi,
    handlers: apiHandlersLive,
    transport: requestTelemetryMiddleware.pipe(Layer.provideMerge(runtimeObservabilityLive)),
  });
};

const apiRuntime = makePrivacyApiRuntime(
  productionReadRuntimeLive,
  productionActionRuntimeLive,
  configuredGatewayAssertionRedemptionLive,
);

export default apiRuntime;
