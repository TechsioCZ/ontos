import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import type { OwnerActionApprovals } from '@app/core-runtime/access/approvals/owner-runtime';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import {
  ActionMandateDispatcher,
  makeOwnerActionApprovalsLive,
} from '@app/core-runtime/access/approvals/owner-runtime';
import { customerOwnConsentReadApiLive, customerOwnConsentUpdateApiLive } from './portal-auth/consent/http.ts';
import { customerOwnPasswordChangeApiLive } from './portal-auth/password-change/http.ts';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { savedAddressStaffIndexUnit } from '../src/search/saved-address.staff-index.ts';
import { SavedAddressStaffFirstBuildLive } from '../src/services/saved-address-staff-search.service.ts';
import { CustomerGroupStaffFirstBuildLive } from '../src/services/customer-group-staff-index.service.ts';
import { commerceCustomerContextStaffSearchDeployment } from '../src/staff-search.registrations.ts';
import { commerceCustomerContextRegistration } from '../vertical.registration.ts';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import type { HttpServerRequest } from 'effect/http';
import {
  CommercePortalAuthVerificationLive,
  CommercePortalAuthVerificationService,
} from './portal-auth/provider/verification.ts';
import type { CommercePortalAuthVerificationAuthorization } from './portal-auth/provider/verification.ts';
import { CommercePortalAuthVerificationCaller } from './portal-auth/provider/verification-caller-service.ts';
import { CommercePortalAuthVerificationCallerRejected } from './portal-auth/provider/verification-caller-rejected.ts';
import { CommercePortalAuthVerificationCallerUnavailable } from './portal-auth/provider/verification-caller-unavailable.ts';
import { VerifyExternalAuthenticationRequestSchema } from '../shared/portal-auth-contracts.ts';
import type { CommercePortalAuthVerificationRequest } from '../shared/portal-auth-verification.ts';
import {
  CommercePortalAuthVerificationHttpExecutor,
  portalAuthVerificationApiLive,
} from './portal-auth/verification-http/server.ts';
import { commercePortalAuthVerificationWorkloadGrantsLive } from './portal-auth/verification-http/workload-grants-configuration.ts';
import { CommercePortalAuthSessionPossessionLive } from './portal-auth/provider/session-possession.ts';
import {
  CommercePortalAuthVerificationWorkloadAuthorization,
  commercePortalAuthVerificationWorkloadAuthorizationLive,
} from './portal-auth/verification-http/workload-authorization.ts';
import {
  commercePortalAuthVerificationForbiddenProblem,
  commercePortalAuthVerificationInvalidProblem,
  commercePortalAuthVerificationUnauthorizedProblem,
  commercePortalAuthVerificationUnavailableProblem,
} from './portal-auth/verification-http/problems.ts';
import { PgClient } from '@effect/sql-pg';
import { Digest } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import {
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { EmailDeliveryService } from '@app/email-delivery/server';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  ActionRuntime,
  ActionAuthorizationPreflight,
  makeActionRuntimeLive,
  ActionAuthorizationPreflightDatabaseLive,
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  DatabaseConfigLive,
  ActionCommitLookupLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import type {
  ActionRuntimeService,
  ContextAccess,
  DatabaseConfig,
  GatewayAssertionRedemptionService,
  ReadRuntime,
} from '@app/core-runtime';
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
import {
  makeAccessProjectionCompiler,
  makeDeferredAccessProjectionTransport,
} from '@app/core-runtime/access/compiler/spice-db-compiler';
import { AccessProjectionCompiler } from '@app/core-runtime/access/intent/projection-compiler';
import { AccessProjectionWriterLive } from '@app/core-runtime/access/intent/projection-writer';
import { AccessWriteJournalStoreLive } from '@app/core-runtime/access/lifecycle/persistence/journal-store';
import { AccessPortalAdmissionsLive, AccessPortalProjectionLive } from '@app/core-runtime/access/portal/runtime';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, HttpRouter, Layer } from '@modern-js/bff-effect/effect-edge';
import { CommerceCustomerContextApiRuntime } from './commerce-customer-context-api-runtime.ts';
import type { CommerceCustomerContextApiRuntimeDefinition } from './commerce-customer-context-api-runtime.ts';
import {
  Context,
  Function as Fn,
  Layer as GovernedReadLayer,
  Logger,
  Option,
  Redacted,
  References,
  Schema,
  Tracer,
} from 'effect';
import { PartyRegistryRetailPartyResolverFactory } from '../src/integrations/party-registry-retail-party-resolver.ts';
import { preparedRetailPartyResolution } from '../src/integrations/prepared-retail-party-resolution.ts';
import { retailEnrollmentTargetIdentityLive } from '../src/integrations/retail-enrollment-binding-live.ts';
import { CommercePortalAuthDatabaseLive } from '../src/portal-auth/persistence/portal-auth-database.ts';
import { CommercePortalAuthAuditLive } from '../src/portal-auth/audit/audit.ts';
import { CommercePortalAuthAccountLookupLive } from '../src/portal-auth/persistence/portal-auth-account-lookup.ts';
import { CommercePortalAuthAccountCreationReconciliationLive } from '../src/portal-auth/persistence/portal-auth-account-creation-reconciliation.ts';
import { CommercePortalAuthVerificationSendStoreLive } from '../src/portal-auth/persistence/portal-auth-verification-send-store.ts';
import {
  CommerceEnrollmentContinuationLive,
  commerceEnrollmentContinuationUnavailableLive,
} from '../src/enrollment/continuation/enrollment-continuation.ts';
import { CommerceEnrollmentSweptContinuationLive } from '../src/workers/enrollment-continuation-sweeper.ts';
import { CommerceEnrollmentOwnerTransactionRunnerLive } from '../src/enrollment/orchestration/owner-transaction-runner.ts';
import { CommerceEnrollmentOwnerEffectRegistryLive } from '../src/enrollment/orchestration/owner-effect-registry.ts';
import { commerceEnrollmentOwnerTransitionPreparationLive } from '../src/enrollment/orchestration/owner-transition-composition.ts';
import { CommerceEnrollmentPreparationSubjectResolverLive } from '../src/enrollment/orchestration/preparation-subject.ts';
import { CommercePortalAuthAccountCreationUnavailable } from './portal-auth/provider/account-creation-unavailable.ts';
import { CommercePortalAuthAccountLookupService } from './portal-auth/provider/account-lookup-service.ts';
import { CommercePortalAuthLive } from './portal-auth/provider/auth.ts';
import {
  CommercePortalAuthConfigLive,
  optionalCommercePortalAuthConfig,
  portalAuthRealmConfigured,
} from './portal-auth/provider/config.ts';
import { StaffImpersonationsLive } from '../src/portal-auth/impersonation/staff-impersonation-store.ts';
import { StaffImpersonationOffLive } from '../src/portal-auth/impersonation/staff-impersonation-off.ts';
import { StaffStandingLive } from '../src/portal-auth/impersonation/staff-impersonation-standing.ts';
import { StaffSessionReaderLive } from '../src/portal-auth/impersonation/staff-session-reader.ts';
import { StaffServingShopLive } from './portal-auth/session/staff-serving-shop.ts';
import { commercePortalAuthRealmUnavailableLive } from './portal-auth/realm-unavailable.ts';
import type { CommercePortalAuthHandlerServices } from './portal-auth/realm-unavailable.ts';
import { CommercePortalAuthEmailDeliveryLive } from './portal-auth/provider/recovery/email-delivery.ts';
import { CommercePortalAuthPlatformEmailDeliveryLive } from './portal-auth/provider/platform-email-delivery.ts';
import type { CommercePortalAuthPlatformEmailSubmit } from './portal-auth/provider/platform-email-delivery.ts';
import { CommercePortalAuthRecoveryStoreLive } from '../src/portal-auth/persistence/portal-auth-recovery-store.ts';
import {
  commercePortalAuthCommunicationsEmailRouteLive,
  commercePortalAuthCommunicationsIssuanceStateLive,
  commercePortalAuthDirectEmailRouteLive,
  commercePortalAuthIssuedFactsLive,
  commercePortalAuthNoRealmIssuanceStateLive,
  routeGuardedEmailDeliveryLive,
} from './portal-auth/provider/email-routes.ts';
import { CommercePortalAuthOtpChallengeKeyReaderLive } from './portal-auth/provider/otp-challenge-key.ts';
import { communicationOutcomeReaderLayer } from '../src/portal-auth/communications/communication-outcome-feed-reader.ts';
import { communicationOutcomeTransportUnavailableLayer } from '../src/portal-auth/communications/communication-outcome-transport-unavailable.ts';
import {
  declaredEmailRouteLayer,
  directUnlessRequestedEmailRouteLayer,
  PORTAL_AUTH_EMAIL_ROUTE_VARIABLE,
  portalAuthEmailRouteDeclaration,
  undeterminedEmailRouteLayer,
} from '../src/portal-auth/communications/email-route.ts';
import { CommercePortalAuthProtectedValueSealerLive } from '../src/portal-auth/communications/protected-value.ts';
import { configuredTrustedScopeLayer } from '../src/portal-auth/communications/trusted-scope.ts';
import { CommercePortalAuthCommunicationStoreLive } from '../src/portal-auth/persistence/portal-auth-communication-store.ts';
import type { CommercePortalAuthRawEmailDeliveryService } from './portal-auth/provider/raw-email-delivery-service.ts';
import type { CommercePortalAuthProtectedHandoff } from '../src/portal-auth/communications/protected-handoff.ts';
import type { CommercePortalAuthVerificationReplay } from '../src/portal-auth/communications/verification-replay.ts';
import type {
  CommercePortalAuthEmailRoute,
  PortalAuthEmailRouteDeclaration,
} from '../src/portal-auth/communications/email-route.ts';
import { portalAuthMfaApiLive } from './portal-auth/provider/mfa/http.ts';
import { CommercePortalAuthMfaProviderLive } from './portal-auth/provider/mfa/better-auth-provider.ts';
import { CommercePortalAuthMfaServiceLive } from './portal-auth/provider/mfa/service.ts';
import { CommercePortalAuthMfaStepUpCodeVerifierLive } from './portal-auth/provider/mfa/step-up-verifier.ts';
import { enrollmentCommandRecoveryLive } from './enrollment-command-recovery.ts';
import { portalAuthEnrollmentApiLive } from './portal-auth/enrollment/http.ts';
import { customerOwnProfileReadApiLive, customerOwnProfileUpdateApiLive } from './portal-auth/profile/http.ts';
import {
  CommercePortalAuthAccountCreationGatewayLive,
  CommercePortalAuthAccountCreationProviderLive,
  CommercePortalAuthAccountCreationServiceLive,
} from './portal-auth/provider/account-create.ts';
import { CommerceEnrollmentProofServiceLive } from '../src/enrollment/attempts/enrollment-proof-service.ts';
import {
  CommerceEnrollmentCommitResolutionServiceLive,
  commerceEnrollmentCommitResolutionUnavailableLive,
} from '../src/enrollment/commit-resolution/commit-resolution-service.ts';
import { CommerceAuthenticationNamespaceRegistryLive } from './portal-auth/authentication-namespace-registry.ts';
import { CommerceCoreIdentityClientLive } from './portal-auth/provider/core-identity-client.ts';
import {
  CommerceCoreIdentityClientConfigLive,
  coreIdentityTransportConfigured,
  optionalCommerceCoreIdentityClientConfig,
} from './portal-auth/provider/core-identity-client-config.ts';
import { CommercePortalAuthRecoveryReconciliationServiceLive } from './portal-auth/provider/recovery/reconciliation.ts';
import { portalAuthRecoveryApiLive } from './portal-auth/provider/recovery/http.ts';
import {
  CommercePortalAuthRecoveryProviderLive,
  CommercePortalAuthRecoveryRateLimitLive,
} from './portal-auth/provider/recovery/provider-service.ts';
import { CommercePortalAuthRecoveryServiceLive } from './portal-auth/provider/recovery/service.ts';
import { CommercePortalAuthVerificationResendServiceLive } from './portal-auth/provider/recovery/verification-resend.ts';
import { StorefrontDiscoveryAuthLive } from '../src/portal-auth/storefront-discovery-proof.ts';
import { CommercePortalAuthSessionReaderLive } from '../src/portal-auth/persistence/portal-auth-session-reader.ts';
import { CommercePortalSessionLivenessLive } from '../src/portal-auth/persistence/portal-auth-session-liveness.ts';
import {
  CommercePortalAuthVerifiedAddressLive,
  CommercePortalAuthVerifiedAddressUnavailableLive,
} from '../src/portal-auth/persistence/portal-auth-verified-address.ts';
import { portalAuthStepUpApiLive } from './portal-auth/provider/step-up/http.ts';
import { CommercePortalAuthStepUpHttpProviderUnavailableLive } from './portal-auth/provider/step-up/http-provider-unavailable.ts';
import { CommercePortalAuthStepUpLive } from './portal-auth/provider/step-up/step-up.ts';
import { CommercePortalAuthStepUpChallengeStoreLive } from '../src/portal-auth/persistence/portal-auth-step-up-store.ts';
import { CommercePortalAuthSessionLifecycleLive } from './portal-auth/session/lifecycle.ts';
import { CommercePortalAuthSessionProviderLive } from './portal-auth/session/provider.ts';
import { CommercePortalAuthSessionStoreLive } from '../src/portal-auth/persistence/portal-auth-session-store.ts';
import { CommercePortalAuthServiceLive, portalAuthSessionApiLive } from './portal-auth/session/http.ts';
import { commerceSessionCompanyLive } from './portal-auth/session/session-company.ts';
import {
  commerceCustomerAuthorityLive,
  commerceCustomerAuthorityUnavailableLive,
} from './portal-auth/session/customer-authority.ts';
import { commercePortalAuthPlatformCryptoLive } from './portal-auth/deployment.ts';
import { commerceSourceProcessingEligibilityLive } from '../src/integrations/source-processing-eligibility.ts';
import { commerceOrganizationProfileIcoEligibilityLive } from '../src/integrations/organization-profile-ico-eligibility.ts';
import { commerceOrganizationBusinessEligibilityLive } from '../src/integrations/organization-business-eligibility.ts';
import { commerceSourceProfileOwnerProofLive } from '../src/integrations/source-profile-owner-proof.ts';
import { sourceProfileItemSavepointsLive } from '../src/services/source-profile-item-savepoints.service.ts';
import { commerceLegacyIcoInventoryLive } from '../src/integrations/party-legacy-ico-inventory.ts';
import { FetchHttpClient } from 'effect/http';
import {
  CommerceEnrollmentOwnerTransitionPreparation,
  CommerceEnrollmentPreparedOwnerCapability,
  CommerceEnrollmentPreparedOwnerExecutionService,
  commerceEnrollmentPreparedOwnerExecutionLive,
  composeActionAuthorizationPreflights,
} from '../src/enrollment/orchestration/prepared-owner-authority.ts';
import {
  GatewayAssertionRedemptionDatabaseLive as GovernedGatewayAssertionRedemptionDatabaseLive,
  gatewayAssertionRedemptionPgClient,
} from '../src/auth/gateway-assertion-redemption-runtime.ts';
// <generated-governed-http-handler-support-imports>
import {
  ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive,
  authenticateOperationPrincipal as authenticateOwnerApprovalPrincipal,
} from './auth/action-principal.ts';
import { GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive } from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>
import {
  commerceCustomerContextOwnerRuntimeServicesLive,
  commerceCustomerContextProductionExternalPortsLive,
} from './commerce-customer-context-production-layers.ts';
import { commerceCustomerContextOwnerAuthorizationOverlayLive } from '../src/persistence/owner-authorization-overlay.ts';
import { commerceCustomerContextInvitationClaimActionAuthorizationPreflightLive } from '../src/persistence/invitation-claim-action-preflight.ts';
import { profileReconfirmationPolicyUnavailableLive } from '../src/integrations/profile-reactivation-eligibility.ts';
import { profileCounterpartyRoleEligibilityResolverFactoryLive } from '../src/profile-counterparty-role-eligibility.ts';
import { purchaseLimitPersistenceLayer } from '../src/persistence/purchase-limit-persistence.ts';
import { purchaseProposalBasisCurrentnessLive as purchaseLimitEvaluationCurrentnessLive } from '../src/services/purchase-proposal-basis.service.ts';
import { purchaseApprovalCurrentnessFactoryLive } from '../src/persistence/purchase-approval-currentness-persistence.ts';
import { PurchaseApprovalFinalBindingAuthorityLive } from '../src/persistence/purchase-approval-final-binding-authority.ts';
import { ProfileReconciliationOwnerVerifierUnavailableLive } from '../src/actions/resolve-profile-reconciliation.action.ts';
import {
  commerceCustomerContextCorsAllowedHeaders,
  commerceCustomerContextCorsAllowedMethods,
  commerceCustomerContextCorsAllowedOrigins,
  resolveCommerceCustomerContextShellOrigin,
} from './runtime-support.ts';

// <generated-governed-http-handler-imports>
import { acceptCounterpartyAccessInvitationApiLive } from './accept-counterparty-access-invitation-server.ts';
import { addSavedAddressActionApiLive } from './add-saved-address-action-server.ts';
import { administerCommerceQuantityRuleActionApiLive } from './administer-commerce-quantity-rule-action-server.ts';
import { administerPurchaseCurrencyPolicyActionApiLive } from './administer-purchase-currency-policy-action-server.ts';
import { admitCustomerGroupMembershipSnapshotActionApiLive } from './admit-customer-group-membership-snapshot-action-server.ts';
import { applyCustomerGroupMembershipSourceActionApiLive } from './apply-customer-group-membership-source-action-server.ts';
import { archiveCustomerGroupActionApiLive } from './archive-customer-group-action-server.ts';
import { archiveCustomerProfileActionApiLive } from './archive-customer-profile-action-server.ts';
import { assignConsentPortalRolesActionApiLive } from './assign-consent-portal-roles-action-server.ts';
import { assignCounterpartyPriceGroupActionApiLive } from './assign-counterparty-price-group-action-server.ts';
import { assignCustomerGroupActionApiLive } from './assign-customer-group-action-server.ts';
import { assignCustomerPriceGroupActionApiLive } from './assign-customer-price-group-action-server.ts';
import { assortmentRetailProfileCurrentReadApiLive } from './assortment-retail-profile-current-read-server.ts';
import { attributeGuestRetailCustomerActionApiLive } from './attribute-guest-retail-customer-action-server.ts';
import { b2bDiscoveryCounterpartiesReadApiLive } from './b2b-discovery-counterparties-read-server.ts';
import { b2bDiscoverySliceBasisReadApiLive } from './b2b-discovery-slice-basis-read-server.ts';
import { bindRetailPortalProfileActionApiLive } from './bind-retail-portal-profile-action-server.ts';
import { bootstrapCounterpartyAccessAdministratorActionApiLive } from './bootstrap-counterparty-access-administrator-action-server.ts';
import { changeCounterpartyPurchaseLimitActionApiLive } from './change-counterparty-purchase-limit-action-server.ts';
import { changeCustomerPaymentTermsActionApiLive } from './change-customer-payment-terms-action-server.ts';
import { changeCustomerProfileIcoActionApiLive } from './change-customer-profile-ico-action-server.ts';
import { changeOrganizationCustomerProfileIcoActionApiLive } from './change-organization-customer-profile-ico-action-server.ts';
import { changePrincipalPurchaseLimitOverrideActionApiLive } from './change-principal-purchase-limit-override-action-server.ts';
import { changeRetailPaymentTermPreferenceActionApiLive } from './change-retail-payment-term-preference-action-server.ts';
import { claimCounterpartyAccessInvitationActionApiLive } from './claim-counterparty-access-invitation-action-server.ts';
import { claimPortalEnrollmentTransitionActionApiLive } from './claim-portal-enrollment-transition-action-server.ts';
import { clearDefaultBillingAddressActionApiLive } from './clear-default-billing-address-action-server.ts';
import { clearDefaultDeliveryDestinationActionApiLive } from './clear-default-delivery-destination-action-server.ts';
import { commerceQuantityPolicyCurrentReadApiLive } from './commerce-quantity-policy-current-read-server.ts';
import { commerceQuantityResolutionReadApiLive } from './commerce-quantity-resolution-read-server.ts';
import { completePurchaseProposalBasisActionApiLive } from './complete-purchase-proposal-basis-action-server.ts';
import { configureCustomerSourceRouteActionApiLive } from './configure-customer-source-route-action-server.ts';
import { consumeOrderPurchaseApprovalActionApiLive } from './consume-order-purchase-approval-action-server.ts';
import { consumePurchaseApprovalActionApiLive } from './consume-purchase-approval-action-server.ts';
import { counterpartyAccessInvitationReadReadApiLive } from './counterparty-access-invitation-read-read-server.ts';
import { counterpartyAllCustomerArchiveReadApiLive } from './counterparty-all-customer-archive-read-server.ts';
import { counterpartyAllOrderHistoryDetailReadApiLive } from './counterparty-all-order-history-detail-read-server.ts';
import { counterpartyAllOrderHistoryReadApiLive } from './counterparty-all-order-history-read-server.ts';
import { counterpartyCommerceAccessCheckReadApiLive } from './counterparty-commerce-access-check-read-server.ts';
import { counterpartyCommerceAccessDetailReadApiLive } from './counterparty-commerce-access-detail-read-server.ts';
import { counterpartyCommerceAccessListReadApiLive } from './counterparty-commerce-access-list-read-server.ts';
import { counterpartyCustomerGroupMembershipsReadApiLive } from './counterparty-customer-group-memberships-read-server.ts';
import { counterpartyInvitationAssessmentReadApiLive } from './counterparty-invitation-assessment-read-server.ts';
import { counterpartyInvitationHistoryVisibilityReadApiLive } from './counterparty-invitation-history-visibility-read-server.ts';
import { counterpartyInvitationReleaseReadApiLive } from './counterparty-invitation-release-read-server.ts';
import { counterpartyOrderHistoryDetailReadApiLive } from './counterparty-order-history-detail-read-server.ts';
import { counterpartyOrderHistoryReadApiLive } from './counterparty-order-history-read-server.ts';
import { createApprovalHierarchyActionApiLive } from './create-approval-hierarchy-action-server.ts';
import { createCounterpartyAccessInvitationActionApiLive } from './create-counterparty-access-invitation-action-server.ts';
import { createCounterpartyPurchasingProfileActionApiLive } from './create-counterparty-purchasing-profile-action-server.ts';
import { createCounterpartyPurchasingProfilesBulkActionApiLive } from './create-counterparty-purchasing-profiles-bulk-action-server.ts';
import { createCustomerGroupActionApiLive } from './create-customer-group-action-server.ts';
import { createPurchaseProposalRevisionActionApiLive } from './create-purchase-proposal-revision-action-server.ts';
import { customerArchiveReadApiLive } from './customer-archive-read-server.ts';
import { customerChangeCommitReadApiLive } from './customer-change-commit-read-server.ts';
import { customerGroupDefinitionSourceReadApiLive } from './customer-group-definition-source-read-server.ts';
import { customerGroupDetailReadApiLive } from './customer-group-detail-read-server.ts';
import { customerGroupHistoryReadApiLive } from './customer-group-history-read-server.ts';
import { customerGroupMembershipSourceReceiptReadApiLive } from './customer-group-membership-source-receipt-read-server.ts';
import { customerGroupMembersReadApiLive } from './customer-group-members-read-server.ts';
import { customerImpersonationSessionsReadApiLive } from './customer-impersonation-sessions-read-server.ts';
import { customerPaymentTermEntitlementReadReadApiLive } from './customer-payment-term-entitlement-read-read-server.ts';
import { customerPortalAccountsReadApiLive } from './customer-portal-accounts-read-server.ts';
import { customerPriceGroupAssignmentReadReadApiLive } from './customer-price-group-assignment-read-read-server.ts';
import { customerPriceGroupAssignmentReceiptReadApiLive } from './customer-price-group-assignment-receipt-read-server.ts';
import { customerPriceGroupResolutionReadApiLive } from './customer-price-group-resolution-read-server.ts';
import { customerProfileExportPageReadApiLive } from './customer-profile-export-page-read-server.ts';
import { customerProfileIcoMigrationReadApiLive } from './customer-profile-ico-migration-read-server.ts';
import { customerProfileIcoReadApiLive } from './customer-profile-ico-read-server.ts';
import { customerProfileOrganizationIcoFactsReadApiLive } from './customer-profile-organization-ico-facts-read-server.ts';
import { customerProfileReadReadApiLive } from './customer-profile-read-read-server.ts';
import { customerProfileSourceFactsReadApiLive } from './customer-profile-source-facts-read-server.ts';
import { customerProfileSourcePageReadApiLive } from './customer-profile-source-page-read-server.ts';
import { customerProfileSourcePartiesReadApiLive } from './customer-profile-source-parties-read-server.ts';
import { customerProfileSourceReadApiLive } from './customer-profile-source-read-server.ts';
import { customerProfileTradingGateReadApiLive } from './customer-profile-trading-gate-read-server.ts';
import { customerPurchasingContextReadApiLive } from './customer-purchasing-context-read-server.ts';
import { customerRecordVisibilityReadApiLive } from './customer-record-visibility-read-server.ts';
import { customerSourceRouteReadApiLive } from './customer-source-route-read-server.ts';
import { decidePurchaseApprovalRequestActionApiLive } from './decide-purchase-approval-request-action-server.ts';
import { deliveryDestinationResolutionReadApiLive } from './delivery-destination-resolution-read-server.ts';
import { effectiveCustomerGroupMembershipSetV1ReadApiLive } from './effective-customer-group-membership-set-v1-read-server.ts';
import { effectiveCustomerGroupMembershipsReadApiLive } from './effective-customer-group-memberships-read-server.ts';
import { endReconciliationAddressFactsActionApiLive } from './end-reconciliation-address-facts-action-server.ts';
import { endReconciliationPaymentTermActionApiLive } from './end-reconciliation-payment-term-action-server.ts';
import { ensureRetailCustomerProfileActionApiLive } from './ensure-retail-customer-profile-action-server.ts';
import { ensureRetailCustomerProfilesBulkActionApiLive } from './ensure-retail-customer-profiles-bulk-action-server.ts';
import { executePrivacyMeasureActionApiLive } from './execute-privacy-measure-action-server.ts';
import { grantCounterpartyCommerceAccessActionApiLive } from './grant-counterparty-commerce-access-action-server.ts';
import { grantRetailPortalPermissionActionApiLive } from './grant-retail-portal-permission-action-server.ts';
import { guestAttributionStatusReadApiLive } from './guest-attribution-status-read-server.ts';
import { guestDiscoverySliceBasisReadApiLive } from './guest-discovery-slice-basis-read-server.ts';
import { guestPaymentTermsResolutionReadApiLive } from './guest-payment-terms-resolution-read-server.ts';
import { guestStorefrontDiscoveryContextReadApiLive } from './guest-storefront-discovery-context-read-server.ts';
import { inventoryQualifiedContextReadApiLive } from './inventory-qualified-context-read-server.ts';
import { invoiceRecipientResolutionReadApiLive } from './invoice-recipient-resolution-read-server.ts';
import { issueGuestSessionActionApiLive } from './issue-guest-session-action-server.ts';
import { issuePurchasePurposeContextReadApiLive } from './issue-purchase-purpose-context-read-server.ts';
import { issueStorefrontDiscoveryProofReadApiLive } from './issue-storefront-discovery-proof-read-server.ts';
import { marketAffectedUseAssessmentReadApiLive } from './market-affected-use-assessment-read-server.ts';
import { marketBootstrapPolicyCurrentReadApiLive } from './market-bootstrap-policy-current-read-server.ts';
import { marketBootstrapResolutionReadApiLive } from './market-bootstrap-resolution-read-server.ts';
import { marketRetirementReservationRecoveryReadApiLive } from './market-retirement-reservation-recovery-read-server.ts';
import { marketSubjectRestrictionsCurrentReadApiLive } from './market-subject-restrictions-current-read-server.ts';
import { migrateCounterpartyPriceGroupActionApiLive } from './migrate-counterparty-price-group-action-server.ts';
import { migrateCustomerPriceGroupActionApiLive } from './migrate-customer-price-group-action-server.ts';
import { migrateCustomerProfileIcoActionApiLive } from './migrate-customer-profile-ico-action-server.ts';
import { migrateOrganizationCustomerProfileIcoActionApiLive } from './migrate-organization-customer-profile-ico-action-server.ts';
import { openProfileReconciliationActionApiLive } from './open-profile-reconciliation-action-server.ts';
import { orderCommitmentApprovalEvidenceReadApiLive } from './order-commitment-approval-evidence-read-server.ts';
import { orderServiceApprovalEvidenceReadApiLive } from './order-service-approval-evidence-read-server.ts';
import { organizationCustomerProfileIcoMigrationReadApiLive } from './organization-customer-profile-ico-migration-read-server.ts';
import { organizationCustomerProfileIcoReadApiLive } from './organization-customer-profile-ico-read-server.ts';
import { paymentTermAffectedUseAssessmentReadApiLive } from './payment-term-affected-use-assessment-read-server.ts';
import { paymentTermPolicyCurrentReadApiLive } from './payment-term-policy-current-read-server.ts';
import { paymentTermsResolutionReadApiLive } from './payment-terms-resolution-read-server.ts';
import { portalAccessSubjectsReadApiLive } from './portal-access-subjects-read-server.ts';
import { portalAuthIssuanceSourceReadApiLive } from './portal-auth-issuance-source-read-server.ts';
import { portalAuthProtectedReleaseReadApiLive } from './portal-auth-protected-release-read-server.ts';
import { portalCounterpartySubjectsReadApiLive } from './portal-counterparty-subjects-read-server.ts';
import { preparePurchaseProposalBasisActionApiLive } from './prepare-purchase-proposal-basis-action-server.ts';
import { pricingPurchaseContextVerificationReadApiLive } from './pricing-purchase-context-verification-read-server.ts';
import { privacyMeasureExecutionReadApiLive } from './privacy-measure-execution-read-server.ts';
import { privacyRetentionObligationsReadApiLive } from './privacy-retention-obligations-read-server.ts';
import { profileReconciliationReadReadApiLive } from './profile-reconciliation-read-read-server.ts';
import { publicMinimumQuantityReadApiLive } from './public-minimum-quantity-read-server.ts';
import { purchaseCurrencyPolicyCurrentReadApiLive } from './purchase-currency-policy-current-read-server.ts';
import { purchaseCurrencyResolutionReadApiLive } from './purchase-currency-resolution-read-server.ts';
import { purchaseCustomerGroupMembershipSetReadApiLive } from './purchase-customer-group-membership-set-read-server.ts';
import { purchaseLimitEvaluationReadApiLive } from './purchase-limit-evaluation-read-server.ts';
import { purchaseLimitPolicyReadReadApiLive } from './purchase-limit-policy-read-read-server.ts';
import { purchasePriceGroupResolutionReadApiLive } from './purchase-price-group-resolution-read-server.ts';
import { purchaseProposalBasisReadApiLive } from './purchase-proposal-basis-read-server.ts';
import { purchasePurposePurchasingContextReadApiLive } from './purchase-purpose-purchasing-context-read-server.ts';
import { purchasingContextResolutionReadApiLive } from './purchasing-context-resolution-read-server.ts';
import { reactivateCustomerGroupActionApiLive } from './reactivate-customer-group-action-server.ts';
import { reactivateCustomerProfileActionApiLive } from './reactivate-customer-profile-action-server.ts';
import { recordAddressBookReconciliationDecisionActionApiLive } from './record-address-book-reconciliation-decision-action-server.ts';
import { recordPortalEnrollmentOutcomeActionApiLive } from './record-portal-enrollment-outcome-action-server.ts';
import { recoverRetailPortalProfileBindingActionApiLive } from './recover-retail-portal-profile-binding-action-server.ts';
import { relayCounterpartyInvitationCommunicationActionApiLive } from './relay-counterparty-invitation-communication-action-server.ts';
import { relayPortalAuthCommunicationRequestActionApiLive } from './relay-portal-auth-communication-request-action-server.ts';
import { removeCounterpartyPriceGroupActionApiLive } from './remove-counterparty-price-group-action-server.ts';
import { removeCustomerGroupActionApiLive } from './remove-customer-group-action-server.ts';
import { removeCustomerPaymentTermActionApiLive } from './remove-customer-payment-term-action-server.ts';
import { removeCustomerPriceGroupActionApiLive } from './remove-customer-price-group-action-server.ts';
import { removeSavedAddressActionApiLive } from './remove-saved-address-action-server.ts';
import { repeatCounterpartyOrderActionApiLive } from './repeat-counterparty-order-action-server.ts';
import { repeatOrderPreparationReadApiLive } from './repeat-order-preparation-read-server.ts';
import { repeatRetailOrderActionApiLive } from './repeat-retail-order-action-server.ts';
import { reroutePurchaseApprovalRequestActionApiLive } from './reroute-purchase-approval-request-action-server.ts';
import { resendCounterpartyAccessInvitationActionApiLive } from './resend-counterparty-access-invitation-action-server.ts';
import { reserveMarketRetirementActionApiLive } from './reserve-market-retirement-action-server.ts';
import { reservePaymentTermRetirementActionApiLive } from './reserve-payment-term-retirement-action-server.ts';
import { resolveProfileReconciliationActionApiLive } from './resolve-profile-reconciliation-action-server.ts';
import { retailAccessDecisionReadApiLive } from './retail-access-decision-read-server.ts';
import { retailConsentBindingReadApiLive } from './retail-consent-binding-read-server.ts';
import { retailOrderHistoryDetailReadApiLive } from './retail-order-history-detail-read-server.ts';
import { retailOrderHistoryReadApiLive } from './retail-order-history-read-server.ts';
import { retailPortalPermissionStatesReadApiLive } from './retail-portal-permission-states-read-server.ts';
import { retailPortalProfileBindingReadReadApiLive } from './retail-portal-profile-binding-read-read-server.ts';
import { retailPrincipalResolutionReadApiLive } from './retail-principal-resolution-read-server.ts';
import { retailPurchasingSubjectCurrentV1ReadApiLive } from './retail-purchasing-subject-current-v1-read-server.ts';
import { retireReconciliationRetailBindingsActionApiLive } from './retire-reconciliation-retail-bindings-action-server.ts';
import { revalidateOrderPurchaseApprovalActionApiLive } from './revalidate-order-purchase-approval-action-server.ts';
import { revalidatePurchaseApprovalActionApiLive } from './revalidate-purchase-approval-action-server.ts';
import { revokeCounterpartyAccessInvitationActionApiLive } from './revoke-counterparty-access-invitation-action-server.ts';
import { revokeCounterpartyCommerceAccessActionApiLive } from './revoke-counterparty-commerce-access-action-server.ts';
import { revokeGuestSessionActionApiLive } from './revoke-guest-session-action-server.ts';
import { revokeRetailPortalPermissionActionApiLive } from './revoke-retail-portal-permission-action-server.ts';
import { revokeRetailPortalProfileBindingActionApiLive } from './revoke-retail-portal-profile-binding-action-server.ts';
import { savedAddressDefaultsReadApiLive } from './saved-address-defaults-read-server.ts';
import { savedAddressDetailReadApiLive } from './saved-address-detail-read-server.ts';
import { savedAddressListReadApiLive } from './saved-address-list-read-server.ts';
import { savedAddressSourceBindingsReadApiLive } from './saved-address-source-bindings-read-server.ts';
import { savedAddressSourceReceiptReadApiLive } from './saved-address-source-receipt-read-server.ts';
import { setCustomerProfileNoteActionApiLive } from './set-customer-profile-note-action-server.ts';
import { setDefaultBillingAddressActionApiLive } from './set-default-billing-address-action-server.ts';
import { setDefaultDeliveryDestinationActionApiLive } from './set-default-delivery-destination-action-server.ts';
import { signedInStorefrontDiscoveryContextReadApiLive } from './signed-in-storefront-discovery-context-read-server.ts';
import { sourceProfileSubjectReadApiLive } from './source-profile-subject-read-server.ts';
import { startCustomerImpersonationActionApiLive } from './start-customer-impersonation-action-server.ts';
import { startPortalEnrollmentActionApiLive } from './start-portal-enrollment-action-server.ts';
import { storefrontPurchasingContextReadApiLive } from './storefront-purchasing-context-read-server.ts';
import { submitPurchaseApprovalRequestActionApiLive } from './submit-purchase-approval-request-action-server.ts';
import { suspendCustomerProfileActionApiLive } from './suspend-customer-profile-action-server.ts';
import { terminatePortalEnrollmentActionApiLive } from './terminate-portal-enrollment-action-server.ts';
import { triggerPurchaseApprovalActionApiLive } from './trigger-purchase-approval-action-server.ts';
import { updateCustomerGroupActionApiLive } from './update-customer-group-action-server.ts';
import { updateSavedAddressActionApiLive } from './update-saved-address-action-server.ts';
import { verifyCurrencyEvidenceReadApiLive } from './verify-currency-evidence-read-server.ts';
import { verifyEffectiveCustomerGroupMembershipSetV1ReadApiLive } from './verify-effective-customer-group-membership-set-v1-read-server.ts';
import { verifyPaymentTermsEvidenceReadApiLive } from './verify-payment-terms-evidence-read-server.ts';
import { verifyPurchasePurposeContextReadApiLive } from './verify-purchase-purpose-context-read-server.ts';
import { verifyQuantityEvidenceReadApiLive } from './verify-quantity-evidence-read-server.ts';
import { verifyRetailPurchasingSubjectCurrentV1ReadApiLive } from './verify-retail-purchasing-subject-current-v1-read-server.ts';
// </generated-governed-http-handler-imports>

import { microVerticalOperationAttributes } from '@app/shared-contracts';
import { commerceCustomerContextApi, commerceCustomerContextOperationContexts } from '../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

/** What the installed platform mail transport needs to build one delivery; the root supplies it once. */
type CommercePortalAuthPlatformEmailTransportServices = Layer.Services<
  Parameters<CommercePortalAuthPlatformEmailSubmit>[0]
>;

/** The root closes each platform email submission over the host's WebCrypto digest. */
const commercePortalAuthPlatformEmailDeliveryLive = Layer.unwrap(
  Effect.gen(function* platformEmailSubmission() {
    const transportServices = yield* Effect.context<CommercePortalAuthPlatformEmailTransportServices>();
    return CommercePortalAuthPlatformEmailDeliveryLive(
      Effect.fn('CommercePortalAuth.submitPlatformEmail')(
        function* submitPortalEmail(
          delivery: Parameters<CommercePortalAuthPlatformEmailSubmit>[0],
          message: Parameters<CommercePortalAuthPlatformEmailSubmit>[1],
        ) {
          const service = Context.get(yield* Layer.build(delivery), EmailDeliveryService);
          return yield* service.send(message);
        },
        Effect.scoped,
        Effect.provideContext(transportServices),
      ),
    );
  }),
).pipe(Layer.provide(Digest.layerWebCrypto));
/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const workloadRejectedProblem = () => Effect.fail(commercePortalAuthVerificationForbiddenProblem);
const workloadUnavailableProblem = () => Effect.fail(commercePortalAuthVerificationUnavailableProblem);
const providerInvalidProblem = () => Effect.fail(commercePortalAuthVerificationInvalidProblem);
const providerRejectedProblem = () => Effect.fail(commercePortalAuthVerificationForbiddenProblem);
const providerUnavailableProblem = () => Effect.fail(commercePortalAuthVerificationUnavailableProblem);

const providerRequest = (request: CommercePortalAuthVerificationRequest) => {
  const base = {
    authenticationNamespaceId: request.authenticationNamespaceId,
    authenticationOperation: request.authenticationOperation,
    nonce: request.nonce,
    providerSubjectId: request.providerSubjectId,
    sessionRef: request.sessionRef,
    subjectType: request.subjectType,
    tenantId: request.tenantId,
  };
  return request.enrollmentAttemptId === undefined
    ? base
    : { ...base, enrollmentAttemptId: request.enrollmentAttemptId };
};

class AuthorizedVerificationRequest extends Context.Service<
  AuthorizedVerificationRequest,
  { readonly principal: TrustedPrincipalContext; readonly request: CommercePortalAuthVerificationRequest }
>()('@app/commerce-customer-context/api/AuthorizedVerificationRequest') {}

const sameProviderRequest = Schema.toEquivalence(VerifyExternalAuthenticationRequestSchema);
const verificationCallerLive = Layer.succeed(CommercePortalAuthVerificationCaller, {
  authorize: Effect.fn('CommercePortalAuthVerificationCaller.authorize')(function* authorize(
    input: CommercePortalAuthVerificationAuthorization,
  ) {
    const authorized = yield* Effect.serviceOption(AuthorizedVerificationRequest);
    if (Option.isNone(authorized)) {
      return yield* new CommercePortalAuthVerificationCallerUnavailable({
        reason: 'No authorized verification request is active',
      });
    }
    if (
      input.operation !== authorized.value.request.operation ||
      !sameProviderRequest(input, providerRequest(authorized.value.request))
    ) {
      return yield* new CommercePortalAuthVerificationCallerRejected({
        reason: 'The provider request differs from the authorized workload request',
      });
    }
    return yield* Effect.void;
  }),
});

/** The provider verification graph; the configured realm installs it over its own session store. */
export const commercePortalAuthVerificationProviderLive = CommercePortalAuthVerificationLive.pipe(
  Layer.provide(verificationCallerLive),
);

const executeCommerceVerification = Effect.fn('CommercePortalAuthVerificationHttp.execute')(
  function* executeCommerceVerification(
    payload: CommercePortalAuthVerificationRequest,
    request: HttpServerRequest.HttpServerRequest,
  ) {
    if (request.headers['authorization'] === undefined) {
      return yield* Effect.fail(commercePortalAuthVerificationUnauthorizedProblem);
    }
    const authority = yield* CommercePortalAuthVerificationWorkloadAuthorization;
    const principal = yield* authority
      .authorize({
        authorization: Redacted.make(request.headers['authorization']),
        request: payload,
        requestCorrelation: request.headers['x-correlation-id'],
      })
      .pipe(
        Effect.catchTags({
          CommercePortalAuthVerificationWorkloadRejected: workloadRejectedProblem,
          CommercePortalAuthVerificationWorkloadUnavailable: workloadUnavailableProblem,
        }),
      );

    const verification = yield* CommercePortalAuthVerificationService;
    return yield* verification.verifyExternalAuthentication(providerRequest(payload)).pipe(
      Effect.provideService(AuthorizedVerificationRequest, {
        principal: Object.freeze({ ...principal }),
        request: Object.freeze({ ...payload }),
      }),
      Effect.catchTags({
        CommercePortalAuthVerificationCallerRejected: providerRejectedProblem,
        CommercePortalAuthVerificationCallerUnavailable: providerUnavailableProblem,
        CommercePortalAuthVerificationInvalidRequest: providerInvalidProblem,
      }),
    );
  },
);

/** Full gate retained on every invocation, including direct internal execution. */
export const commercePortalAuthVerificationHttpExecutorLive = Layer.succeed(
  CommercePortalAuthVerificationHttpExecutor,
  { execute: executeCommerceVerification },
);

const commercePortalAuthRecoveryStoreLive = CommercePortalAuthRecoveryStoreLive.pipe(
  Layer.provideMerge(CommercePortalAuthDatabaseLive),
);
/** Auth's own store of its issuances and requests, over the realm's own database (the sealed side of D2 and the outbox of D1). */
const commercePortalAuthCommunicationStoreLive = CommercePortalAuthCommunicationStoreLive.pipe(
  Layer.provide(CommercePortalAuthDatabaseLive),
);
/** The protected handoff of a realm, built once per consumer: the delivery, the replay rule and the issuance-source Read. */
const commercePortalAuthProtectedHandoffLive = commercePortalAuthCommunicationsIssuanceStateLive.pipe(
  Layer.provide(Layer.merge(commercePortalAuthCommunicationStoreLive, CommercePortalAuthProtectedValueSealerLive)),
);
/** The account read of a user's own request for a new verification e-mail. */
const commercePortalAuthVerificationSendStoreLive = CommercePortalAuthVerificationSendStoreLive.pipe(
  Layer.provide(CommercePortalAuthDatabaseLive),
);
/**
 * What the enrollment replay rule reads on EVERY route (#1681): Auth's own issuance state and the reader of what
 * Communications proves about a message. The reader's transport is the typed unavailable form in the API process (see
 * `communication-outcome-transport-unavailable.ts`).
 */
const commercePortalAuthReplayPartsLive = Layer.mergeAll(
  commercePortalAuthProtectedHandoffLive,
  communicationOutcomeReaderLayer.pipe(Layer.provide(communicationOutcomeTransportUnavailableLayer)),
);
/**
 * What the Communications-routed delivery needs beside the replay rule's parts: the realm's trusted Tenant, the one-time-code
 * challenge key reader and what Auth itself stored about an issuance.
 */
const commercePortalAuthCommunicationsPartsLive = Layer.mergeAll(
  commercePortalAuthReplayPartsLive,
  configuredTrustedScopeLayer,
  CommercePortalAuthOtpChallengeKeyReaderLive,
  commercePortalAuthIssuedFactsLive,
);
/**
 * Where the three Portal Auth e-mails go is the ONE route the deployment declares (#1406, R-D13, #1681), the same
 * declaration the worker host reads (`portalAuthEmailRouteDeclaration`). Each composition below is a complete, explicit set
 * of the delivery, the enrollment replay rule and the route they ask (`portal-auth/provider/email-routes.ts`); the realm
 * builds on whichever is selected and builds on neither if none is, so a replay never falls open by an absent rule (#1282).
 */
const commercePortalAuthCommunicationsRouteLive = commercePortalAuthCommunicationsEmailRouteLive.pipe(
  Layer.provide(commercePortalAuthCommunicationsPartsLive),
  Layer.provideMerge(declaredEmailRouteLayer('COMMUNICATIONS')),
);
const commercePortalAuthDirectRouteLive = commercePortalAuthDirectEmailRouteLive.pipe(
  Layer.provide(commercePortalAuthReplayPartsLive),
  Layer.provideMerge(declaredEmailRouteLayer('DIRECT')),
);
/** The route of a deployment that declares none and names no relay credential: asked of Auth's outbox before each send. */
const commercePortalAuthUndeclaredRouteLive = directUnlessRequestedEmailRouteLayer.pipe(
  Layer.provide(Layer.merge(commercePortalAuthCommunicationStoreLive, configuredTrustedScopeLayer)),
);
/** The direct sender and the replay rule behind a route that is asked before each send. */
const commercePortalAuthGuardedDirectRouteLive = commercePortalAuthDirectEmailRouteLive.pipe(
  Layer.provide(routeGuardedEmailDeliveryLive),
  Layer.provide(commercePortalAuthReplayPartsLive),
);
/** A deployment whose route cannot be told: nothing is sent and no enrollment is replayed. Said once, naming no value. */
const blockedEmailRoute = (reason: 'ROUTE_INVALID' | 'ROUTE_NOT_DECLARED') =>
  commercePortalAuthGuardedDirectRouteLive.pipe(
    Layer.provideMerge(
      Layer.merge(
        undeterminedEmailRouteLayer(reason),
        Effect.logError('Portal Auth e-mail is blocked: the route is not determined').pipe(
          Effect.annotateLogs({
            reason,
            variable: PORTAL_AUTH_EMAIL_ROUTE_VARIABLE,
          }),
          Layer.effectDiscard,
        ),
      ),
    ),
  );
export const commercePortalAuthEmailRouteOf = (
  declaration: PortalAuthEmailRouteDeclaration,
): Layer.Layer<
  CommercePortalAuthEmailRoute | CommercePortalAuthRawEmailDeliveryService | CommercePortalAuthVerificationReplay,
  Layer.Error<typeof commercePortalAuthCommunicationsRouteLive>,
  | Layer.Services<typeof commercePortalAuthDirectRouteLive>
  | Layer.Services<typeof commercePortalAuthCommunicationsRouteLive>
> => {
  if (declaration === 'COMMUNICATIONS') {
    return commercePortalAuthCommunicationsRouteLive;
  }
  if (declaration === 'DIRECT') {
    return commercePortalAuthDirectRouteLive;
  }
  return declaration === 'DIRECT_UNLESS_REQUESTED'
    ? commercePortalAuthGuardedDirectRouteLive.pipe(Layer.provideMerge(commercePortalAuthUndeclaredRouteLive))
    : blockedEmailRoute(declaration);
};
const commercePortalAuthEmailRouteLive = Layer.unwrap(
  portalAuthEmailRouteDeclaration.pipe(Effect.map(commercePortalAuthEmailRouteOf)),
);
/**
 * The issuance state the issuance-source and protected-release Reads answer from. A realm answers from Auth's own protected
 * handoff on EVERY route, so work committed on Communications stays readable after a switch; a host with no realm holds no
 * issuance and answers typed unavailable. The realm's configuration, its database and the crypto are supplied to the realm
 * branch ONLY: `Layer.provide` builds what it provides whether or not the provided layer reads it, so a provider stacked over
 * the selection would turn a host with no realm into a 500 on every route.
 */
const commercePortalAuthIssuanceRealmLive = commercePortalAuthProtectedHandoffLive.pipe(
  Layer.provide(commercePortalAuthRecoveryStoreLive),
  Layer.provide(CommercePortalAuthConfigLive),
  Layer.provide(commercePortalAuthPlatformCryptoLive),
);
const selectIssuanceStateLive = (
  realmConfigured: boolean,
): Layer.Layer<CommercePortalAuthProtectedHandoff, Layer.Error<typeof commercePortalAuthIssuanceRealmLive>> =>
  realmConfigured ? commercePortalAuthIssuanceRealmLive : commercePortalAuthNoRealmIssuanceStateLive;
export const commercePortalAuthIssuanceStateLive = portalAuthRealmConfigured.pipe(
  Effect.map(selectIssuanceStateLive),
  Layer.unwrap,
  // the owner Reads answer only in the realm's own Tenant; reading it needs no realm configuration
  Layer.merge(configuredTrustedScopeLayer),
);
const commercePortalAuthEmailDeliveryLive = CommercePortalAuthEmailDeliveryLive.pipe(
  Layer.provideMerge(commercePortalAuthEmailRouteLive),
  Layer.provideMerge(commercePortalAuthRecoveryStoreLive),
);

/** Installed only by portal-enabled composition; delivery and platform crypto remain explicit inputs. */
export const commercePortalAuthProviderLive = CommercePortalAuthLive.pipe(
  Layer.provideMerge(commercePortalAuthEmailDeliveryLive),
);

/**
 * Everything the four portal-auth HttpApi groups read, composed once. `api/index.ts` is the
 * sanctioned composition root for this vertical: every provider layer is imported from the module
 * that declares it, and `portal-auth/deployment.ts` contributes only the host platform crypto. The
 * tiers below are ordered bottom-up so every layer sees the services the tier beneath it published
 * — `Layer.mergeAll` builds its operands in parallel and would not satisfy a dependency declared
 * beside it.
 */
const commercePortalAuthProviderRealmLive = commercePortalAuthProviderLive.pipe(
  Layer.provideMerge(commercePortalAuthPlatformCryptoLive),
);
const commercePortalAuthRealmPortsLive = Layer.mergeAll(
  CommercePortalAuthAuditLive,
  CommercePortalAuthServiceLive,
  CommercePortalAuthSessionProviderLive,
  CommercePortalAuthSessionStoreLive,
  CommercePortalAuthSessionReaderLive,
  CommercePortalAuthStepUpChallengeStoreLive,
  CommercePortalAuthMfaProviderLive,
  CommercePortalAuthMfaStepUpCodeVerifierLive,
  CommercePortalAuthRecoveryProviderLive,
  CommercePortalAuthRecoveryRateLimitLive,
  commercePortalAuthVerificationSendStoreLive,
  // The recovery service reads this authority, so it is published one tier beneath it, beside the
  // owner store it is built from rather than alongside its own consumer.
  CommercePortalAuthRecoveryReconciliationServiceLive,
  CommercePortalAuthStepUpHttpProviderUnavailableLive,
  StaffImpersonationsLive,
).pipe(Layer.provideMerge(commercePortalAuthProviderRealmLive));
const commercePortalAuthLifecycleLive = CommercePortalAuthSessionLifecycleLive.pipe(
  Layer.provideMerge(commercePortalAuthRealmPortsLive),
);
const commercePortalAuthRealmServicesLive = Layer.mergeAll(
  CommercePortalAuthMfaServiceLive,
  CommercePortalAuthRecoveryServiceLive,
  CommercePortalAuthStepUpLive,
  CommercePortalAuthVerificationResendServiceLive,
).pipe(Layer.provideMerge(commercePortalAuthLifecycleLive));

const actionAuthorizationPreflightDatabaseWithCoreLive = ActionAuthorizationPreflightDatabaseLive.pipe(
  Layer.provideMerge(corePersistenceLive),
  Layer.provide(databaseIdentitiesLive),
);
/**
 * The vertical's own governed transaction seam. The Enrollment Attempt journal is Commerce business
 * state, never provider state, so it is never opened on the portal-auth provider pool.
 */
const commerceEnrollmentOwnerTransactionRunnerProductionLive = CommerceEnrollmentOwnerTransactionRunnerLive.pipe(
  Layer.provide(actionAuthorizationPreflightDatabaseWithCoreLive),
);
const commercePortalAuthAccountLookupRealmLive = CommercePortalAuthAccountLookupLive.pipe(
  Layer.provide(CommercePortalAuthDatabaseLive),
);
// OD-4: a read-only observation of the account row; it never reaches the provider
const commercePortalAuthAccountCreationReconciliationRealmLive =
  CommercePortalAuthAccountCreationReconciliationLive.pipe(
    Layer.provide(CommercePortalAuthDatabaseLive),
    Layer.provide(CommercePortalAuthConfigLive),
  );
/**
 * The private provider account-creation capability the enrollment start route dispatches through.
 * It is a two-party operation and both parties are separate visible requirements here: the owner
 * half is the Attempt-scoped enrollment proof, which authorizes the exact `provider.account.create`
 * invocation the Attempt already claimed, and the provider half is the realm's own Better Auth
 * instance and account directory. A composition that installs one without the other cannot build.
 */
const commercePortalAuthAccountCreationLive = CommercePortalAuthAccountCreationServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      CommercePortalAuthAccountCreationGatewayLive.pipe(
        Layer.provide(
          Layer.mergeAll(CommercePortalAuthAccountCreationProviderLive, commercePortalAuthAccountLookupRealmLive),
        ),
      ),
      CommerceEnrollmentProofServiceLive.pipe(
        Layer.provide(commerceEnrollmentOwnerTransactionRunnerProductionLive),
        Layer.provide(DatabaseConfigLive),
      ),
    ),
  ),
);

/**
 * Session verification for the Shell: the realm's own session store and Better Auth instance decide whether the
 * presented credential proves the claimed session (#1418).
 */
const commercePortalAuthVerificationRealmLive = commercePortalAuthVerificationProviderLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      CommercePortalAuthSessionPossessionLive,
      CommerceEnrollmentProofServiceLive.pipe(
        Layer.provide(commerceEnrollmentOwnerTransactionRunnerProductionLive),
        Layer.provide(DatabaseConfigLive),
      ),
    ),
  ),
);
/**
 * The installed realm, with the two operator configurations it is built from left as visible
 * requirements: the Better Auth realm values and the transactional email transport credentials. A
 * host that opted in supplies both; the fail-closed realm in `portal-auth/realm-unavailable.ts` is
 * what a host that opted out gets instead.
 *
 * Account creation is composed on top of the session-facing services rather than merged beside
 * them because it is built from the very Better Auth instance those services publish.
 */
export const commercePortalAuthRealmLive = commercePortalAuthVerificationRealmLive.pipe(
  Layer.provideMerge(
    commercePortalAuthAccountCreationLive.pipe(Layer.provideMerge(commercePortalAuthRealmServicesLive)),
  ),
);

const commerceCustomerContextReadinessLayer = HttpApiBuilder.group(
  commerceCustomerContextApi,
  'foundation',
  (handlers) =>
    handlers.handle('readiness', () =>
      Effect.succeed({
        checks: {
          api: 'ready' as const,
          moduleFederation: 'ready' as const,
          ssr: 'ready' as const,
          translations: 'ready' as const,
        },
        marker: ultramodernApiMarker,
        status: 'ready' as const,
        versionSkew: 'none' as const,
      }).pipe(
        Effect.withSpan('ultramodern.api.commerceCustomerContext.readiness', {
          attributes: microVerticalOperationAttributes(commerceCustomerContextOperationContexts.readiness),
          kind: 'server',
        }),
      ),
    ),
);

declare const ULTRAMODERN_SHELL_ORIGIN: unknown;

const readShellOrigin = () => {
  try {
    return resolveCommerceCustomerContextShellOrigin(
      Schema.is(Schema.String)(ULTRAMODERN_SHELL_ORIGIN) ? ULTRAMODERN_SHELL_ORIGIN : undefined,
    );
  } catch {
    return resolveCommerceCustomerContextShellOrigin();
  }
};

const localObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);
const tenantModuleStateServiceLive = TenantModuleStateServiceLive.pipe(Layer.provide(corePersistenceLive));
const moduleStateGateLive = ModuleStateGateLive.pipe(Layer.provide(tenantModuleStateServiceLive));
const accessEnforcementLive = AccessDecisionLive.pipe(
  Layer.provideMerge(AccessEnforcementPortsLive),
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(corePersistenceLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(commercePortalAuthPlatformCryptoLive),
);
const operationalScopeResolverLive = OperationalScopeResolverLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, ContextAccessLive, accessEnforcementLive)),
);
const moduleEntrypointGatewayLive = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive));
/** The plain fetch client the remote owner proofs and eligibility adapters call. */
const ownerFetchHttpClientLive = FetchHttpClient.layer;
const compositionHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(compositionHttpClientLive));
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(compositionSourceLive),
);
const readRuntimeCoreLive = makeReadRuntimeLive(ultramodernDeliveryUnit, commerceCustomerContextRegistration).pipe(
  Layer.provide(
    Layer.mergeAll(
      corePersistenceLive,
      ContextAccessLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(
    ModuleCallRouteLive.pipe(
      Layer.provide(Layer.mergeAll(commercePortalAuthPlatformCryptoLive, compositionHttpClientLive)),
    ),
  ),
);

const productionOwnerRuntimeServicesLive = commerceCustomerContextOwnerRuntimeServicesLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, ContextAccessLive)),
  Layer.provide(profileReconfirmationPolicyUnavailableLive),
);
/**
 * The portal session rule re-proves the admitted session is live through the portal realm's own sessions; a
 * deployment without the realm has none, and its portal operations are then unavailable, never allowed.
 */
const deploymentPortalSessionLivenessLive = Layer.unwrap(
  portalAuthRealmConfigured.pipe(
    Effect.map((configured) =>
      configured
        ? CommercePortalSessionLivenessLive.pipe(
            Layer.provide(
              Layer.mergeAll(
                CommercePortalAuthDatabaseLive.pipe(Layer.provide(CommercePortalAuthConfigLive)),
                commercePortalAuthPlatformCryptoLive,
              ),
            ),
          )
        : Layer.empty,
    ),
  ),
);
const productionOwnerAuthorizationOverlayLive = commerceCustomerContextOwnerAuthorizationOverlayLive.pipe(
  Layer.provide(productionOwnerRuntimeServicesLive),
  Layer.provide(deploymentPortalSessionLivenessLive),
);
const productionPurchaseLimitPersistenceLive = purchaseLimitPersistenceLayer.pipe(
  Layer.provide(
    purchaseLimitEvaluationCurrentnessLive.pipe(
      Layer.provide(activeApplicationCompositionLive),
      Layer.provide(productionOwnerRuntimeServicesLive),
      Layer.provide(ContextAccessLive),
    ),
  ),
  Layer.provide(profileCounterpartyRoleEligibilityResolverFactoryLive),
);
// Keep the authoritative Currentness port visible to approval Actions as well as to the
// Purchase-Limit source factory. The unavailable leaf is intentionally never part of production
// composition.
const productionPurchaseLimitCurrentnessLive = Layer.mergeAll(
  productionPurchaseLimitPersistenceLive,
  purchaseLimitEvaluationCurrentnessLive.pipe(
    Layer.provide(activeApplicationCompositionLive),
    Layer.provide(productionOwnerRuntimeServicesLive),
    Layer.provide(ContextAccessLive),
  ),
);

/**
 * Publish the request's owner capability with its matching preflight/execution. The Action wrapper
 * still installs a fresh pair for each invocation, so concurrent Actions never share prepared evidence.
 */
const commerceEnrollmentPreparedOwnerCapabilityLive = Layer.effect(
  CommerceEnrollmentPreparedOwnerCapability,
  CommerceEnrollmentPreparedOwnerExecutionService.pipe(Effect.map((execution) => execution.capability)),
).pipe(Layer.provideMerge(commerceEnrollmentPreparedOwnerExecutionLive));

/** Each Action owns its prepared evidence and runtime factory; persistence stays deployment-scoped. */
const commerceEnrollmentActionRuntimeLive: Layer.Layer<
  ActionRuntime,
  never,
  | ActionRuntime
  | ActionMandateDispatcher
  | ActionAuthorizationPreflight
  | CommerceEnrollmentOwnerTransitionPreparation
  | ActiveApplicationCompositionService
  | PartyRegistryRetailPartyResolverFactory
  | Layer.Services<ReturnType<typeof makeActionRuntimeLive>>
> = Layer.effect(
  ActionRuntime,
  Effect.gen(function* commerceEnrollmentActionRuntime() {
    const existingRuntime = yield* ActionRuntime;
    const retailPartyResolvers = yield* PartyRegistryRetailPartyResolverFactory;
    const existingPreflight = yield* ActionAuthorizationPreflight;
    const preparation = yield* CommerceEnrollmentOwnerTransitionPreparation;
    const compositions = yield* ActiveApplicationCompositionService;
    const dispatcher = yield* ActionMandateDispatcher;
    const dependencies = yield* Effect.context<
      Layer.Services<ReturnType<typeof makeActionRuntimeLive>> | ActionMandateDispatcher
    >();
    const runAction: ActionRuntimeService['runAction'] = (input) =>
      Effect.scoped(
        Effect.gen(function* runEnrollmentAwareAction() {
          const scope = yield* Effect.scope;
          const executionContext = yield* commerceEnrollmentPreparedOwnerExecutionLive.pipe(
            Layer.fresh,
            Layer.buildWithScope(scope),
            Effect.provideService(CommerceEnrollmentOwnerTransitionPreparation, preparation),
          );
          const execution = Context.get(executionContext, CommerceEnrollmentPreparedOwnerExecutionService);
          const retailParty = yield* preparedRetailPartyResolution.pipe(
            Effect.provideService(ActiveApplicationCompositionService, compositions),
            Effect.provideService(PartyRegistryRetailPartyResolverFactory, retailPartyResolvers),
          );
          const preflight = composeActionAuthorizationPreflights([
            execution.preflight,
            retailParty.preflight,
            existingPreflight,
          ]);
          const runtimeContext = yield* makeActionRuntimeLive(
            ultramodernDeliveryUnit,
            commerceCustomerContextRegistration,
          ).pipe(
            Layer.fresh,
            Layer.buildWithScope(scope),
            Effect.provideContext(Context.add(dependencies, ActionAuthorizationPreflight, preflight)),
            Effect.provideService(ActionMandateDispatcher, dispatcher),
          );
          return yield* Context.get(runtimeContext, ActionRuntime)
            .runAction(input)
            .pipe(
              Effect.provideService(CommerceEnrollmentPreparedOwnerCapability, execution.capability),
              Effect.provideService(PartyRegistryRetailPartyResolverFactory, retailParty.factory),
            );
        }),
      );
    return { ...existingRuntime, runAction };
  }),
);

const actionRuntimeDependenciesLive = Layer.mergeAll(
  activeApplicationCompositionLive,
  actionAuthorizationPreflightDatabaseWithCoreLive,
  ActionRepositoryLive,
  ActionPermissionLive,
  ContextAccessLive,
  moduleStateGateLive,
  moduleEntrypointGatewayLive,
  operationalScopeResolverLive,
);
const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(
  ultramodernDeliveryUnit,
  commerceCustomerContextRegistration,
).pipe(
  Layer.provide(
    Layer.mergeAll(commerceCustomerContextInvitationClaimActionAuthorizationPreflightLive, accessEnforcementLive),
  ),
  Layer.provide(actionRuntimeDependenciesLive),
);

const actionRuntimeCoreLive = makeActionRuntimeLive(ultramodernDeliveryUnit, commerceCustomerContextRegistration).pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
  Layer.provide(
    Layer.mergeAll(commerceCustomerContextInvitationClaimActionAuthorizationPreflightLive, accessEnforcementLive),
  ),
  Layer.provide(actionRuntimeDependenciesLive),
);
/** Real owner preflight, assembled independently so runtime requirements remain explicit. */
const invitationClaimPreflightWithOwnerServicesLive =
  commerceCustomerContextInvitationClaimActionAuthorizationPreflightLive.pipe(
    Layer.provide(actionRuntimeDependenciesLive),
    Layer.provide(productionOwnerRuntimeServicesLive),
    Layer.provide(Layer.mergeAll(DatabaseConfigLive, databaseIdentitiesLive, commercePortalAuthPlatformCryptoLive)),
  );
/**
 * Fail-closed until a Commerce owner preparation port is installed: no governed Action may proceed
 * on a claimed owner payload without owner evidence. Composing the wrapper here — rather than
 * leaving it exported and unused — is what puts `CommerceEnrollmentPreparedOwnerCapability` in the
 * context of the two mounted prepared-owner enrollment Actions.
 */
const commerceEnrollmentOwnerTransitionPreparationUnavailableLive = Layer.succeed(
  CommerceEnrollmentOwnerTransitionPreparation,
  { prepare: () => Effect.succeed({ outcome: 'unavailable' as const }) },
);
/**
 * Whether the staff member behind a session may still act as the customer: the deployment's own access gate, Core's
 * membership and the staff sign-in, asked anew for every request and for Core's own verification of the session. A
 * realm composed without it serves no staff session. It also ends what was open when the feature is switched off.
 */
const staffSessionRealmLive = Layer.mergeAll(StaffSessionReaderLive, StaffImpersonationOffLive).pipe(
  Layer.provideMerge(
    StaffStandingLive.pipe(
      Layer.provide(Layer.mergeAll(accessEnforcementLive, corePersistenceLive)),
      Layer.provide(DatabaseConfigLive),
      Layer.provide(databaseIdentitiesLive),
    ),
  ),
  Layer.provide(StaffImpersonationsLive),
  Layer.provide(CommercePortalAuthDatabaseLive),
  Layer.provide(commercePortalAuthPlatformCryptoLive),
);
/** The realm a host that opted in gets, with both operator configurations supplied. */
const portalAuthConfiguredRuntimeLive = commercePortalAuthRealmLive.pipe(
  Layer.provideMerge(staffSessionRealmLive),
  Layer.provideMerge(CommercePortalAuthConfigLive),
  // The deployment's installed mail transport; a test composition provides its own.
  Layer.provide(commercePortalAuthPlatformEmailDeliveryLive),
);

/**
 * The Commerce portal realm is opt-in. A deployment that supplied no `COMMERCE_PORTAL_AUTH_*`
 * value — the Node and workerd artifact proofs among them — gets the fail-closed realm instead of
 * the provider graph, so readiness and every business route still serve while the five portal
 * groups answer the owner's retryable 503. A deployment that opted in gets the real layers and any
 * error in them stays an error: opting in means configuring the realm completely.
 */
const selectPortalAuthRuntimeLive = (
  configured: boolean,
): Layer.Layer<CommercePortalAuthHandlerServices, Layer.Error<typeof portalAuthConfiguredRuntimeLive>> =>
  configured ? portalAuthConfiguredRuntimeLive : commercePortalAuthRealmUnavailableLive([readShellOrigin()]);

const deploymentPortalAuthRuntimeLive = Layer.unwrap(
  optionalCommercePortalAuthConfig.pipe(
    Effect.map((configuration) => selectPortalAuthRuntimeLive(Option.isSome(configuration))),
  ),
);
/**
 * The Core identity transport and the configuration it is built from, published together: the
 * enrollment subject resolver reads the configuration to derive its own per-Attempt correlation,
 * and the client is the only thing that may present the service credential.
 */
const commerceCoreIdentityRealmLive = CommerceCoreIdentityClientLive.pipe(
  Layer.provideMerge(CommerceCoreIdentityClientConfigLive),
);
const deploymentCustomerAuthorityLive = Layer.unwrap(
  coreIdentityTransportConfigured.pipe(
    Effect.map((configured) =>
      configured
        ? commerceCustomerAuthorityLive.pipe(
            Layer.provide(Layer.mergeAll(commerceCoreIdentityRealmLive, commercePortalAuthPlatformCryptoLive)),
          )
        : commerceCustomerAuthorityUnavailableLive,
    ),
  ),
);
const deploymentRetailEnrollmentTargetIdentityLive = Layer.unwrap(
  Effect.all({ core: coreIdentityTransportConfigured, realm: portalAuthRealmConfigured }, { concurrency: 2 }).pipe(
    Effect.map(({ core, realm }) =>
      core && realm
        ? retailEnrollmentTargetIdentityLive.pipe(
            Layer.provide(
              Layer.mergeAll(
                commerceCoreIdentityRealmLive,
                commercePortalAuthAccountLookupRealmLive.pipe(Layer.provide(CommercePortalAuthConfigLive)),
              ),
            ),
          )
        : Layer.empty,
    ),
  ),
);
const commerceEnrollmentPreparationSubjectRealmLive = CommerceEnrollmentPreparationSubjectResolverLive.pipe(
  Layer.provide(Layer.mergeAll(commerceEnrollmentOwnerTransactionRunnerProductionLive, commerceCoreIdentityRealmLive)),
);
const commerceEnrollmentOwnerTransitionPreparationRealmLive = commerceEnrollmentOwnerTransitionPreparationLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      commerceEnrollmentOwnerTransactionRunnerProductionLive,
      commercePortalAuthAccountLookupRealmLive.pipe(Layer.provide(CommercePortalAuthConfigLive)),
      commercePortalAuthAccountCreationReconciliationRealmLive,
      commerceEnrollmentPreparationSubjectRealmLive,
    ),
  ),
);
/**
 * The enrollment owner authority needs both halves of the realm: the portal provider that owns the
 * account-creation transition, and the Core identity transport that establishes the Principal Auth
 * Binding every later Retail transition is bound to. A deployment missing either one keeps the
 * fail-closed leaf, so no governed Action can proceed on a claimed owner payload without owner
 * evidence — and a Retail transition can never be vouched for against a Principal this deployment
 * has no way to establish.
 */
const selectEnrollmentOwnerPreparationLive = (
  configured: boolean,
): Layer.Layer<
  CommerceEnrollmentOwnerTransitionPreparation,
  Layer.Error<typeof commerceEnrollmentOwnerTransitionPreparationRealmLive>,
  Layer.Services<typeof commerceEnrollmentOwnerTransitionPreparationRealmLive>
> =>
  configured
    ? commerceEnrollmentOwnerTransitionPreparationRealmLive
    : commerceEnrollmentOwnerTransitionPreparationUnavailableLive;
const deploymentEnrollmentOwnerPreparationLive = Layer.unwrap(
  Effect.all(
    {
      // Two independent deployment configuration reads; neither reaches a shared resource.
      coreIdentity: coreIdentityTransportConfigured,
      realm: portalAuthRealmConfigured,
    },
    { concurrency: 2 },
  ).pipe(Effect.map(({ coreIdentity, realm }) => selectEnrollmentOwnerPreparationLive(realm && coreIdentity))),
);
/**
 * Convergence for an uncertain Commerce enrollment write is an exact read of the original
 * invocation: the Action runtime answers whether it committed, and the Core identity transport
 * answers whether the retained Principal Auth Binding for that subject is the one this invocation
 * produced. The transport is optional in exactly the way the portal realm is — a deployment that
 * named neither `COMMERCE_CORE_IDENTITY_*` value never opted in and keeps the retryable refusal,
 * and one that named only a part of it is a misconfiguration that must not take the Action runtime
 * down, so it is read here the same way the realm is.
 */
const commerceEnrollmentCommitResolutionRealmLive = CommerceEnrollmentCommitResolutionServiceLive.pipe(
  Layer.provide(commerceCoreIdentityRealmLive),
);
const deploymentEnrollmentCommitResolutionLive = Layer.unwrap(
  optionalCommerceCoreIdentityClientConfig.pipe(
    Effect.map((configuration) =>
      Option.isSome(configuration)
        ? commerceEnrollmentCommitResolutionRealmLive
        : commerceEnrollmentCommitResolutionUnavailableLive,
    ),
    Effect.catchTag('CommerceCoreIdentityClientConfigError', (failure) =>
      Effect.annotateLogs(
        Effect.logWarning('Commerce Core identity transport is unreadable; enrollment convergence fails closed'),
        { reason: failure.reason },
      ).pipe(Effect.as(commerceEnrollmentCommitResolutionUnavailableLive)),
    ),
  ),
);
/**
 * The enrollment continuation and the owner-effect registry it dispatches through. A journey only
 * runs where both halves of the realm exist: the account directory the portal transition is
 * reconciled against, and the Core identity transport every later transition's Principal is bound
 * to. A deployment missing either one installs the fail-closed leaves, so the start route still
 * serves and the Attempt simply stops where that route left it.
 */
const commerceEnrollmentOwnerEffectRegistryRealmLive = CommerceEnrollmentOwnerEffectRegistryLive.pipe(
  Layer.provide(commercePortalAuthPlatformCryptoLive),
  Layer.provide(
    Layer.mergeAll(
      ContextAccessLive,
      commercePortalAuthAccountLookupRealmLive.pipe(Layer.provide(CommercePortalAuthConfigLive)),
      commercePortalAuthAccountCreationReconciliationRealmLive,
      commerceCoreIdentityRealmLive,
      // The two Commerce-owned Retail transitions reconcile a lost Action response by reading the
      // Commerce owner itself, so the deployed registry is handed the same owner transaction runner
      // every other owner phase opens its transactions through.
      commerceEnrollmentOwnerTransactionRunnerProductionLive,
    ),
  ),
);
const commerceEnrollmentContinuationRealmLive = CommerceEnrollmentContinuationLive(ultramodernApiMarker).pipe(
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(
    Layer.mergeAll(
      commerceEnrollmentOwnerTransactionRunnerProductionLive,
      commerceEnrollmentOwnerEffectRegistryRealmLive,
      commerceEnrollmentPreparationSubjectRealmLive,
    ),
  ),
);
const deploymentEnrollmentContinuationLive = Layer.unwrap(
  Effect.all(
    {
      // Two independent deployment configuration reads; neither reaches a shared resource.
      coreIdentity: coreIdentityTransportConfigured,
      realm: portalAuthRealmConfigured,
    },
    { concurrency: 2 },
  ).pipe(
    Effect.map(({ coreIdentity, realm }) =>
      realm && coreIdentity ? commerceEnrollmentContinuationRealmLive : commerceEnrollmentContinuationUnavailableLive,
    ),
  ),
);
/**
 * The continuation the routes are handed is the swept one: `advance` is the only thing that moves a
 * journey and its only callers are detached request forks, so a halted Attempt would otherwise wait
 * for a read that may never come. The sweeper records every halt and re-advances it once the lease
 * window has lapsed, for the lifetime of this handler tree.
 */
const deploymentEnrollmentSweptContinuationLive = CommerceEnrollmentSweptContinuationLive.pipe(
  Layer.provide(deploymentEnrollmentContinuationLive),
);
/**
 * The provider account directory the Existing-account journey's start is verified against. It is
 * the same narrow lookup the owner reconciler reads — one yes/no about one address — and a
 * deployment without the realm has no directory to answer from, so it refuses retryably.
 */
const commercePortalAuthAccountDirectoryUnavailable = () =>
  Effect.fail(
    new CommercePortalAuthAccountCreationUnavailable({
      reason: 'The Commerce portal account directory is not installed in this deployment',
    }),
  );
const commercePortalAuthAccountLookupUnavailableLive = Layer.succeed(CommercePortalAuthAccountLookupService, {
  emailRouteOfSubject: commercePortalAuthAccountDirectoryUnavailable,
  emailVerifiedOfSubject: commercePortalAuthAccountDirectoryUnavailable,
  existsByEmail: commercePortalAuthAccountDirectoryUnavailable,
  existsByProviderSubject: commercePortalAuthAccountDirectoryUnavailable,
  subjectForOwnerInvocation: commercePortalAuthAccountDirectoryUnavailable,
  verifiedEmailForOwnerInvocation: commercePortalAuthAccountDirectoryUnavailable,
});
const deploymentEnrollmentAccountLookupLive = Layer.unwrap(
  portalAuthRealmConfigured.pipe(
    Effect.map((realm) =>
      realm
        ? commercePortalAuthAccountLookupRealmLive.pipe(Layer.provide(CommercePortalAuthConfigLive))
        : commercePortalAuthAccountLookupUnavailableLive,
    ),
  ),
);
/**
 * The address a signed-in customer verified, which accepting an invitation compares with the one the invitation went to.
 * Only the realm's own session and account rows hold it; a deployment without the realm accepts no invitation.
 */
const deploymentVerifiedAddressLive = Layer.unwrap(
  portalAuthRealmConfigured.pipe(
    Effect.map((realm) =>
      realm
        ? CommercePortalAuthVerifiedAddressLive.pipe(
            Layer.provide(CommercePortalAuthDatabaseLive),
            Layer.provide(CommercePortalAuthConfigLive),
          )
        : CommercePortalAuthVerifiedAddressUnavailableLive,
    ),
  ),
);
/**
 * The engine transport Core's single projection writer writes through. It opens on the first portal write and
 * closes with the runtime, so this backend starts and answers readiness without reaching SpiceDB.
 */
const accessProjectionCompilerLive = loadSpiceDbConfig().pipe(
  makeDeferredAccessProjectionTransport,
  Effect.map(makeAccessProjectionCompiler),
  Layer.effect(AccessProjectionCompiler),
);
/**
 * Core's portal access of this deployment: the projection every portal-writing Action reconciles through
 * once it committed, and the admissions the invitation claim commits in Core's own transaction.
 */
const accessPortalRuntimeLive = Layer.mergeAll(
  AccessPortalProjectionLive.pipe(
    Layer.provide(AccessProjectionWriterLive),
    Layer.provide(Layer.mergeAll(TenantIntentLoaderLive, AccessWriteJournalStoreLive, accessProjectionCompilerLive)),
  ),
  AccessPortalAdmissionsLive,
).pipe(Layer.provide(Layer.mergeAll(corePersistenceLive, commercePortalAuthPlatformCryptoLive)));
/** The owner preflight remains an explicit input to the enrollment-aware runtime. */
const actionRuntimeAwaitingOwnerPreflight = commerceEnrollmentActionRuntimeLive.pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
  Layer.provideMerge(activeApplicationCompositionLive),
  Layer.provideMerge(ContextAccessLive),
  Layer.provideMerge(PurchaseApprovalFinalBindingAuthorityLive.pipe(Layer.provide(activeApplicationCompositionLive))),
  Layer.provide(Layer.mergeAll(actionRuntimeCoreLive, actionRuntimeDependenciesLive, accessEnforcementLive)),
  Layer.provideMerge(commerceEnrollmentPreparedOwnerCapabilityLive),
  Layer.provideMerge(productionOwnerRuntimeServicesLive),
  Layer.provideMerge(productionOwnerAuthorizationOverlayLive),
  Layer.provideMerge(productionPurchaseLimitCurrentnessLive),
  Layer.provideMerge(
    purchaseApprovalCurrentnessFactoryLive.pipe(Layer.provide(profileCounterpartyRoleEligibilityResolverFactoryLive)),
  ),
  // Scoped owner factories execute after receiving; their declared Crypto requirement must remain
  // visible in the runtime context, exactly as for the Read runtime.
  Layer.provideMerge(commercePortalAuthPlatformCryptoLive),
  // Every portal-writing Action reconciles after its attempt, and the invitation claim admits its
  // recipient, through the runtime context the governed routes run with.
  Layer.provideMerge(accessPortalRuntimeLive),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, databaseIdentitiesLive)),
);
const actionRuntimeAwaitingOwnerPreparation = actionRuntimeAwaitingOwnerPreflight.pipe(
  Layer.provide(invitationClaimPreflightWithOwnerServicesLive),
);
/** Deployment composition seam. External owner ports remain visible requirements here. */
const commerceCustomerContextActionRuntime = actionRuntimeAwaitingOwnerPreparation.pipe(
  // The savepoints of a bulk Action's items, on the Core pool this runtime holds the transaction on.
  Layer.provideMerge(
    sourceProfileItemSavepointsLive.pipe(
      Layer.provide(actionAuthorizationPreflightDatabaseWithCoreLive),
      Layer.provide(DatabaseConfigLive),
    ),
  ),
  Layer.provideMerge(
    commerceSourceProfileOwnerProofLive.pipe(
      Layer.provide(commercePortalAuthPlatformCryptoLive),
      Layer.provide(ownerFetchHttpClientLive),
    ),
  ),
  Layer.provideMerge(
    commerceLegacyIcoInventoryLive.pipe(
      Layer.provide(commercePortalAuthPlatformCryptoLive),
      Layer.provide(ownerFetchHttpClientLive),
    ),
  ),
  Layer.provideMerge(
    commerceOrganizationBusinessEligibilityLive.pipe(
      Layer.provide(commercePortalAuthPlatformCryptoLive),
      Layer.provide(ownerFetchHttpClientLive),
    ),
  ),
  Layer.provideMerge(
    commerceOrganizationProfileIcoEligibilityLive.pipe(
      Layer.provide(commercePortalAuthPlatformCryptoLive),
      Layer.provide(ownerFetchHttpClientLive),
    ),
  ),
  Layer.provideMerge(
    commerceSourceProcessingEligibilityLive.pipe(
      Layer.provide(commercePortalAuthPlatformCryptoLive),
      Layer.provide(ownerFetchHttpClientLive),
    ),
  ),
  Layer.provide(deploymentEnrollmentOwnerPreparationLive.pipe(Layer.provide(DatabaseConfigLive))),
);
/** Deployment composition seam. External owner ports remain visible requirements here. */
const commerceCustomerContextReadRuntime = readRuntimeCoreLive.pipe(
  Layer.provideMerge(
    commerceSourceProfileOwnerProofLive.pipe(
      Layer.provide(commercePortalAuthPlatformCryptoLive),
      Layer.provide(ownerFetchHttpClientLive),
    ),
  ),
  Layer.provideMerge(
    commerceLegacyIcoInventoryLive.pipe(
      Layer.provide(commercePortalAuthPlatformCryptoLive),
      Layer.provide(ownerFetchHttpClientLive),
    ),
  ),
  Layer.provideMerge(
    commerceOrganizationBusinessEligibilityLive.pipe(
      Layer.provide(commercePortalAuthPlatformCryptoLive),
      Layer.provide(ownerFetchHttpClientLive),
    ),
  ),
  Layer.provideMerge(
    commerceOrganizationProfileIcoEligibilityLive.pipe(
      Layer.provide(commercePortalAuthPlatformCryptoLive),
      Layer.provide(ownerFetchHttpClientLive),
    ),
  ),
  Layer.provideMerge(
    commerceSourceProcessingEligibilityLive.pipe(
      Layer.provide(commercePortalAuthPlatformCryptoLive),
      Layer.provide(ownerFetchHttpClientLive),
    ),
  ),
  Layer.provideMerge(activeApplicationCompositionLive),
  Layer.provideMerge(productionOwnerRuntimeServicesLive),
  Layer.provideMerge(productionOwnerAuthorizationOverlayLive),
  Layer.provideMerge(productionPurchaseLimitCurrentnessLive),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, databaseIdentitiesLive)),
  // Scoped owner factories execute after receiving; their declared ContextAccess/Crypto
  // requirements must remain visible alongside the Read runtime's captured gate services.
  Layer.provideMerge(Layer.mergeAll(ContextAccessLive, commercePortalAuthPlatformCryptoLive)),
);
const configuredProductionExternalPortsLive = commerceCustomerContextProductionExternalPortsLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      activeApplicationCompositionLive,
      commercePortalAuthPlatformCryptoLive,
      tenantModuleStateServiceLive,
    ),
  ),
  Layer.provide(DatabaseConfigLive),
);
export const commerceCustomerContextInvitationClaimPreflightLive = invitationClaimPreflightWithOwnerServicesLive.pipe(
  Layer.provide(configuredProductionExternalPortsLive),
);
/**
 * Reads the caller's own invocation for the customer's change lookup Read; it needs persistence and the database
 * identities its scoped transaction installs.
 */
const actionCommitLookupLive = ActionCommitLookupLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, ActionRepositoryLive)),
  Layer.provide(Layer.mergeAll(databaseIdentitiesLive, commercePortalAuthPlatformCryptoLive)),
);
const productionActionCommitLookupLive = actionCommitLookupLive.pipe(Layer.provide(DatabaseConfigLive));
const productionActionRuntimeLive = commerceCustomerContextActionRuntime.pipe(
  Layer.provideMerge(configuredProductionExternalPortsLive),
  Layer.provideMerge(ProfileReconciliationOwnerVerifierUnavailableLive),
);

/**
 * The very Action runtime a deployment mounts, with the enrollment owner preparation authority
 * still a visible requirement instead of the one the ambient environment selects.
 *
 * That authority is what lets a governed Action proceed on a claimed owner payload, and the
 * deployment picks it from `COMMERCE_PORTAL_AUTH_*` and `COMMERCE_CORE_IDENTITY_*`. Leaving it in
 * the requirements is the same choice the portal realm is given as a parameter of
 * `makeCommerceCustomerContextApiRuntime`: the deployment still decides which authority it
 * installs, and each side of the decision stays provable without a process-global environment.
 */
export const commerceCustomerContextActionRuntimeAwaitingOwnerPreflight: Layer.Layer<
  ActionRuntime | OwnerActionApprovals,
  Layer.Error<typeof productionActionRuntimeLive>,
  CommerceEnrollmentOwnerTransitionPreparation | ActionAuthorizationPreflight
> = actionRuntimeAwaitingOwnerPreflight.pipe(
  Layer.provideMerge(configuredProductionExternalPortsLive),
  Layer.provideMerge(ProfileReconciliationOwnerVerifierUnavailableLive),
);
export const commerceCustomerContextActionRuntimeAwaitingOwnerPreparation =
  commerceCustomerContextActionRuntimeAwaitingOwnerPreflight.pipe(
    Layer.provide(commerceCustomerContextInvitationClaimPreflightLive),
  );
// A deployment without either owner cannot establish signed-in discovery. Other Reads remain available.
const discoveryAuthRealmLive = StorefrontDiscoveryAuthLive.pipe(
  Layer.provide(CommercePortalAuthSessionReaderLive.pipe(Layer.provide(CommercePortalAuthDatabaseLive))),
  Layer.provide(
    Layer.mergeAll(
      CommercePortalAuthConfigLive,
      configuredTrustedScopeLayer,
      commerceCoreIdentityRealmLive,
      commercePortalAuthPlatformCryptoLive,
    ),
  ),
);
const deploymentDiscoveryAuthLive = Layer.unwrap(
  Effect.all({ identity: coreIdentityTransportConfigured, realm: portalAuthRealmConfigured }, { concurrency: 2 }).pipe(
    Effect.map(({ identity, realm }) => (realm && identity ? discoveryAuthRealmLive : Layer.empty)),
  ),
);
const productionReadRuntimeLive = commerceCustomerContextReadRuntime.pipe(
  Layer.provideMerge(deploymentDiscoveryAuthLive),
  Layer.provideMerge(configuredProductionExternalPortsLive),
  // the issuance-source and protected-release Reads answer from Auth's own protected handoff when the deployment routes its
  // e-mails through Communications, and typed unavailable when it does not (#1406)
  Layer.provideMerge(commercePortalAuthIssuanceStateLive),
  Layer.provideMerge(productionActionCommitLookupLive),
);

const redemptionDatabaseLive = GovernedGatewayAssertionRedemptionDatabaseLive.pipe(
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Reactivity.layer),
  Layer.provide(DatabaseConfigLive),
);
export const configuredGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(redemptionDatabaseLive),
);

/**
 * Commerce Customer Context's OntOS Search staff writers: the address and Customer Group Actions write their entries in
 * their own transactions, and the first builds fill the units Core provisioned, each as this module's own writer only.
 */
const commerceCustomerContextStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: commerceCustomerContextStaffSearchDeployment,
  writerModuleKey: savedAddressStaffIndexUnit.writerModuleKey,
});

/** The first builds of the Saved Address and Customer Group staff units for every Tenant Core provisioned them in. */
const commerceCustomerContextStaffFirstBuildLive = Layer.mergeAll(
  SavedAddressStaffFirstBuildLive,
  CustomerGroupStaffFirstBuildLive,
).pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, commerceCustomerContextStaffWritersLive, databaseIdentitiesLive)),
  Layer.provide(DatabaseConfigLive),
);

type CommerceCustomerContextApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  actionRuntime: Layer.Layer<ActionRuntime | OwnerActionApprovals, Layer.Error<typeof productionActionRuntimeLive>>,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof configuredGatewayAssertionRedemptionLive>
  >,
  /**
   * The optional Commerce portal realm: the installed provider graph for a host that opted in, or
   * the fail-closed realm for one that did not. It is a parameter rather than a fixed import so the
   * choice stays a deployment decision and each side of it is provable without a process-global
   * environment.
   */
  portalAuthRuntime: Layer.Layer<
    CommercePortalAuthHandlerServices,
    Layer.Error<typeof deploymentPortalAuthRuntimeLive>
  >,
  /**
   * The verification material the audience-bound gateway principal verifier reads. It is the
   * deployment's own configuration rather than an ambient environment read, so a caller that
   * assembles this runtime supplies the issuer and keys the Bearer assertions it will accept are
   * verified against. An empty layer leaves the process configuration in place.
   */
  gatewayPrincipalVerification: Layer.Layer<never>,
  /** The native database configuration shared by the enrollment services this root assembles. */
  databaseConfiguration: Layer.Layer<DatabaseConfig, Layer.Error<typeof DatabaseConfigLive>>,
  /** The native context authorization used by the enrollment owner Actions. */
  contextAccess: Layer.Layer<ContextAccess>,
  /** The first build of the staff units; production runs it, a test of the HTTP assembly need not. */
  staffFirstBuild?: Layer.Layer<never, Layer.Error<typeof commerceCustomerContextStaffFirstBuildLive>>,
];

export const makeCommerceCustomerContextApiRuntime = (
  ...args: CommerceCustomerContextApiRuntimeArguments
): CommerceCustomerContextApiRuntimeDefinition => {
  const [
    governedReadRuntimeLive,
    governedActionRuntimeLive,
    gatewayAssertionRedemption,
    portalAuthRuntimeLive,
    gatewayVerification,
    databaseConfiguration,
    contextAccess,
    staffFirstBuild,
  ] = args;
  const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(
    Layer.provide(governedActionRuntimeLive),
  );
  /**
   * The v2 gate the handler groups preflight on, over the database configuration this deployment passes rather than
   * the process configuration, so building the root never reads a database URL the deployment did not give it.
   */
  const handlerAccessEnforcementLive = AccessDecisionLive.pipe(
    Layer.provideMerge(AccessEnforcementPortsLive),
    Layer.provide(TenantIntentLoaderLive),
    Layer.provide(corePersistenceLive),
    Layer.provide(databaseConfiguration),
    Layer.provide(commercePortalAuthPlatformCryptoLive),
  );
  /**
   * Owner services the portal groups read beside the realm: enrollment convergence, continuation and
   * account lookup, the customer authority, and the owner transaction runner the invitation claim and
   * enrollment start dispatch their governed Actions through.
   */
  const ownerTransactionRunnerLive = commerceEnrollmentOwnerTransactionRunnerProductionLive.pipe(
    GovernedReadLayer.provide(databaseConfiguration),
  );
  const portalOwnerServicesLive = Layer.mergeAll(
    portalAuthRuntimeLive,
    // The enrollment convergence capability is installed beside the Action runtime it reads: an
    // uncertain enrollment write is converged from the original invocation, never re-dispatched.
    deploymentEnrollmentCommitResolutionLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    governedActionRuntimeLive,
    // The start route commits the Attempt and the one provider account its claim authorizes, then
    // hands the rest of the journey to the continuation. Without this the journeys never run.
    deploymentEnrollmentSweptContinuationLive.pipe(GovernedReadLayer.provide(databaseConfiguration)),
    // The Existing-account journey creates no account, so its start verifies the presented one
    // exists here instead of claiming a provider transition its journey never declares.
    deploymentEnrollmentAccountLookupLive,
    // Invitation claims digest the one-time secret and dispatch an owner Action in the same transaction.
    commercePortalAuthPlatformCryptoLive,
    deploymentCustomerAuthorityLive.pipe(
      Layer.provide(Layer.mergeAll(governedReadRuntimeLive, ownerTransactionRunnerLive)),
    ),
    contextAccess,
    moduleEntrypointGatewayLive.pipe(Layer.provide(databaseConfiguration)),
    ownerTransactionRunnerLive,
  ).pipe(Layer.provideMerge(activeApplicationCompositionLive));
  const apiHandlerGroupsLive = Layer.mergeAll(
    portalAuthSessionApiLive.pipe(
      GovernedReadLayer.provide(Layer.mergeAll(commerceSessionCompanyLive, deploymentVerifiedAddressLive)),
      GovernedReadLayer.provide(portalOwnerServicesLive),
      GovernedReadLayer.provide(governedReadRuntimeLive),
    ),
    portalAuthMfaApiLive.pipe(GovernedReadLayer.provide(portalAuthRuntimeLive)),
    portalAuthRecoveryApiLive.pipe(GovernedReadLayer.provide(portalAuthRuntimeLive)),
    portalAuthStepUpApiLive.pipe(GovernedReadLayer.provide(portalAuthRuntimeLive)),
    portalAuthVerificationApiLive.pipe(
      GovernedReadLayer.provide(commercePortalAuthVerificationHttpExecutorLive),
      GovernedReadLayer.provide(
        Layer.mergeAll(
          commercePortalAuthVerificationWorkloadAuthorizationLive,
          commercePortalAuthVerificationWorkloadGrantsLive,
        ),
      ),
      GovernedReadLayer.provide(portalAuthRuntimeLive),
    ),
    /**
     * Enrollment is the one portal group that is also a governed Action caller: it reads the realm
     * (trusted origins, the budget and the provider account-creation capability) and runs the
     * `start-portal-enrollment` and `claim-portal-enrollment-transition` Actions through the same
     * enrollment-aware Action runtime every other governed route uses. A deployment without the
     * realm gets the fail-closed realm here exactly as the other four groups do.
     */
    portalAuthEnrollmentApiLive.pipe(GovernedReadLayer.provide(portalOwnerServicesLive)),
    enrollmentCommandRecoveryLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    customerOwnConsentReadApiLive.pipe(
      GovernedReadLayer.provide(Layer.mergeAll(portalOwnerServicesLive, governedReadRuntimeLive)),
    ),
    customerOwnConsentUpdateApiLive.pipe(GovernedReadLayer.provide(portalOwnerServicesLive)),
    customerOwnPasswordChangeApiLive.pipe(GovernedReadLayer.provide(portalOwnerServicesLive)),
    customerOwnProfileReadApiLive.pipe(
      GovernedReadLayer.provide(Layer.mergeAll(portalOwnerServicesLive, governedReadRuntimeLive)),
    ),
    customerOwnProfileUpdateApiLive.pipe(GovernedReadLayer.provide(portalOwnerServicesLive)),
    HttpApiBuilder.group(commerceCustomerContextApi, 'ownerActionApprovals', (handlers) =>
      handlers
        .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
        .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
    ).pipe(
      GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
      GovernedReadLayer.provide(governedActionRuntimeLive),
    ),
    /**
     * Accepting an invitation as an already signed-in customer redeems the secret in the owner's own transaction, admits
     * the customer as the invitee in Core and runs the governed claim Action as the customer, so it is handed the same
     * crypto, Core access and Action runtime the enrollment claim is.
     */
    acceptCounterpartyAccessInvitationApiLive.pipe(
      GovernedReadLayer.provide(deploymentVerifiedAddressLive),
      // a repeat tells whether it is the same request again by the claim invocation its Idempotency-Key committed
      GovernedReadLayer.provide(actionCommitLookupLive.pipe(GovernedReadLayer.provide(databaseConfiguration))),
      GovernedReadLayer.provide(commercePortalAuthPlatformCryptoLive),
      GovernedReadLayer.provide(contextAccess),
      GovernedReadLayer.provide(
        actionAuthorizationPreflightDatabaseWithCoreLive.pipe(GovernedReadLayer.provide(databaseConfiguration)),
      ),
      // the claim Action's module-state gate is asked before the secret is redeemed, with the gateway the Action runs on
      GovernedReadLayer.provide(moduleEntrypointGatewayLive.pipe(GovernedReadLayer.provide(databaseConfiguration))),
      GovernedReadLayer.provide(governedActionRuntimeLive),
    ),
    // <generated-governed-http-handler-layers>
    addSavedAddressActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    administerCommerceQuantityRuleActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    administerPurchaseCurrencyPolicyActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    admitCustomerGroupMembershipSnapshotActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    applyCustomerGroupMembershipSourceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    archiveCustomerGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    archiveCustomerProfileActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assignConsentPortalRolesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assignCounterpartyPriceGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assignCustomerGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assignCustomerPriceGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    assortmentRetailProfileCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    attributeGuestRetailCustomerActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    b2bDiscoveryCounterpartiesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    b2bDiscoverySliceBasisReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    bindRetailPortalProfileActionApiLive.pipe(
      GovernedReadLayer.provide(governedActionRuntimeLive),
      Layer.provide(deploymentRetailEnrollmentTargetIdentityLive.pipe(Layer.provide(databaseConfiguration))),
    ),
    bootstrapCounterpartyAccessAdministratorActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changeCounterpartyPurchaseLimitActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changeCustomerPaymentTermsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changeCustomerProfileIcoActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changeOrganizationCustomerProfileIcoActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changePrincipalPurchaseLimitOverrideActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changeRetailPaymentTermPreferenceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    claimCounterpartyAccessInvitationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    claimPortalEnrollmentTransitionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    clearDefaultBillingAddressActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    clearDefaultDeliveryDestinationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    commerceQuantityPolicyCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    commerceQuantityResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    completePurchaseProposalBasisActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    configureCustomerSourceRouteActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    consumeOrderPurchaseApprovalActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    consumePurchaseApprovalActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    counterpartyAccessInvitationReadReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyAllCustomerArchiveReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyAllOrderHistoryDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyAllOrderHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyCommerceAccessCheckReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyCommerceAccessDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyCommerceAccessListReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyCustomerGroupMembershipsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyInvitationAssessmentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyInvitationHistoryVisibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyInvitationReleaseReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyOrderHistoryDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    counterpartyOrderHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    createApprovalHierarchyActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createCounterpartyAccessInvitationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createCounterpartyPurchasingProfileActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createCounterpartyPurchasingProfilesBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createCustomerGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createPurchaseProposalRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    customerArchiveReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerChangeCommitReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerGroupDefinitionSourceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerGroupDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerGroupHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerGroupMembershipSourceReceiptReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerGroupMembersReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerImpersonationSessionsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerPaymentTermEntitlementReadReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerPortalAccountsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerPriceGroupAssignmentReadReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerPriceGroupAssignmentReceiptReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerPriceGroupResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProfileExportPageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProfileIcoMigrationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProfileIcoReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProfileOrganizationIcoFactsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProfileReadReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProfileSourceFactsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProfileSourcePageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProfileSourcePartiesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProfileSourceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerProfileTradingGateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerPurchasingContextReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerRecordVisibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    customerSourceRouteReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    decidePurchaseApprovalRequestActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    deliveryDestinationResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    effectiveCustomerGroupMembershipSetV1ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    effectiveCustomerGroupMembershipsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    endReconciliationAddressFactsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    endReconciliationPaymentTermActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    ensureRetailCustomerProfileActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    ensureRetailCustomerProfilesBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    executePrivacyMeasureActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    grantCounterpartyCommerceAccessActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    grantRetailPortalPermissionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    guestAttributionStatusReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    guestDiscoverySliceBasisReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    guestPaymentTermsResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    guestStorefrontDiscoveryContextReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    inventoryQualifiedContextReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    invoiceRecipientResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    issueGuestSessionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    issuePurchasePurposeContextReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    issueStorefrontDiscoveryProofReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    marketAffectedUseAssessmentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    marketBootstrapPolicyCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    marketBootstrapResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    marketRetirementReservationRecoveryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    marketSubjectRestrictionsCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    migrateCounterpartyPriceGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    migrateCustomerPriceGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    migrateCustomerProfileIcoActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    migrateOrganizationCustomerProfileIcoActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    openProfileReconciliationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    orderCommitmentApprovalEvidenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    orderServiceApprovalEvidenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    organizationCustomerProfileIcoMigrationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    organizationCustomerProfileIcoReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentTermAffectedUseAssessmentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentTermPolicyCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentTermsResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    portalAccessSubjectsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    portalAuthIssuanceSourceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    portalAuthProtectedReleaseReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    portalCounterpartySubjectsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    preparePurchaseProposalBasisActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    pricingPurchaseContextVerificationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    privacyMeasureExecutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    privacyRetentionObligationsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    profileReconciliationReadReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    publicMinimumQuantityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    purchaseCurrencyPolicyCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    purchaseCurrencyResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    purchaseCustomerGroupMembershipSetReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    purchaseLimitEvaluationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    purchaseLimitPolicyReadReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    purchasePriceGroupResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    purchaseProposalBasisReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    purchasePurposePurchasingContextReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    purchasingContextResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    reactivateCustomerGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reactivateCustomerProfileActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordAddressBookReconciliationDecisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordPortalEnrollmentOutcomeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recoverRetailPortalProfileBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    relayCounterpartyInvitationCommunicationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    relayPortalAuthCommunicationRequestActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeCounterpartyPriceGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeCustomerGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeCustomerPaymentTermActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeCustomerPriceGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    removeSavedAddressActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    repeatCounterpartyOrderActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    repeatOrderPreparationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    repeatRetailOrderActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reroutePurchaseApprovalRequestActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    resendCounterpartyAccessInvitationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reserveMarketRetirementActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    reservePaymentTermRetirementActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    resolveProfileReconciliationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retailAccessDecisionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    retailConsentBindingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    retailOrderHistoryDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    retailOrderHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    retailPortalPermissionStatesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    retailPortalProfileBindingReadReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    retailPrincipalResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    retailPurchasingSubjectCurrentV1ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    retireReconciliationRetailBindingsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    revalidateOrderPurchaseApprovalActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    revalidatePurchaseApprovalActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    revokeCounterpartyAccessInvitationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    revokeCounterpartyCommerceAccessActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    revokeGuestSessionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    revokeRetailPortalPermissionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    revokeRetailPortalProfileBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    savedAddressDefaultsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    savedAddressDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    savedAddressListReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    savedAddressSourceBindingsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    savedAddressSourceReceiptReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    setCustomerProfileNoteActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setDefaultBillingAddressActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setDefaultDeliveryDestinationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    signedInStorefrontDiscoveryContextReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sourceProfileSubjectReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    startCustomerImpersonationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    startPortalEnrollmentActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    storefrontPurchasingContextReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    submitPurchaseApprovalRequestActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    suspendCustomerProfileActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    terminatePortalEnrollmentActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    triggerPurchaseApprovalActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    updateCustomerGroupActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    updateSavedAddressActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    verifyCurrencyEvidenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    verifyEffectiveCustomerGroupMembershipSetV1ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    verifyPaymentTermsEvidenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    verifyPurchasePurposeContextReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    verifyQuantityEvidenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    verifyRetailPurchasingSubjectCurrentV1ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    // </generated-governed-http-handler-layers>
  );
  const apiHandlersLive = Layer.mergeAll(
    commerceCustomerContextReadinessLayer.pipe(Layer.provide(apiHandlerGroupsLive)),
    apiHandlerGroupsLive,
  ).pipe(
    Layer.provide(commerceCustomerContextStaffWritersLive),
    // Every portal route that may serve a staff member's session proves the shop it comes from.
    Layer.provide(StaffServingShopLive.pipe(Layer.provide(activeApplicationCompositionLive))),
    Layer.provide(ownerTransactionRunnerLive),
    // The first build of the staff units runs for the lifetime of the handler layer; it serves no route.
    Layer.provide(staffFirstBuild ?? Layer.empty),
    // Core revalidates a presented session binding's authentication namespace before any
    // authorization runs and answers `operation_context_unavailable` when no registry is reachable,
    // so every namespace-carrying gateway assertion this vertical is handed needs the registration
    // here. A deployment that supplies its own registry alongside the redemption store overrides
    // this one, which is why the owned registration is merged first.
    Layer.provide(
      Layer.mergeAll(
        CommerceAuthenticationNamespaceRegistryLive,
        actionPrincipalVerifierLive,
        gatewayAssertionRedemption,
        // The portal enrolment routes and the `start-portal-enrollment` and
        // `claim-portal-enrollment-transition` Actions preflight on the v2 gate (D6), so the gate is
        // on every handler group's composition path. It is provided here, once, so the generated
        // Action mounts keep their exact generated shape, and over the deployment's own database
        // configuration, so a root whose deployment configures none still builds.
        handlerAccessEnforcementLive,
      ),
    ),
    // The staff Action and Reads of acting as a customer use the realm's own record of it.
    Layer.provide(portalAuthRuntimeLive),
  );
  const resolvedApiHandlersLive = apiHandlersLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        RequestSchemaProblemLive,
        compositionSourceLive,
        compositionHttpClientLive,
        commercePortalAuthPlatformCryptoLive,
        databaseIdentitiesLive,
      ),
    ),
    // The deployment configuration belongs to the whole assembly: source HTTP, admission and
    // gateway verification capture the same configuration and transport references.
    Layer.provide(gatewayVerification),
    Layer.provide(runtimeObservabilityLive),
    Layer.orDie,
  );
  const transportLive = HttpRouter.cors({
    allowedHeaders: [...commerceCustomerContextCorsAllowedHeaders],
    allowedMethods: [...commerceCustomerContextCorsAllowedMethods],
    allowedOrigins: commerceCustomerContextCorsAllowedOrigins(readShellOrigin()),
    maxAge: 600,
  });

  return assembleEffectBffRuntime({
    api: commerceCustomerContextApi,
    handlers: resolvedApiHandlersLive,
    transport: Layer.mergeAll(transportLive, requestTelemetryMiddleware).pipe(
      Layer.provideMerge(runtimeObservabilityLive),
    ),
  });
};

const assembleConfiguredApi = Fn.tupled(makeCommerceCustomerContextApiRuntime);
export const commerceCustomerContextApiRuntimeLayer = (
  ...configuration: Parameters<typeof makeCommerceCustomerContextApiRuntime>
) => Layer.sync(CommerceCustomerContextApiRuntime, () => assembleConfiguredApi(configuration));

/** Production verifies Bearer assertions against the process gateway configuration. */
const processGatewayPrincipalVerificationLive: Layer.Layer<never> = Layer.empty;

const apiRuntime: CommerceCustomerContextApiRuntimeDefinition = makeCommerceCustomerContextApiRuntime(
  productionReadRuntimeLive,
  productionActionRuntimeLive,
  configuredGatewayAssertionRedemptionLive,
  deploymentPortalAuthRuntimeLive,
  processGatewayPrincipalVerificationLive,
  DatabaseConfigLive,
  ContextAccessLive,
  commerceCustomerContextStaffFirstBuildLive,
);

export default apiRuntime;

export {
  commerceCustomerContextActionRuntime,
  commerceCustomerContextReadRuntime,
  deploymentPortalAuthRuntimeLive,
  productionActionRuntimeLive,
  productionReadRuntimeLive,
  runtimeObservabilityLive,
};
