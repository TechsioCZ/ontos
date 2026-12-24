import type { LinkedDocumentRefSchema } from '@app/core-runtime/media/linked-owner';
import {
  loadGatewayModuleBindingOf,
  admitIntegrationCredential,
  ModuleCredentialEnrolmentSourceLive,
  loadGatewayModuleBindings,
} from './auth/gateway-delegation-policy.ts';
import { PeopleSearchReadLive } from '@app/core-runtime/people/search';
import { ShellPeopleSystemSearchLive } from './modules/shell-system-search.ts';
import { requestPeopleSearchRebuild } from './people-search-rebuild.ts';
import { isClientCancellation } from './client-cancellation.ts';
import { RequestPeopleSearchRebuildHttpResponseSchema } from '../shared/core-actions/request-people-search-rebuild.ts';
import {
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
  InstalledModuleCatalogServiceLive,
} from '@app/core-runtime/modules/active-application-composition';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import { AuthenticationNamespaceRegistry } from '@app/core-runtime/auth/external-identity-admission';
import { logDelegationRefusal } from './auth/gateway-delegation-errors.ts';
import { authenticationRequestId, isValidRequestId } from './auth/observability.ts';
import { withShellGatewayReleaseDiagnostic } from './auth/gateway-release-diagnostic.ts';
import { GatewayDelegationVerificationLive } from './auth/gateway-delegation-verification.ts';
import type { GatewayIssuerConfig } from './auth/gateway-issuer-config-service.ts';
import { gatewayReleaseRefusal } from './auth/gateway-release-refusal.ts';
import type { GatewayReleaseRefusalHeaders } from './auth/gateway-release-refusal.ts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { GatewayDelegationExchangeLedgerLive } from './auth/gateway-delegation-exchanges.service.ts';
import { issueDelegatedGatewayContextAssertion } from './auth/gateway-delegation-issuer.ts';
import {
  delegationNamespaceRegistryEffect,
  delegationNamespaceRegistryOf,
  privacyDispatchOriginatorNamespaces,
} from './auth/gateway-delegation-namespaces.ts';
import { isTenantLevelAudience } from './auth/gateway-tenant-level.ts';
import { admitAssertionSubject } from './auth/gateway-assertion-evidence.ts';
import {
  acquireSymmyRouteScopeProof,
  readSymmyRouteScope,
  decideSymmyOwnerRouteAdmission,
  requireSymmyRouteWorkload,
} from './auth/gateway-symmy-route-scope.ts';
import type { SymmyRouteScopeProof } from './auth/gateway-symmy-route-scope.ts';
import { symmyProvenRoutes } from './symmy/admission-unit.ts';
import type { SymmyRouteContextRequestSchema } from '@app/symmy-integration/api/symmy-route-context';
import { GatewayOriginatorEvidenceLive } from './auth/gateway-originator-evidence.service.ts';
import { GatewayNativeRoutePolicy } from './auth/gateway-native-route-policy.ts';
import { symmyNativeRoutePolicy } from './symmy/native-evidence-policy.ts';
import { GatewayNativeEvidenceLive } from './auth/gateway-native-evidence.service.ts';
import { PlatformWorkloadKeyAdmission } from './auth/platform-workload-key-admission.ts';
import { PlatformWorkloadKeyAdmissionLive } from './auth/platform-workload-key-admission.service.ts';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import type {
  ActionCoreError,
  ActionTransportMetadata,
  ActiveApplicationCompositionServiceContract,
  ContextAccess,
  DatabaseConnectionPair,
  PrincipalManagementError,
  PrincipalResolutionError,
  OperationalScope,
  OperationalScopeRequest,
  ReadCoreError,
  TenantModuleStateService,
  TrustedPrincipalContext,
} from '@app/core-runtime';

import {
  ReadCoreErrorSchema,
  makeActionRuntimeLive,
  ActionTransportMetadataSchema,
  AgentLifecycleAuthorityLive,
  AgentProposalCommandPreparationLive,
  AgentProposalCommandAuthorizationPreflightLive,
  IdentityAdministrationDeniedAuditLive,
  makeReadRuntimeLive,
  ContextAccessLive,
  OperationalScopeResolver,
  CoreDatabasePool,
  CorePersistenceLive,
  CoreSearchProjectionStoreLive,
  DATABASE_POOLS,
  DatabaseConfig,
  DatabaseConfigLive,
  GatewayScopeGrantRegistrarLive,
  LegalEntityContext,
  LegalEntityContextLive,
  legalEntityDetailRead,
  makeTenantModuleStateService,
  makeDatabaseIdentityEnrollmentLive,
  managedPrincipalsRead,
  companyManagedPrincipalsRead,
  OutboxRepositoryLive,
  OutboxRuntimeLive,
  OAuthAuthenticationAuditLive,
  OAuthConnectionCompaniesLive,
  OAuthGrantRegistryLive,
  PrincipalResolver,
  PrincipalResolverLive,
  CoreReadReceiverBindings,
  ReadRuntime,
  ReadRuntimeLive,
  selfApiKeyBindingsRead,
  SupportRecoveryPrincipalContextResolverLive,
  TenantModuleStateServiceLive,
  ActionRuntime,
  registerSystemWorkload,
  SystemPrincipalContextResolver,
  SystemPrincipalContextResolverLive,
  assetCurrentRead,
  assetMetadataRead,
  renameDisplayFilenameAction,
  changeDocumentLinkAction,
  uploadAssetAction,
  tenantThemeRead,
  saveTenantThemeAction,
  attachTenantThemeAction,
  grantPublicUseAction,
  revokePublicUseAction,
} from '@app/core-runtime';

import { TenantThemeKitLive } from '@app/core-runtime/themes/kit';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  ActionPermissionLive,
  ActionAuthorityLive,
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import {
  API_KEY_GATEWAY_CONTEXT_HEADER,
  GATEWAY_MODULE_NOT_INSTALLED_TYPE,
  GatewayContextResponseSchema,
  GatewayPrivacyDispatchSubjectSchema,
} from '@app/shared-contracts';
import type { ApiKeyGatewayContextRequest, GatewayContextProblem, GatewayRefusalReason } from '@app/shared-contracts';
import {
  AccessDecisionGate,
  SubjectAccessInspectionLive,
  SubjectInspectionIdentitySourceLive,
  withAdmissionReads,
} from '@app/core-runtime/access/enforcement';

import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { runEffectRequest } from '@modern-js/bff-effect/effect-client';
import { Cookies, HttpApiBuilder, HttpEffect, HttpServerResponse, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import {
  Cause,
  Context,
  Clock,
  DateTime,
  Effect,
  Exit,
  Fiber,
  ManagedRuntime,
  Match,
  Option,
  pipe,
  Predicate,
  Random,
  Redacted,
  Ref,
  References,
  Result,
  Schema,
  Stream,
  Tracer,
  Logger,
} from 'effect';
import type { Types } from 'effect';
import { FetchHttpClient, HttpClient, HttpRouter, HttpServerRequest, UrlParams } from 'effect/http';
import { authenticationQueryRedactions } from '@app/shared-contracts/credential-url';
import { sha256 } from '@noble/hashes/sha2.js';
import { Hex } from 'effect/encoding';
import { Reactivity } from 'effect/reactivity';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from './database-identity-enrollment.ts';
import { flow } from 'effect/Function';
import { SecureRandom } from 'effect/crypto';
import {
  TrustedCompanyPrincipalContextSchema,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime/actions/principal-context';
import { hasPublicMediaSignature, PUBLIC_MEDIA_MIME_TYPES } from '@app/core-runtime/media/public-use-contract';
import { UploadAssetPayloadSchema } from '@app/core-runtime/media/upload-contract';
import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import {
  assetByteSourceRead,
  assetDownloadRead,
  checkConfirmedBytes,
  confirmAssetAction,
  confirmAssetRequest,
  confirmReservedUpload,
  disposalAttemptKey,
  disposeMediaContent,
  downloadResponseHeaders,
  ingestMediaBytes,
  integrityRecordRequest,
  isMediaFailure,
  loadS3ObjectStorageConfig,
  isCallersReservation,
  logMediaRecovery,
  makeS3ObjectStorage,
  mediaAssetNotFound,
  mediaDigestStepTimeoutLayer,
  mediaRestoreHoldLayer,
  MediaByteSource,
  MediaDownloadSource,
  MediaIntegrityRecorder,
  mediaRecoveryRef,
  mediaUnavailable,
  ObjectStorage,
  parseContentLength,
  ProvenMediaDisposalFinding,
  ProvenMediaIntegrityFinding,
  recordAssetDisposalOutcomeAction,
  recordAssetIntegrityFailureAction,
  requestAssetDisposalAction,
  StoredMediaObjectVerification,
  streamConfirmedBytes,
  unconfiguredObjectStorage,
  uploadResponseHeaders,
} from '@app/core-runtime/media/edge';
import type { MediaByteSourceOffer, MediaFailure, MediaVerifiableAssetOffer } from '@app/core-runtime/media/edge';
import type { ConfirmAssetResult } from '../shared/core-actions/confirm-asset.ts';
import { AccessChangesCommandsLive } from '@app/core-runtime/access/changes/commands';
import { AccessProjectionCompiler } from '@app/core-runtime/access/intent/projection-compiler';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '@app/core-runtime/access/compiler/spice-db-compiler';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { AccessChangesStoreLive } from '@app/core-runtime/access/changes/persistence/drizzle-store';
import { AgentConnectionStoreLive } from '@app/core-runtime/access/intent/agent-connections';
import { AccessMembershipStoreLive } from '@app/core-runtime/access/intent/memberships';
import { AccessProjectionWriterLive } from '@app/core-runtime/access/intent/projection-writer';
import { AccessWriteJournalStoreLive } from '@app/core-runtime/access/lifecycle/persistence/journal-store';
import { ApprovalStoreLive } from '@app/core-runtime/access/approvals/drizzle-store';
import { FrozenCommandsLive } from '@app/core-runtime/access/approvals/frozen-command-drizzle-store';
import { AccessApprovalsInboxLive } from '@app/core-runtime/access/approvals/inbox';
import { AccessPeopleDirectoryLive } from '@app/core-runtime/access/intent/people-directory';
import { AccessPeopleStoreLive } from '@app/core-runtime/access/intent/people-store';
import { AccessTeamStoreLive } from '@app/core-runtime/access/intent/teams';
import { AccessPeopleCommandsLive } from '@app/core-runtime/access/lifecycle/people-service';
import { AccessApprovalsLive, accessApprovalActionsLayer } from './access-admin/approvals-live.ts';
import { ApprovalOwnerTransportLive } from './access-admin/approval-owner-transport.ts';
import { ApprovalOwnerModuleTransportLive } from './access-admin/approval-owner-module-transport.ts';
import { ApprovalOwnerIdentity, requireApprovalOwnerIdentity } from './access-admin/approval-owner-identity.ts';
import { approvalOwnerRefused, approvalOwnerUnavailable } from './access-admin/approval-owner-errors.ts';
import {
  AccessApprovalsBffLive,
  accessAdminApprovalsGroupLive,
  accessApprovalsDeclarations,
} from './access-admin/approvals.ts';
import { AccessAdminClock } from './access-admin/clock.ts';
import {
  AccessChangesBff,
  AccessChangesBffLive,
  AccessChangesWritesProvenLive,
  accessChangesDeclarations,
} from './access-admin/changes.ts';
import {
  AccessExplainBffWithMembershipsLive,
  accessAdminExplainGroupLive,
  accessExplainDeclarations,
} from './access-admin/explain.ts';
import { AccessPagesBffLive, accessAdminNavigationGroupLive } from './access-admin/pages.ts';
import { AccessPeopleBffLive, accessAdminPeopleGroupLive, accessPeopleDeclarations } from './access-admin/people.ts';
import { AccessAdminRolesBffLive, accessAdminRolesGroupLive, accessRolesDeclarations } from './access-admin/roles.ts';
import {
  AccessAdminSession,
  accessAdminAuthenticationRequiredProblem,
  accessAdminForbiddenProblem,
  accessAdminInternalProblem,
  accessAdminUnavailableProblem,
  accessAdminUnprocessableProblem,
} from './access-admin/session.ts';
import { AccessPeopleWritesProvenLive } from './access-admin/people-write-gate.ts';
import { ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
import { dispatchModuleApiRequest } from '../src/module-api/transport.ts';
import { withRoundTripLog } from './mcp/describe-timing.ts';
import { mcpRequestIdentityMiddleware } from './mcp/request-identity.ts';
import { McpEndpointTransportLive } from './mcp/transport.ts';
import { ShellTransportLive } from './shell-transport.ts';
import { LiveChangeHubLive } from './live-changes/hub.ts';
import { LiveChangeTailLive } from './live-changes/listener.ts';
import { LiveScopeResolver, SHELL_APP } from './live-changes/live-scope.ts';
import type { LiveScope } from './live-changes/live-scope.ts';
import { LiveScopeUnavailable } from './live-changes/live-scope-unavailable.ts';
import { LiveChangesRouteLive } from './live-changes/transport.ts';
import { dispatchEmailBatch } from '@app/email-dispatch/dispatcher';
import { listDeliveries } from '@app/email-dispatch/deliveries';

import { EmailRequestDatabaseLive } from './email/request-database.ts';
import { EmailDeliveryRequests, ShellEmailReceiptHandlersLive } from './email/transport.ts';
import type { EmailDeliveryQuery } from './email/transport.ts';
import { DocumentHomeCorrelationId, resolveDocumentHome } from './modules/shell-document-home.ts';
import {
  admitSymmyCaller,
  SymmyHostMount,
  SymmyHostMountLive,
  SymmyIngress,
  SymmyIngressHandlersLive,
  SymmyIngressSchemaErrorLive,
  SymmyIngressTransportLive,
} from './symmy/transport.ts';
import { SymmyDocsLive } from './symmy/docs.ts';
import { symmyUnavailableProblem } from './symmy/contract.ts';
import { SymmyAdmittedCaller } from './symmy/admitted-caller.ts';
import { SymmyAuthentication } from './symmy/authentication.ts';
import { SymmyDefectBoundary, symmyInternalProblem, symmyRouteNotFoundProblem } from './symmy/defect-boundary.ts';
import {
  PaymentGatewayHostMountLive,
  PaymentGatewayRelay,
  PaymentGatewayRelayTransportLive,
  PaymentNotificationHandlersLive,
  PaymentReconciliationHandlersLive,
} from './payment-gateway/transport.ts';
import { paymentRouteRefused } from './payment-gateway/contract.ts';
import type { PaymentRouteAuthorizationInput, PaymentRouteRefused } from './payment-gateway/contract.ts';
import {
  describePaymentGatewayDefect,
  PaymentGatewayDefectSeam,
  PaymentNotificationBoundaryLive,
  PaymentReconciliationBoundaryLive,
} from './payment-gateway/defect-boundary.ts';
import {
  forwardPaymentOwnerRelease,
  resolvePaymentOwnerReleaseBase,
} from './payment-gateway/owner-release-transport.ts';
import { acquirePaymentRouteScopeProof, issuePaymentRouteScopeAssertion } from './auth/gateway-payment-route-scope.ts';
import { SymmyGovernedDispatch, SymmyGovernedDispatchLive } from './symmy/governed-dispatch.ts';
import { symmyOwnerReleaseFetchLive } from './symmy/owner-release-transport.ts';
import { SymmyMerchandiseCopyLive } from './symmy/merchandise-copy.ts';

import { ShellAuthenticationApi } from '../shared/api.ts';
import {
  ApiKeyIssueResponseSchema,
  ManagedApiKeyIssueResponseSchema,
  ApiKeyLifecycleResponseSchema,
  AvailableLegalEntitiesResponseSchema,
  AvailableTenantsResponseSchema,
  CurrentSessionSchema,
  ConfigureDemoCompaniesResponseSchema,
  DemoAccountCapabilitySchema,
  ManagedApiKeyListResponseSchema,
  MediaAttachmentResponseSchema,
  PrincipalMutationResponseSchema,
  ResolvedModuleTargetSchema,
  ResolvedModuleTargetsSchema,
  SelfApiKeyListResponseSchema,
  ShellCompositionSchema,
  ShellDocumentContextSchema,
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
  ShellResourceResponseSchema,
  SignInResponseSchema,
  SupportImpersonationResponseSchema,
  SwitchLegalEntityResponseSchema,
  SwitchTenantResponseSchema,
  SwitchToTenantContextResponseSchema,
  SystemWorkloadEnrollmentResponseSchema,
  RegisterIntegrationWorkloadsResponseSchema,
} from '../shared/browser-api.ts';
import { ConnectorPartnerKindSchema } from '@app/shared-contracts/integrations/connector-partners';
import { moduleTargetSourceHints } from '../shared/module-target-diagnostics.ts';
import { moduleTargetLogAnnotations } from './modules/module-target-log.ts';
import type {
  AuthenticationInternalProblem,
  AuthenticationProblem,
  AvailableTenantsProblem,
  IdentityProblem,
  LegalEntityAccessForbiddenProblem,
  MediaUploadProblem,
  LegalEntityProblem,
  ShellAuthenticationRequiredProblem,
  ShellCapabilityUnavailableProblem,
  ShellInternalProblem,
  ShellDocumentContextRequest,
  ShellDocumentTarget,
  ModuleTargetSelector,
  ResolvedModuleTarget,
  ResolveModuleTargetPayload,
  ResolveModuleTargetsPayload,
  MediaActionProblem,
  ShellContentErasedProblem,
  ShellLengthRequiredProblem,
  ShellInvalidRequestProblem,
  ShellPolicyConflictProblem,
  ShellPolicyUnprocessableProblem,
  ShellPreconditionRequiredProblem,
  ShellRateLimitedProblem,
  ShellSearchRestartRequiredProblem,
  ShellSelectionRequiredProblem,
  ShellReloadRequiredProblem,
  ShellTargetForbiddenProblem,
  ShellTargetNotFoundProblem,
  SwitchTenantProblem,
  TenantAccessForbiddenProblem,
  TenantAuthenticationRequiredProblem,
  TenantCapabilityUnavailableProblem,
  TenantInternalProblem,
} from '../shared/browser-api.ts';
import { ApiKeyService, ApiKeyServiceLive } from './auth/api-key-service.ts';
import { decodeApiKeyGatewayReadRequest } from './auth/api-key-gateway-read-transport.ts';
import { invitePeoplePerson, listPeople, setPeopleCompanyMembership } from './auth/people-administration.ts';
import {
  InvitePeopleResponseSchema,
  PeopleListResponseSchema,
  SetPeopleCompanyMembershipResponseSchema,
} from '../shared/people-api.ts';
// @ontos-codesmith-core-read-server-imports:start

// @ontos-core-read legal-entity-detail
// legalEntityDetailRead uses the canonical @app/core-runtime import

// @ontos-core-read asset-metadata
// assetMetadataRead uses the canonical @app/core-runtime import

// @ontos-core-read tenant-theme
// tenantThemeRead uses the canonical @app/core-runtime import
// @ontos-codesmith-core-read-server-imports:end

// @ontos-codesmith-core-action-server-imports:start

// @ontos-core-action rename-display-filename
// renameDisplayFilenameAction is imported once by the host root

// @ontos-core-action confirm-asset
// confirmAssetAction is imported once by the host root

// @ontos-core-action upload-asset
// uploadAssetAction is imported once by the host root

// @ontos-core-action save-tenant-theme
// saveTenantThemeAction is imported once by the host root

// @ontos-core-action attach-tenant-theme
// attachTenantThemeAction is imported once by the host root

// @ontos-core-action grant-public-use
// grantPublicUseAction is imported once by the host root

// @ontos-core-action revoke-public-use
// revokePublicUseAction is imported once by the host root
// @ontos-codesmith-core-action-server-imports:end
import type { ApiKeyProviderError } from './auth/api-key-service.ts';
import { StaffAuthenticationNamespaceRegistryLive } from './auth/authentication-namespace-registry.ts';
import { AuthConfig, AuthConfigLive } from './auth/config.ts';
import { OAuthFlowLive } from './auth/db/oauth-flow-live.ts';
import { oauthConnectGroupLive } from './oauth-connections/connect-http.ts';
import {
  ExternalIdentityProviderContextAccessLive,
  ExternalIdentityProviderDeploymentLive,
} from './auth/external-identity-provider-deployment.ts';
import type { AuthenticationRuntimeError, StaffSignInThrottled, SwitchTenantRuntimeError } from './auth/errors.ts';
import {
  GatewayIssuer,
  GatewayIssuerLive,
  ShellCryptoLive,
  gatewayIssuerFailureClass,
  gatewayIssuerRefusalReason,
  issueGatewayContextAssertion,
  issueSymmyGatewayContextAssertion,
  issueSymmyRouteScopeAssertion,
} from './auth/gateway-issuer.ts';
import {
  externalIdentityGroupLive,
  externalIdentityWorkloadAuthorizationLive,
} from './auth/external-identity/index.ts';
import { ExternalIdentityNotInstalledLive, SessionSubjectInstallation } from './auth/external-identity-runtime.ts';
import type { ExternalIdentityDeploymentLayer } from './auth/external-identity-runtime.ts';
import type { GatewayIssuerError } from './auth/gateway-issuer.ts';
import { GatewayTimings, observeGatewayPhase } from './auth/gateway-timing.ts';
import { NoServerTimingLive } from './no-server-timing.ts';
import { preserveSystemPrincipalContextTrust } from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  connectedAppsAdministration,
  peopleAdministrationDecision,
  tenantReleaseHintAdmitted,
} from './auth/administration-access.ts';
import { peopleAdministrationCapability } from './auth/demo-accounts.ts';
import { rebrandRentalDemoAccounts } from './auth/rental-demo-brand-runtime-infrastructure.ts';
import { listAgentEntities, manageAgentEntity } from './auth/agent-entities.ts';
import { IdentityLifecycle, IdentityLifecycleLive } from './auth/identity-lifecycle.ts';
import { ManagedApiKeyTargetEligibilityLive } from '@app/core-runtime/auth/managed-api-key-eligibility';
import type { IdentityLifecycleError } from './auth/identity-lifecycle.ts';
import {
  SupportImpersonationCorrelationId,
  SupportImpersonationService,
  SupportImpersonationServiceLive,
} from './auth/impersonation-service.ts';
import type { SupportImpersonationError } from './auth/impersonation-service.ts';
import type { LegalEntitySelectionForbiddenError } from './auth/legal-entity-selection.ts';
import { canSelectTenantContext, validateAuthorizedLegalEntity } from './auth/legal-entity-selection.ts';
import {
  AuthPersistenceLive,
  AuthPersistenceFromConfigLive,
  BetterAuthNativeAdapterLive,
  BetterAuthPersonInvitationIdentityProviderLive,
} from './auth/runtime-infrastructure.ts';
import { BetterAuthFrameworkLive } from './auth/better-auth-framework.ts';
import { BetterAuthRuntimeLive } from './auth/better-auth-runtime.ts';

import { AuthenticationService, AuthenticationServiceLive } from './auth/service.ts';
import { OAuthEndpointGuardsLive } from './auth/oauth-server/endpoint-guards.ts';
import { OAuthAccessTokensLive } from './mcp/connection.ts';
import { forwardOAuthRequest } from './auth/oauth-server/forward.ts';
import { oauthNotFoundResponse } from './auth/oauth-server/policy.ts';
import type { ShellContextResult } from './auth/service.ts';
import type { AgentPlatformCaller } from './agent-platform/caller.ts';
import { decideAgentItems, revertAgentBatch } from './agent-platform/service-decide.ts';
import {
  listOwnAgentBatches,
  loadAgentActivity,
  loadAgentQueue,
  submitAgentProposals,
} from './agent-platform/service-queue.ts';
import { loadOwnerPage, withOptionalOwnerPage } from './modules/module-document.ts';
import { ShellInstalledModuleCatalog, ShellInstalledModuleCatalogLive } from './modules/installed-module-catalog.ts';
import type {
  ShellInstalledCatalog,
  InstalledModuleCatalogUnavailableError,
} from './modules/installed-module-catalog.ts';
import { InstalledOutboxMatcherLive } from './modules/installed-outbox-matcher.ts';
import { logRequestServicesFailure } from './request-service-diagnostics.ts';
import { ShellAuthenticationApiRuntimeConfiguration } from './shell-authentication-api-runtime-configuration.ts';
import { ShellCompositionFactoryLive } from './modules/shell-composition.ts';
import { OntosSearchRequestRejected } from './ontos-search/contracts.ts';
import { withRecordDestinations } from './modules/shell-record-pages.ts';
import { OntosSearchCorpusLive, OntosSearchFactoryLive } from './ontos-search/service.ts';
import { CapturedShellCompositionCatalog, narrowToCapturedRelease } from './modules/captured-shell-catalog.ts';
import { ShellGovernedReadDefinitions } from './modules/shell-governed-read-definitions.ts';
import { GatewayPrincipalVerifierLive } from '@app/gateway-principal-verifier/server';
import { makeGovernedReadHttpHandler } from '@app/core-runtime/http/governed-read';
import { SHELL_HOST_APP_ID } from '@app/core-runtime/sdk/core';
import {
  authenticateHostedOperation,
  coreHostedReadReceiverBindings,
  hostedOperationProblems,
} from './core-hosted-operations.ts';
import { publicMediaGroupLive } from './public-media-server.ts';
import { ShellGatewayAssertionRedemptionLive } from './auth/gateway-assertion-redemption.service.ts';
import {
  StorefrontAdmissionRequest,
  StorefrontClientAdmission,
  storefrontRequestShare,
  storefrontSearchReadShare,
} from './auth/storefront-client/admission.ts';
import { StorefrontClientAdmissionLive } from './auth/storefront-client/admission.service.ts';
import { StorefrontClientRegistryBinding, readRegistryBinding } from './auth/storefront-client/registry-binding.ts';
import { forwardStorefrontRegistryRelease } from './auth/storefront-client/registry-release-transport.ts';
import { StorefrontClientTokenThrottleLive } from './auth/storefront-client/limits.ts';
import { failTokenRefusal, unavailableTokenProblem } from './auth/storefront-client/problems.ts';
import { issueStorefrontClientToken } from './auth/storefront-client/token.ts';
import {
  requireStorefrontClientTokenLimits,
  storefrontClientTokenBoundaryLayer,
  storefrontClientTokenRequestSource,
} from './auth/storefront-client/transport.ts';
import {
  ShellGovernedReads,
  createShellGovernedReadsLayer,
  createShellGovernedReadDefinitionsLayer,
} from './modules/shell-governed-reads.ts';
import type { ShellScopedModuleStateFactory } from './modules/shell-governed-reads.ts';
import { OAuthConnectionHooksLive } from './oauth-connections/better-auth-hooks.ts';
import { OAuthEndpointGuardDataLive, OAuthGrantOwnersLive } from './oauth-connections/grant-store.ts';
import { OAuthCredentialsLive } from './auth/db/oauth-credentials-live.ts';
import {
  StaffAccountDirectoryLive,
  BetterAuthStaffRoleTemplateAccountProviderLive,
} from './auth/db/staff-account-directory-live.ts';
import { AgentProposalQueueModuleReviewLive } from './agent-platform/module-review.ts';
import { AgentActionRequestIdentity } from './auth/agent-action-request-identity.ts';
import { AgentReadRequestIdentity } from './auth/agent-request-identity.ts';
import { CompanyDirectoryLive } from './oauth-connections-admin/company-directory-live.ts';
import { CompanyDirectory } from './oauth-connections-admin/company-directory.ts';
import { mcpResourceUrl } from './oauth-connections-admin/config.ts';
import { isSameOriginRequest } from './oauth-connections/request-origin.ts';
import { loadOAuthServerConfig } from './oauth-connections/server-config.ts';
import { GrantAdminLive } from './oauth-connections-admin/grant-port-live.ts';
import { GrantAdmin } from './oauth-connections-admin/ports.ts';
import {
  listForAdmin,
  listMine,
  replaceAgentOperators,
  revokeConnection,
  updateConnection,
} from './oauth-connections-admin/handlers.ts';
import type {
  ConnectionsAdminDeps,
  ConnectionsAdminError,
  ConnectionsCaller,
} from './oauth-connections-admin/ports.ts';
import {
  attachShellMedia,
  ShellProviderUnavailableError,
  ShellResourceServicesFactoryLive,
} from './modules/shell-resources.ts';
import type {
  ShellMediaAttachmentResolution,
  ShellProviderAssertionIssuer,
  ShellResourceGateways,
} from './modules/shell-resources.ts';
import { moduleSearchProviderGateway } from './modules/shell-search-provider-gateway.ts';
import { ownerRecordGateway } from './modules/owner-record-gateway.ts';

const RequestHeadersSchema = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Undefined]));
type RequestHeaders = Schema.Schema.Type<typeof RequestHeadersSchema>;
interface RequestWithHeaders {
  readonly headers: RequestHeaders;
}
type LogAnnotation = boolean | number | string;

interface SanitizedCause {
  readonly reasons: readonly Cause.Reason<unknown>['_tag'][];
}

const headerValue = (headers: RequestHeaders, name: string): string | undefined => headers[name];

const correlationFromRequest = (request: RequestWithHeaders): string =>
  headerValue(request.headers, 'x-correlation-id') ?? 'missing';

/**
 * The storefront request a delegated exchange names, as the edge sends it (`STOREFRONT_REQUEST_HEADER` of
 * `@app/shared-contracts/storefront-request`; this composition root takes no value import beyond its reviewed ones).
 */
const STOREFRONT_REQUEST_HEADER = 'x-ontos-storefront-request';
/** `STOREFRONT_SEARCH_READ_HEADER` and its one value, of the same module. */
const STOREFRONT_SEARCH_READ_HEADER = 'x-ontos-storefront-search-read';
const STOREFRONT_SEARCH_READ = 'search';
const generatedRequestIdentifier = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The edge states that the exchange serves a read-only storefront search (`STOREFRONT_SEARCH_READ_HEADER`). */
const storefrontSearchReadOf = (request: RequestWithHeaders): boolean =>
  headerValue(request.headers, STOREFRONT_SEARCH_READ_HEADER) === STOREFRONT_SEARCH_READ;

/** The storefront request an edge exchange names (`STOREFRONT_REQUEST_HEADER`), when it names a generated one. */
const storefrontRequestOf = (request: RequestWithHeaders): Option.Option<string> =>
  Option.filter(Option.fromNullishOr(headerValue(request.headers, STOREFRONT_REQUEST_HEADER)), (value) =>
    generatedRequestIdentifier.test(value),
  );

const requestLogAnnotations = (
  request: RequestWithHeaders,
  annotations: Readonly<Record<string, LogAnnotation>> = {},
) => ({ ...annotations, correlationId: correlationFromRequest(request) });

const recoverUnexpectedDefect =
  <Failure, FailureRequirements>(
    request: RequestWithHeaders,
    message: string,
    fail: () => Effect.Effect<never, Failure, FailureRequirements>,
    describeCause: (cause: Cause.Cause<unknown>) => Cause.Cause<unknown> | SanitizedCause = (cause) => cause,
  ) =>
  <Value, Error, Requirements>(
    effect: Effect.Effect<Value, Error, Requirements>,
  ): Effect.Effect<Value, Error | Failure, Requirements | FailureRequirements> =>
    Effect.exit(effect).pipe(
      Effect.flatMap((exit): Effect.Effect<Value, Error | Failure, FailureRequirements> => {
        if (Exit.isSuccess(exit)) {
          return Effect.succeed(exit.value);
        }
        if (isClientCancellation(exit.cause)) {
          return Effect.annotateLogs(
            Effect.logInfo('request cancelled by the client', { route: message }),
            requestLogAnnotations(request),
          ).pipe(Effect.andThen(Effect.failCause(exit.cause)));
        }
        return exit.cause.reasons.some(Cause.isDieReason)
          ? Effect.annotateLogs(
              Effect.logError(message, describeCause(exit.cause)),
              requestLogAnnotations(request),
            ).pipe(Effect.andThen(fail()))
          : Effect.failCause(exit.cause);
      }),
    );

const problemDetails = <Tag extends string, Status extends number>(
  tag: Tag,
  detail: string,
  status: Status,
  title: string,
  type: string,
) => ({ _tag: tag, detail, status, title, type });

const extendedProblemDetails = <
  Tag extends string,
  Status extends number,
  Extension extends Readonly<Record<string, boolean | number | string | undefined>>,
>(
  tag: Tag,
  detail: string,
  status: Status,
  title: string,
  type: string,
  extension: Extension,
) => ({ _tag: tag, detail, ...extension, status, title, type });

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

const decodeResponse = <ResponseSchema extends Schema.Constraint, EncodedResponse extends object, Failure>(
  schema: ResponseSchema,
  encoded: EncodedResponse,
  failure: (schemaError: Schema.SchemaError) => Failure,
) => Schema.decodeUnknownEffect(schema)(encoded).pipe(Effect.mapError(failure));

const requestHeaders = (headers: RequestHeaders): Headers => {
  const result = new Headers();

  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) {
      result.append(name, value);
    }
  }

  return result;
};

const forwardSetCookieHeaders = (headers: readonly string[]) =>
  headers.length === 0
    ? Effect.void
    : HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(response.pipe(HttpServerResponse.mergeCookies(Cookies.fromSetCookie(headers)))),
      );

const bearerChallenge = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeader(response, 'www-authenticate', 'Bearer realm="ontos-gateway", error="invalid_token"'),
  ),
);
const apiKeyChallenge = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, 'www-authenticate', 'ApiKey realm="ontos-gateway"')),
);
export const noStoreResponse = (response: Parameters<typeof HttpServerResponse.setHeader>[0]) =>
  HttpServerResponse.setHeader(response, 'cache-control', 'no-store');
const noStore = HttpEffect.appendPreResponseHandler((_request, response) => Effect.succeed(noStoreResponse(response)));

/** Register on the live HTTP request before API decoding and captured handler services, including problem responses. */
const shellSearchResponseCacheControl = Effect.fn('Shell.searchResponseCacheControl')(
  function* searchResponseCacheControl(
    response: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method === 'POST' && new URL(request.url, 'http://localhost').pathname === '/shell/search') {
      yield* noStore;
    }
    return yield* response;
  },
);
export const makeShellSearchNoStoreLayer = () =>
  HttpRouter.middleware(shellSearchResponseCacheControl, { global: true });

const failGatewayProblem = <Failure extends GatewayContextProblem>(gatewayProblem: Failure) =>
  (Predicate.isTagged(gatewayProblem, 'GatewayAuthenticationRequiredProblem') ? bearerChallenge : Effect.void).pipe(
    Effect.andThen(Effect.fail(gatewayProblem)),
  );
const failApiKeyGatewayProblem = <Failure extends GatewayContextProblem>(gatewayProblem: Failure) =>
  (Predicate.isTagged(gatewayProblem, 'GatewayAuthenticationRequiredProblem') ? apiKeyChallenge : Effect.void).pipe(
    Effect.andThen(Effect.fail(gatewayProblem)),
  );

const hasCompanyScope = Schema.is(TrustedCompanyPrincipalContextSchema);

const failIdentityProblem = <Problem extends MediaActionProblem>(problem: Problem) =>
  (Predicate.isTagged(problem, 'ShellAuthenticationRequiredProblem') ? bearerChallenge : Effect.void).pipe(
    Effect.andThen(Effect.fail(problem)),
  );
type GatewayProblem<Tag extends GatewayContextProblem['_tag']> = Extract<GatewayContextProblem, { readonly _tag: Tag }>;
type IdentityRuntimeError =
  | ActionCoreError
  | ApiKeyProviderError
  | AuthenticationRuntimeError
  | IdentityLifecycleError
  | PrincipalManagementError
  | PrincipalResolutionError
  | ReadCoreError
  | SupportImpersonationError;
type IdentityActionPolicyStatuses = Readonly<Record<string, 403 | 409 | 422>>;
type IdentityActionPolicyDenied = Extract<IdentityRuntimeError, { readonly _tag: 'ActionPolicyDenied' }>;
type IdentityApiKeyRateLimited = Extract<IdentityRuntimeError, { readonly _tag: 'ApiKeyRateLimitedError' }>;
type IdentityReadPolicyDenied = Extract<IdentityRuntimeError, { readonly _tag: 'ReadPolicyDenied' }>;

const gatewayAuthenticationRequiredProblem = (): GatewayProblem<'GatewayAuthenticationRequiredProblem'> =>
  problemDetails(
    'GatewayAuthenticationRequiredProblem',
    'A valid Shell session is required.',
    401,
    'Gateway authentication required',
    'https://ontos.dev/problems/gateway-authentication-required',
  );

const gatewayInternalProblem = (): GatewayProblem<'GatewayInternalProblem'> =>
  problemDetails(
    'GatewayInternalProblem',
    'Gateway authentication could not complete.',
    500,
    'Gateway authentication failed',
    'https://ontos.dev/problems/gateway-internal',
  );
const gatewayForbiddenProblem = (): GatewayProblem<'GatewayForbiddenProblem'> =>
  problemDetails(
    'GatewayForbiddenProblem',
    'The authenticated principal cannot use the requested gateway context.',
    403,
    'Gateway context forbidden',
    'https://ontos.dev/problems/gateway-forbidden',
  );
/** A refused module call whose module is not installed for the tenant: a 403 that says exactly that (`type`). */
const gatewayModuleNotInstalledProblem = (): GatewayProblem<'GatewayForbiddenProblem'> =>
  problemDetails(
    'GatewayForbiddenProblem',
    'The module the call is for is not installed for the tenant.',
    403,
    'Module not installed',
    GATEWAY_MODULE_NOT_INSTALLED_TYPE,
  );
const gatewayRateLimitedProblem = (retryAfterSeconds: number): GatewayProblem<'GatewayRateLimitedProblem'> =>
  extendedProblemDetails(
    'GatewayRateLimitedProblem',
    'The API key rate limit was exceeded.',
    429,
    'Gateway rate limited',
    'https://ontos.dev/problems/gateway-rate-limited',
    { retryAfterSeconds },
  );

const gatewayAuthenticationUnavailableProblem = (): GatewayProblem<'GatewayUnavailableProblem'> =>
  extendedProblemDetails(
    'GatewayUnavailableProblem',
    'Gateway authentication is temporarily unavailable. Please retry.',
    503,
    'Gateway unavailable',
    'https://ontos.dev/problems/gateway-unavailable',
    { retryable: true as const },
  );

/** The same problem, naming the step that refused it; a delegated call's caller logs that code. */
const withRefusalReason = <Problem extends GatewayContextProblem>(problem: Problem, reason: GatewayRefusalReason) => ({
  ...problem,
  reason,
});

const gatewayAuthorizationUnavailableProblem = (): GatewayProblem<'GatewayUnavailableProblem'> =>
  extendedProblemDetails(
    'GatewayUnavailableProblem',
    'Gateway authorization is temporarily unavailable. Please retry.',
    503,
    'Gateway unavailable',
    'https://ontos.dev/problems/gateway-unavailable',
    { retryable: true as const },
  );

const gatewayRateLimitedFromProviderError = (
  error: Extract<ApiKeyProviderError, { readonly _tag: 'ApiKeyRateLimitedError' }>,
) => gatewayRateLimitedProblem(error.retryAfterSeconds);

const apiKeyProviderGatewayProblem = (
  error: ApiKeyProviderError,
): GatewayProblem<'GatewayAuthenticationRequiredProblem' | 'GatewayRateLimitedProblem' | 'GatewayUnavailableProblem'> =>
  Match.value(error).pipe(
    Match.tags({
      ApiKeyCredentialInvalidError: gatewayAuthenticationRequiredProblem,
      ApiKeyProviderUnavailableError: gatewayAuthenticationUnavailableProblem,
      ApiKeyRateLimitedError: gatewayRateLimitedFromProviderError,
      ApiKeyStateInconsistentError: gatewayAuthenticationUnavailableProblem,
    }),
    Match.exhaustive,
  );

const principalResolutionGatewayProblem = (
  error: PrincipalResolutionError,
): GatewayProblem<'GatewayAuthenticationRequiredProblem' | 'GatewayForbiddenProblem' | 'GatewayUnavailableProblem'> =>
  Match.value(error).pipe(
    Match.tags({
      PrincipalBindingAmbiguousError: gatewayAuthenticationRequiredProblem,
      PrincipalBindingInactiveError: gatewayAuthenticationRequiredProblem,
      PrincipalBindingMissingError: gatewayAuthenticationRequiredProblem,
      PrincipalInactiveError: gatewayForbiddenProblem,
      PrincipalResolverUnavailableError: gatewayAuthenticationUnavailableProblem,
      TenantInactiveError: gatewayForbiddenProblem,
    }),
    Match.exhaustive,
  );

const gatewayAuthenticationProblem = (
  error: AuthenticationRuntimeError,
):
  | GatewayProblem<'GatewayAuthenticationRequiredProblem'>
  | GatewayProblem<'GatewayInternalProblem'>
  | GatewayProblem<'GatewayUnavailableProblem'> =>
  Match.value(error).pipe(
    Match.tags({
      AuthenticationInternalError: gatewayInternalProblem,
      AuthenticationUnavailableError: gatewayAuthenticationUnavailableProblem,
      InvalidCredentialsError: gatewayAuthenticationRequiredProblem,
      OntosIdentityForbiddenError: gatewayAuthenticationRequiredProblem,
    }),
    Match.exhaustive,
  );

const gatewayIssuerProblem = (
  error: GatewayIssuerError,
):
  | GatewayProblem<'GatewayAudienceInvalidProblem'>
  | GatewayProblem<'GatewayReloadRequiredProblem'>
  | GatewayProblem<'GatewayUnavailableProblem'> => {
  if (error.code === 'gateway_revision_unsupported') {
    return extendedProblemDetails(
      'GatewayReloadRequiredProblem',
      'The document release is no longer admitted. Reload to continue.',
      409,
      'Reload required',
      'https://ontos.dev/problems/gateway-reload-required',
      { reloadRequired: true as const },
    );
  }
  return error.code === 'gateway_audience_invalid'
    ? problemDetails(
        'GatewayAudienceInvalidProblem',
        'The requested audience is not an available MicroVertical.',
        400,
        'Invalid gateway audience',
        'https://ontos.dev/problems/gateway-audience-invalid',
      )
    : withRefusalReason(
        extendedProblemDetails(
          'GatewayUnavailableProblem',
          'Gateway assertion issuance is temporarily unavailable. Please retry.',
          503,
          'Gateway unavailable',
          'https://ontos.dev/problems/gateway-unavailable',
          { retryable: true as const },
        ),
        gatewayIssuerRefusalReason(error),
      );
};

const logGatewayIssuerFailure = (
  operation: 'api_key' | 'session',
  request: RequestWithHeaders,
  error: GatewayIssuerError,
) =>
  Effect.annotateLogs(
    Effect.logError('Shell gateway assertion issuance failed'),
    requestLogAnnotations(request, {
      failureCause: gatewayIssuerFailureClass(error),
      failureCode: error.code,
      failureStage: error.stage,
      operation,
    }),
  );

const authenticationInternalProblem = (): AuthenticationInternalProblem =>
  problemDetails(
    'AuthenticationInternalProblem',
    'Authentication could not complete.',
    500,
    'Authentication failed',
    'https://ontos.dev/problems/authentication-internal',
  );

const authenticationUnavailableProblem = (): AuthenticationProblem =>
  problemDetails(
    'AuthenticationUnavailableProblem',
    'Authentication is temporarily unavailable. Please retry.',
    503,
    'Authentication unavailable',
    'https://ontos.dev/problems/authentication-unavailable',
  );

const invalidCredentialsProblem = (): AuthenticationProblem =>
  problemDetails(
    'InvalidCredentialsProblem',
    'The email address or password is invalid.',
    401,
    'Invalid credentials',
    'https://ontos.dev/problems/invalid-credentials',
  );

const ontosIdentityForbiddenProblem = (): AuthenticationProblem =>
  problemDetails(
    'OntosIdentityForbiddenProblem',
    'This account is not permitted to access OntOS.',
    403,
    'OntOS identity forbidden',
    'https://ontos.dev/problems/identity-forbidden',
  );

const problem = (error: AuthenticationRuntimeError): AuthenticationProblem =>
  Match.value(error).pipe(
    Match.tags({
      AuthenticationInternalError: authenticationInternalProblem,
      AuthenticationUnavailableError: authenticationUnavailableProblem,
      InvalidCredentialsError: invalidCredentialsProblem,
      OntosIdentityForbiddenError: ontosIdentityForbiddenProblem,
    }),
    Match.exhaustive,
  );

const signInProblem = (
  error: AuthenticationRuntimeError | StaffSignInThrottled,
): AuthenticationProblem | ShellRateLimitedProblem =>
  Match.value(error).pipe(
    Match.tag('StaffSignInThrottled', ({ retryAfterSeconds }) =>
      extendedProblemDetails(
        'ShellRateLimitedProblem',
        'Too many sign-in attempts. Please try again later.',
        429,
        'Sign-in rate limited',
        'https://ontos.dev/problems/sign-in-rate-limited',
        { retryAfterSeconds },
      ),
    ),
    Match.orElse(problem),
  );

const currentAccessBlockedResponse = (session: Extract<ShellContextResult, { readonly state: 'access_blocked' }>) => ({
  identity: session.identity,
  state: 'access_blocked' as const,
});

const currentAnonymousResponse = () => ({ state: 'anonymous' as const });

const currentAuthenticatedResponse = (session: Extract<ShellContextResult, { readonly state: 'authenticated' }>) => ({
  identity: session.identity,
  state: 'authenticated' as const,
});

const currentTenantAuthenticatedResponse = (
  session: Extract<ShellContextResult, { readonly state: 'tenant_authenticated' }>,
) => ({
  availableLegalEntities: session.availableLegalEntities,
  identity: session.identity,
  state: 'tenant_authenticated' as const,
});

const currentSelectionRequiredResponse = (
  session: Extract<ShellContextResult, { readonly state: 'selection_required' }>,
) => ({
  availableLegalEntities: session.availableLegalEntities,
  identity: session.identity,
  state: 'selection_required' as const,
});

const tenantAuthenticationRequiredProblem = (): TenantAuthenticationRequiredProblem =>
  problemDetails(
    'TenantAuthenticationRequiredProblem',
    'A valid Shell session is required.',
    401,
    'Tenant session authentication required',
    'https://ontos.dev/problems/tenant-authentication-required',
  );

const tenantAccessForbiddenProblem = (): TenantAccessForbiddenProblem =>
  problemDetails(
    'TenantAccessForbiddenProblem',
    'The requested tenant is not available to this session.',
    403,
    'Tenant access forbidden',
    'https://ontos.dev/problems/tenant-access-forbidden',
  );

const tenantCapabilityUnavailableProblem = (): TenantCapabilityUnavailableProblem =>
  extendedProblemDetails(
    'TenantCapabilityUnavailableProblem',
    'Tenant context is temporarily unavailable. Please retry.',
    503,
    'Tenant context unavailable',
    'https://ontos.dev/problems/tenant-capability-unavailable',
    { retryable: true as const },
  );

const tenantInternalProblem = (): TenantInternalProblem =>
  problemDetails(
    'TenantInternalProblem',
    'Tenant context could not be loaded or changed.',
    500,
    'Tenant context failed',
    'https://ontos.dev/problems/tenant-internal',
  );

const tenantAuthenticationProblem = (error: AuthenticationRuntimeError): AvailableTenantsProblem =>
  Match.value(error).pipe(
    Match.tags({
      AuthenticationInternalError: tenantInternalProblem,
      AuthenticationUnavailableError: tenantCapabilityUnavailableProblem,
      InvalidCredentialsError: tenantAuthenticationRequiredProblem,
      OntosIdentityForbiddenError: tenantAuthenticationRequiredProblem,
    }),
    Match.exhaustive,
  );

const tenantProblem = (error: SwitchTenantRuntimeError): SwitchTenantProblem =>
  Match.value(error).pipe(
    Match.tags({
      AuthenticationInternalError: tenantInternalProblem,
      AuthenticationUnavailableError: tenantCapabilityUnavailableProblem,
      InvalidCredentialsError: tenantAuthenticationRequiredProblem,
      OntosIdentityForbiddenError: tenantAuthenticationRequiredProblem,
      TenantAccessForbiddenError: tenantAccessForbiddenProblem,
    }),
    Match.exhaustive,
  );

const legalEntityAccessForbiddenProblem = (): LegalEntityAccessForbiddenProblem =>
  problemDetails(
    'LegalEntityAccessForbiddenProblem',
    'The requested legal entity is not available to this session.',
    403,
    'Legal-entity access forbidden',
    'https://ontos.dev/problems/legal-entity-access-forbidden',
  );

const failContextProblem = <Failure extends LegalEntityProblem | SwitchTenantProblem>(failure: Failure) =>
  (Predicate.isTagged(failure, 'TenantAuthenticationRequiredProblem') ? bearerChallenge : Effect.void).pipe(
    Effect.andThen(Effect.fail(failure)),
  );

const shellAuthenticationRequiredProblem = (): ShellAuthenticationRequiredProblem =>
  problemDetails(
    'ShellAuthenticationRequiredProblem',
    'A valid Shell session is required.',
    401,
    'Shell authentication required',
    'https://ontos.dev/problems/shell-authentication-required',
  );

/** The same declared 401 for a caller that sent an API key: it never tells a machine to sign in to the Shell. */
const apiKeyAuthenticationRequiredProblem = (): ShellAuthenticationRequiredProblem =>
  problemDetails(
    'ShellAuthenticationRequiredProblem',
    'A valid API key is required.',
    401,
    'API key authentication required',
    'https://ontos.dev/problems/api-key-authentication-required',
  );

const shellCapabilityUnavailableProblem = (): ShellCapabilityUnavailableProblem =>
  extendedProblemDetails(
    'ShellCapabilityUnavailableProblem',
    'The Shell capability is temporarily unavailable. Please retry.',
    503,
    'Shell capability unavailable',
    'https://ontos.dev/problems/shell-capability-unavailable',
    { retryable: true as const },
  );

const shellInternalProblem = (): ShellInternalProblem =>
  problemDetails(
    'ShellInternalProblem',
    'The Shell request could not be completed.',
    500,
    'Shell request failed',
    'https://ontos.dev/problems/shell-internal',
  );

const shellLengthRequiredProblem = (): ShellLengthRequiredProblem =>
  problemDetails(
    'ShellLengthRequiredProblem',
    'The request must state the exact Content-Length of the file.',
    411,
    'Content length required',
    'https://ontos.dev/problems/content-length-required',
  );

const shellContentErasedProblem = (): ShellContentErasedProblem =>
  problemDetails(
    'ShellContentErasedProblem',
    'The content of this file was erased.',
    410,
    'Content erased',
    'https://ontos.dev/problems/content-erased',
  );

const shellSelectionRequiredProblem = (): ShellSelectionRequiredProblem =>
  problemDetails(
    'ShellSelectionRequiredProblem',
    'Select one legal entity before opening a module.',
    409,
    'Legal-entity selection required',
    'https://ontos.dev/problems/legal-entity-selection-required',
  );

const shellTargetForbiddenProblem = (): ShellTargetForbiddenProblem =>
  problemDetails(
    'ShellTargetForbiddenProblem',
    'The requested module is forbidden in the selected context.',
    403,
    'Module target forbidden',
    'https://ontos.dev/problems/module-target-forbidden',
  );

const shellTargetNotFoundProblem = (): ShellTargetNotFoundProblem =>
  problemDetails(
    'ShellTargetNotFoundProblem',
    'The requested module target was not found.',
    404,
    'Module target not found',
    'https://ontos.dev/problems/module-target-not-found',
  );

const shellPolicyConflictProblem = (): ShellPolicyConflictProblem =>
  problemDetails(
    'ShellPolicyConflictProblem',
    'The requested operation conflicts with a business policy.',
    409,
    'Policy conflict',
    'https://ontos.dev/problems/policy-conflict',
  );

const shellPolicyUnprocessableProblem = (): ShellPolicyUnprocessableProblem =>
  problemDetails(
    'ShellPolicyUnprocessableProblem',
    'The requested operation violates a business policy.',
    422,
    'Policy violation',
    'https://ontos.dev/problems/policy-violation',
  );

/**
 * A search continuation that is not the caller's continuation of the request under its current
 * access: a 422 the client tells apart from a refused filter and answers by restarting from the
 * first page, never a reload of the application.
 */
const shellSearchRestartRequiredProblem = (): ShellSearchRestartRequiredProblem =>
  extendedProblemDetails(
    'ShellSearchRestartRequiredProblem',
    'The search continuation no longer matches your access or the results. Restart from the first page.',
    422,
    'Search restart required',
    'https://ontos.dev/problems/search-restart-required',
    { reason: 'cursor' as const },
  );

/** A discovery request refused as asked: a stale continuation restarts; anything else is a policy refusal. */
const ontosSearchRefusalProblem = (
  refusal: OntosSearchRequestRejected,
): ShellPolicyUnprocessableProblem | ShellSearchRestartRequiredProblem =>
  refusal.code === 'cursor' ? shellSearchRestartRequiredProblem() : shellPolicyUnprocessableProblem();

const shellInvalidRequestProblem = (): ShellInvalidRequestProblem =>
  problemDetails(
    'ShellInvalidRequestProblem',
    'The identity request is invalid.',
    400,
    'Invalid identity request',
    'https://ontos.dev/problems/identity-invalid-request',
  );

const shellPreconditionRequiredProblem = (): ShellPreconditionRequiredProblem =>
  problemDetails(
    'ShellPreconditionRequiredProblem',
    'This identity operation requires an idempotency key.',
    428,
    'Identity precondition required',
    'https://ontos.dev/problems/identity-precondition-required',
  );

const shellProblemFromAuthenticationError = (
  error: AuthenticationRuntimeError,
): ShellAuthenticationRequiredProblem | ShellCapabilityUnavailableProblem | ShellInternalProblem =>
  Match.value(error).pipe(
    Match.tags({
      AuthenticationInternalError: shellInternalProblem,
      AuthenticationUnavailableError: shellCapabilityUnavailableProblem,
      InvalidCredentialsError: shellAuthenticationRequiredProblem,
      OntosIdentityForbiddenError: shellAuthenticationRequiredProblem,
    }),
    Match.exhaustive,
  );

const identityActionPolicyProblem = (
  denial: IdentityActionPolicyDenied,
  actionPolicyStatuses: IdentityActionPolicyStatuses,
): IdentityProblem => {
  const status = actionPolicyStatuses[denial.policyReasonCode];
  if (status === 403) {
    return shellTargetForbiddenProblem();
  }
  if (status === 409) {
    return shellPolicyConflictProblem();
  }
  if (status === 422) {
    return shellPolicyUnprocessableProblem();
  }
  // Current identity Actions declare no Policies. An undeclared denial is an
  // integration defect, not authorization evidence that may be guessed as 403.
  return shellCapabilityUnavailableProblem();
};

const identityApiKeyRateLimitedProblem = (
  rateLimit: Pick<IdentityApiKeyRateLimited, 'retryAfterSeconds'>,
): IdentityProblem =>
  extendedProblemDetails(
    'ShellRateLimitedProblem',
    'The credential provider rate limit was exceeded.',
    429,
    'Identity operation rate limited',
    'https://ontos.dev/problems/identity-rate-limited',
    { retryAfterSeconds: rateLimit.retryAfterSeconds ?? 60 },
  );

const identityReadPolicyProblem = (denial: IdentityReadPolicyDenied): IdentityProblem =>
  denial.httpStatus === 422 ? shellPolicyUnprocessableProblem() : shellPolicyConflictProblem();

const identityProblem = (
  error: IdentityRuntimeError,
  actionPolicyStatuses: IdentityActionPolicyStatuses = {},
): IdentityProblem => {
  const mapActionPolicyDenied = (denial: IdentityActionPolicyDenied): IdentityProblem =>
    identityActionPolicyProblem(denial, actionPolicyStatuses);

  return Match.value(error).pipe(
    Match.tags({
      ActionAlreadyCommitted: shellPolicyConflictProblem,
      ActionCollectorError: shellCapabilityUnavailableProblem,
      ActionCommitIndeterminate: shellCapabilityUnavailableProblem,
      ActionHandlerExecutionError: shellInternalProblem,
      ActionIdempotencyKeyRequired: shellPreconditionRequiredProblem,
      ActionInvocationNotFound: shellTargetNotFoundProblem,
      ActionInvocationPersistenceError: shellCapabilityUnavailableProblem,
      ActionInvocationStateError: shellPolicyConflictProblem,
      ActionPayloadValidationError: shellInvalidRequestProblem,
      ActionPermissionCheckError: shellCapabilityUnavailableProblem,
      ActionPermissionDenied: shellTargetForbiddenProblem,
      ActionPolicyDenied: mapActionPolicyDenied,
      ActionPolicyEvaluationError: shellCapabilityUnavailableProblem,
      ActionRequestHashConflict: shellPolicyConflictProblem,
      ActionResultValidationError: shellInternalProblem,
      ActionTransactionError: shellCapabilityUnavailableProblem,
      ActionTrustedContextValidationError: shellAuthenticationRequiredProblem,
      ApiKeyCredentialInvalidError: shellAuthenticationRequiredProblem,
      ApiKeyProviderUnavailableError: shellCapabilityUnavailableProblem,
      ApiKeyRateLimitedError: identityApiKeyRateLimitedProblem,
      ApiKeyStateInconsistentError: shellPolicyConflictProblem,
      AuthenticationInternalError: shellInternalProblem,
      AuthenticationUnavailableError: shellCapabilityUnavailableProblem,
      IdentityLifecycleConflictError: shellPolicyConflictProblem,
      IdentityLifecycleOperationError: shellCapabilityUnavailableProblem,
      IdentityPersistenceUnavailableError: shellCapabilityUnavailableProblem,
      IdentityTargetInvalidError: shellPolicyUnprocessableProblem,
      InvalidCredentialsError: shellAuthenticationRequiredProblem,
      ModuleStateCheckUnavailableError: shellCapabilityUnavailableProblem,
      ModuleStateDeniedError: shellTargetForbiddenProblem,
      OntosIdentityForbiddenError: shellAuthenticationRequiredProblem,
      OperationAuthenticationRequired: shellAuthenticationRequiredProblem,
      OperationContextDenied: shellTargetForbiddenProblem,
      OperationContextInvalid: shellInternalProblem,
      OperationContextUnavailable: shellCapabilityUnavailableProblem,
      PrincipalBindingAmbiguousError: shellTargetForbiddenProblem,
      PrincipalBindingInactiveError: shellTargetForbiddenProblem,
      PrincipalBindingMissingError: shellTargetForbiddenProblem,
      PrincipalInactiveError: shellTargetForbiddenProblem,
      PrincipalResolverUnavailableError: shellCapabilityUnavailableProblem,
      ReadEvidencePersistenceError: shellCapabilityUnavailableProblem,
      ReadEvidenceValidationError: shellInternalProblem,
      ReadHandlerExecutionError: shellInternalProblem,
      ReadHandlerNotFound: shellTargetNotFoundProblem,
      ReadHandlerUnavailable: shellCapabilityUnavailableProblem,
      ReadInputValidationError: shellInvalidRequestProblem,
      ReadPermissionDenied: shellTargetForbiddenProblem,
      ReadPermissionUnavailable: shellCapabilityUnavailableProblem,
      ReadPolicyDenied: identityReadPolicyProblem,
      ReadPolicyEvaluationError: shellCapabilityUnavailableProblem,
      ReadResultValidationError: shellInternalProblem,
      SupportImpersonationDeniedError: shellTargetForbiddenProblem,
      SupportImpersonationUnavailableError: shellCapabilityUnavailableProblem,
      TenantInactiveError: shellTargetForbiddenProblem,
    }),
    Match.exhaustive,
  );
};

const shellReadPolicyProblem = (denial: Extract<ReadCoreError, { readonly _tag: 'ReadPolicyDenied' }>) =>
  denial.httpStatus === 409 ? shellPolicyConflictProblem() : shellPolicyUnprocessableProblem();

const shellReadProblem = (
  error: ReadCoreError,
):
  | ShellAuthenticationRequiredProblem
  | ShellCapabilityUnavailableProblem
  | ShellInternalProblem
  | ShellPolicyConflictProblem
  | ShellPolicyUnprocessableProblem
  | ShellTargetForbiddenProblem
  | ShellTargetNotFoundProblem =>
  Match.value(error).pipe(
    Match.tags({
      ModuleStateCheckUnavailableError: shellCapabilityUnavailableProblem,
      ModuleStateDeniedError: shellTargetForbiddenProblem,
      OperationAuthenticationRequired: shellAuthenticationRequiredProblem,
      OperationContextDenied: shellTargetForbiddenProblem,
      OperationContextInvalid: shellInternalProblem,
      OperationContextUnavailable: shellCapabilityUnavailableProblem,
      ReadEvidencePersistenceError: shellCapabilityUnavailableProblem,
      ReadEvidenceValidationError: shellInternalProblem,
      ReadHandlerExecutionError: shellInternalProblem,
      ReadHandlerNotFound: shellTargetNotFoundProblem,
      ReadHandlerUnavailable: shellCapabilityUnavailableProblem,
      ReadInputValidationError: shellInternalProblem,
      ReadPermissionDenied: shellTargetForbiddenProblem,
      ReadPermissionUnavailable: shellCapabilityUnavailableProblem,
      ReadPolicyDenied: shellReadPolicyProblem,
      ReadPolicyEvaluationError: shellCapabilityUnavailableProblem,
      ReadResultValidationError: shellInternalProblem,
    }),
    Match.exhaustive,
  );

const isOntosSearchRequestRejected = Schema.is(OntosSearchRequestRejected);

const shellListReadProblem = (error: ReadCoreError) => {
  const mappedProblem = shellReadProblem(error);
  return Predicate.isTagged(mappedProblem, 'ShellTargetNotFoundProblem') ? shellInternalProblem() : mappedProblem;
};

const logShellReadFailure = (
  operation: 'composition' | 'module_target' | 'resource' | 'search' | 'tenant_theme',
  request: RequestWithHeaders,
  error: ReadCoreError,
  targetDiagnostics: Readonly<Record<string, LogAnnotation>> = {},
) =>
  Effect.annotateLogs(
    Effect.logError('Shell governed read failed'),
    requestLogAnnotations(request, {
      ...targetDiagnostics,
      failureReason: error.reason,
      failureTag: error._tag,
      operation,
    }),
  );

type ShellProblem =
  | ShellReloadRequiredProblem
  | ShellInvalidRequestProblem
  | ShellAuthenticationRequiredProblem
  | ShellCapabilityUnavailableProblem
  | ShellInternalProblem
  | ShellPolicyConflictProblem
  | ShellPolicyUnprocessableProblem
  | ShellSearchRestartRequiredProblem
  | ShellSelectionRequiredProblem
  | ShellTargetForbiddenProblem
  | ShellTargetNotFoundProblem;

const failShellProblem = <Failure extends ShellProblem>(failure: Failure) =>
  (Predicate.isTagged(failure, 'ShellAuthenticationRequiredProblem') ? bearerChallenge : Effect.void).pipe(
    Effect.andThen(Effect.fail(failure)),
  );

const mediaAttachmentForbidden = () => failShellProblem(shellTargetForbiddenProblem());
const mediaAttachmentNotFound = () => failShellProblem(shellTargetNotFoundProblem());
const mediaAttachmentResolved = (
  resolution: Extract<ShellMediaAttachmentResolution, { readonly outcome: 'resolved' }>,
) => decodeResponse(MediaAttachmentResponseSchema, resolution.result, shellInternalProblem);
const mediaAttachmentUnavailable = () => failShellProblem(shellCapabilityUnavailableProblem());

const authenticationGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'authentication', (handlers) =>
  handlers
    .handle(
      'signIn',
      Effect.fn('shell.authentication.signIn')(({ payload, request }) =>
        Effect.gen(function* signInHandler() {
          yield* noStore;
          const authentication = yield* AuthenticationService;
          const result = yield* authentication
            .signIn(payload.email, payload.password, requestHeaders(request.headers))
            .pipe(
              Effect.mapError(signInProblem),
              Effect.tapErrorTag('ShellRateLimitedProblem', ({ retryAfterSeconds }) =>
                HttpEffect.appendPreResponseHandler((_request, response) =>
                  response.pipe(
                    noStoreResponse,
                    HttpServerResponse.setHeader('retry-after', String(retryAfterSeconds)),
                    Effect.succeed,
                  ),
                ),
              ),
            );
          yield* forwardSetCookieHeaders(result.setCookieHeaders);
          return yield* decodeResponse(
            SignInResponseSchema,
            { identity: result.identity },
            authenticationInternalProblem,
          );
        }),
      ),
    )
    .handle('currentSession', ({ request }) =>
      Effect.gen(function* currentSessionHandler() {
        yield* noStore;
        const authentication = yield* AuthenticationService;
        const result = yield* authentication
          .resolveShellContext(requestHeaders(request.headers))
          .pipe(Effect.mapError(problem));
        yield* forwardSetCookieHeaders(result.setCookieHeaders);
        const response = Match.value(result).pipe(
          Match.discriminators('state')({
            access_blocked: currentAccessBlockedResponse,
            anonymous: currentAnonymousResponse,
            authenticated: currentAuthenticatedResponse,
            selection_required: currentSelectionRequiredResponse,
            tenant_authenticated: currentTenantAuthenticatedResponse,
          }),
          Match.exhaustive,
        );
        return yield* decodeResponse(CurrentSessionSchema, response, authenticationInternalProblem);
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell current-session defect', () =>
          Effect.fail(authenticationInternalProblem()),
        ),
      ),
    )
    .handle(
      'signOut',
      Effect.fn('shell.authentication.signOut')(({ request }) =>
        Effect.gen(function* signOutHandler() {
          yield* noStore;
          const authentication = yield* AuthenticationService;
          const result = yield* authentication.signOut(requestHeaders(request.headers));
          yield* forwardSetCookieHeaders(result.setCookieHeaders);
          return {
            signedOut: true as const,
          };
        }).pipe(Effect.mapError(problem)),
      ),
    ),
);

const legalEntityGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'legalEntities', (handlers) =>
  handlers
    .handle('availableLegalEntities', ({ request }) =>
      Effect.gen(function* availableLegalEntitiesHandler() {
        yield* noStore;
        const authentication = yield* AuthenticationService;
        const result = yield* authentication
          .resolveShellContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, tenantAuthenticationProblem, failContextProblem)));
        yield* forwardSetCookieHeaders(result.setCookieHeaders);
        if (result.state === 'anonymous') {
          return yield* failContextProblem(tenantAuthenticationRequiredProblem());
        }
        const selectedLegalEntityId = result.state === 'authenticated' ? result.identity.legalEntityId : undefined;
        const response = withOptionalProperty(
          {
            legalEntities: result.availableLegalEntities,
            tenantContextAvailable: yield* canSelectTenantContext(result.principal).pipe(
              Effect.catchTag('LegalEntitySelectionUnavailableError', () =>
                failContextProblem(tenantCapabilityUnavailableProblem()),
              ),
            ),
          },
          selectedLegalEntityId !== undefined,
          'selectedLegalEntityId',
          selectedLegalEntityId,
          {
            state: result.state,
          },
        );
        return yield* decodeResponse(AvailableLegalEntitiesResponseSchema, response, tenantInternalProblem);
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected legal-entity list defect', () =>
          failContextProblem(tenantInternalProblem()),
        ),
      ),
    )
    .handle(
      'switchToTenantContext',
      Effect.fn('ShellContext.switchToTenantContext')(function* switchToTenantContextHandler({ request }) {
        yield* noStore;
        const authentication = yield* AuthenticationService;
        const result = yield* authentication
          .switchToTenantContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, tenantProblem, failContextProblem)));
        yield* forwardSetCookieHeaders(result.setCookieHeaders);
        return yield* decodeResponse(
          SwitchToTenantContextResponseSchema,
          { selectedContext: 'tenant' },
          tenantInternalProblem,
        );
      }),
    )
    .handle('switchLegalEntity', ({ payload, request }) =>
      Effect.gen(function* switchLegalEntityHandler() {
        yield* noStore;
        const authentication = yield* AuthenticationService;
        const result = yield* authentication
          .switchLegalEntity(payload.legalEntityId, requestHeaders(request.headers))
          .pipe(
            Effect.catch((error: AuthenticationRuntimeError | LegalEntitySelectionForbiddenError) =>
              failContextProblem(
                Predicate.isTagged(error, 'LegalEntitySelectionForbiddenError')
                  ? legalEntityAccessForbiddenProblem()
                  : tenantAuthenticationProblem(error),
              ),
            ),
          );
        yield* forwardSetCookieHeaders(result.setCookieHeaders);
        return yield* decodeResponse(
          SwitchLegalEntityResponseSchema,
          { selectedLegalEntityId: result.selectedLegalEntityId },
          tenantInternalProblem,
        );
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected legal-entity switch defect', () =>
          failContextProblem(tenantInternalProblem()),
        ),
      ),
    ),
);

const tenantGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'tenants', (handlers) =>
  handlers
    .handle('availableTenants', ({ request }) =>
      Effect.gen(function* availableTenantsHandler() {
        yield* noStore;
        const authentication = yield* AuthenticationService;
        const result = yield* authentication
          .availableTenants(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, tenantAuthenticationProblem, failContextProblem)));
        yield* forwardSetCookieHeaders(result.setCookieHeaders);
        return yield* decodeResponse(
          AvailableTenantsResponseSchema,
          { tenants: result.tenants },
          tenantInternalProblem,
        );
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected tenant list defect', () =>
          failContextProblem(tenantInternalProblem()),
        ),
      ),
    )
    .handle('switchTenant', ({ payload, request }) =>
      Effect.gen(function* switchTenantHandler() {
        yield* noStore;
        const authentication = yield* AuthenticationService;
        const result = yield* authentication
          .switchTenant(payload.tenantId, requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, tenantProblem, failContextProblem)));
        yield* forwardSetCookieHeaders(result.setCookieHeaders);
        return yield* decodeResponse(
          SwitchTenantResponseSchema,
          { selectedTenantId: result.selectedTenantId },
          tenantInternalProblem,
        );
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected tenant switch defect', () =>
          failContextProblem(tenantInternalProblem()),
        ),
      ),
    ),
);

const accessAdminSessionLive = Layer.effect(
  AccessAdminSession,
  Effect.gen(function* accessAdminSessionLayer() {
    const authentication = yield* AuthenticationService;
    const resolver = yield* OperationalScopeResolver;
    const gate = yield* AccessDecisionGate;
    return {
      requireTenantContext: Effect.fn('ShellApi.accessAdminTenantContext')(function* accessAdminTenantContext(
        headers: Headers,
      ) {
        const responseRequest = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
        if (Option.isSome(responseRequest)) {
          yield* noStore.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, responseRequest.value));
        }
        const session = yield* authentication.resolveTenantContext(headers).pipe(
          Effect.provideService(AccessDecisionGate, gate),
          Effect.mapError((error) =>
            Match.value(error).pipe(
              Match.tag('AuthenticationUnavailableError', accessAdminUnavailableProblem),
              Match.tag('AuthenticationInternalError', () => accessAdminInternalProblem('Session resolution failed.')),
              Match.tag('InvalidCredentialsError', accessAdminAuthenticationRequiredProblem),
              Match.tag('OntosIdentityForbiddenError', () =>
                accessAdminForbiddenProblem('The authenticated identity cannot access this tenant.'),
              ),
              Match.exhaustive,
            ),
          ),
        );
        if (Option.isSome(responseRequest)) {
          yield* forwardSetCookieHeaders(session.setCookieHeaders).pipe(
            Effect.provideService(HttpServerRequest.HttpServerRequest, responseRequest.value),
          );
        }
        if (session.state === 'anonymous') {
          return yield* Effect.fail(accessAdminAuthenticationRequiredProblem());
        }
        return yield* resolver
          .resolve({
            correlationId: headers.get('x-correlation-id') ?? 'missing',
            legalEntityScope: 'optional',
            principal: session.principal,
          })
          .pipe(
            Effect.mapError((error) =>
              Match.value(error).pipe(
                Match.tag('OperationAuthenticationRequired', accessAdminAuthenticationRequiredProblem),
                Match.tag('OperationContextDenied', () =>
                  accessAdminForbiddenProblem('The tenant context could not be admitted.'),
                ),
                Match.tag('OperationContextInvalid', () =>
                  accessAdminUnprocessableProblem('The tenant context is invalid.'),
                ),
                Match.tag('OperationContextUnavailable', accessAdminUnavailableProblem),
                Match.exhaustive,
              ),
            ),
          );
      }),
    };
  }),
);

/** The Shell module's declared administration capabilities, alongside the live BFF groups. */
export const shellAccessAdminDeclarations = Object.freeze({
  approvals: accessApprovalsDeclarations,
  changes: accessChangesDeclarations,
  explain: accessExplainDeclarations,
  people: accessPeopleDeclarations,
  roles: accessRolesDeclarations,
});

const accessAdminChangesGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'accessAdminChanges', (handlers) =>
  handlers
    .handle('listAccessChanges', ({ payload, request }) =>
      noStore.pipe(
        Effect.andThen(AccessChangesBff),
        Effect.flatMap((bff) => bff.list(requestHeaders(request.headers), payload)),
      ),
    )
    .handle('previewAccessChanges', ({ payload, request }) =>
      noStore.pipe(
        Effect.andThen(AccessChangesBff),
        Effect.flatMap((bff) => bff.preview(requestHeaders(request.headers), payload)),
      ),
    )
    .handle('decideAccessChanges', ({ payload, request }) =>
      noStore.pipe(
        Effect.andThen(AccessChangesBff),
        Effect.flatMap((bff) => bff.decide(requestHeaders(request.headers), payload)),
      ),
    ),
);

const requireShellSession = Effect.fn('ShellApi.requireShellSession')(function* requireShellSession(
  headers: RequestHeaders,
) {
  const authentication = yield* AuthenticationService;
  const session = yield* authentication
    .resolveShellContext(requestHeaders(headers))
    .pipe(Effect.catch((error) => pipe(error, shellProblemFromAuthenticationError, failShellProblem)));
  yield* forwardSetCookieHeaders(session.setCookieHeaders);
  if (session.state === 'anonymous') {
    return yield* failShellProblem(shellAuthenticationRequiredProblem());
  }
  return session;
});

/**
 * The session of a staff search, without deciding its company selection: the caller in the company the session saved
 * (the fast path's memo key) and the deferred decision the cold path runs. A session without a saved company decides
 * it now. Either way the decision's cookie updates are forwarded once.
 */
const readSearchSession = Effect.fn('ShellApi.readSearchSession')(function* readSearchSession(headers: RequestHeaders) {
  const authentication = yield* AuthenticationService;
  const read = yield* authentication
    .readShellSession(requestHeaders(headers))
    .pipe(Effect.catch((error) => pipe(error, shellProblemFromAuthenticationError, failShellProblem)));
  yield* forwardSetCookieHeaders(read.setCookieHeaders);
  if (read.state === 'anonymous') {
    return yield* failShellProblem(shellAuthenticationRequiredProblem());
  }
  const forwarded = read.setCookieHeaders.length;
  // The decision runs later, inside the search, under this request's own services.
  const services = yield* Effect.context<
    AccessDecisionGate | HttpServerRequest.HttpServerRequest | LegalEntityContext
  >();
  const decide = yield* Effect.cached(
    read.complete.pipe(
      Effect.catch((error) => pipe(error, shellProblemFromAuthenticationError, failShellProblem)),
      Effect.tap((context) => forwardSetCookieHeaders(context.setCookieHeaders.slice(forwarded))),
      // Search runs in a selected company or a verified tenant context, never while a selection is required.
      Effect.flatMap((context) =>
        context.state === 'authenticated' || context.state === 'tenant_authenticated'
          ? Effect.succeed(context.principal)
          : failShellProblem(shellSelectionRequiredProblem()),
      ),
      Effect.provideContext(services),
    ),
  );
  const principal = Option.isSome(read.savedPrincipal) ? read.savedPrincipal.value : yield* decide;
  return { decide, principal };
});

/** A failure of the search read itself, as opposed to a refusal of the caller's session. */
const isSearchReadFailure = Schema.is(Schema.Union([OntosSearchRequestRejected, ReadCoreErrorSchema]));

const requireAuthenticatedShellContext = Effect.fn('ShellApi.requireAuthenticatedShellContext')(
  function* requireAuthenticatedShellContext(headers: RequestHeaders) {
    const session = yield* requireShellSession(headers);
    if (session.state !== 'authenticated') {
      return yield* failShellProblem(shellSelectionRequiredProblem());
    }
    return session;
  },
);

const captureShellRelease = Effect.fn('Shell.captureRelease')(function* captureShellReleaseEffect(
  requestedRevision?: string,
) {
  const authority = yield* ShellInstalledModuleCatalog;
  const catalog = yield* authority.load.pipe(
    Effect.catchTags({
      InstalledModuleCatalogUnavailableError: () => failShellProblem(shellCapabilityUnavailableProblem()),
    }),
  );
  if (
    catalog.composition.shell.deployment.appId !== ultramodernDeliveryUnit.appId ||
    catalog.composition.shell.deployment.buildMarker !== ultramodernDeliveryUnit.buildMarker ||
    (requestedRevision !== undefined && requestedRevision !== catalog.composition.revision)
  ) {
    return yield* failShellProblem(
      problemDetails(
        'ShellReloadRequiredProblem',
        'The document release is no longer admitted. Reload to continue.',
        409,
        'Reload required',
        'https://ontos.dev/problems/shell-reload-required',
      ),
    );
  }
  return catalog;
});

/** Measures this gateway request's phases: each one is logged when it ends. */
const withGatewayTimings = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  effect.pipe(Effect.provideService(GatewayTimings, true));

/**
 * One assertion per requested entry (an audience may be named up to eight times) for an authenticated session
 * principal, from the same issuer as `issueGatewayContext`: each with its own id, audience binding, lifetime and scope
 * grant. An audience the release does not admit is left out instead of failing the others; the browser asks for it
 * alone and gets the single 400.
 */
const issueDocumentGatewayAssertions = Effect.fn('ShellGateway.issueDocumentAssertions')(
  function* issueDocumentGatewayAssertionsEffect(
    principal: TrustedPrincipalContext,
    compositionRevision: string,
    audiences: readonly string[],
  ) {
    const issuer = yield* GatewayIssuer;
    return yield* issuer.issueDocument({ audiences, compositionRevision, principal });
  },
);

/**
 * The owner's server-rendered page of an admitted target: read after the governed read, from the owner the captured
 * release approved, never from a caller-supplied address, never with Shell cookies and never across a redirect.
 */
const withOwnerPage = (catalog: ShellInstalledCatalog, target: ResolvedModuleTarget, language: 'cs' | 'en') =>
  loadOwnerPage(catalog, target, language).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { credentials: 'omit', redirect: 'error' }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    observeGatewayPhase('owner-page-render'),
  );

/**
 * The single-target resolution, exported so the runtime boundary is testable. A verified tenant session without a
 * selected company may open only an explicitly opted-in page; every other page keeps the existing company
 * requirement and is answered 409 `selection_required`. A company session always takes the company Read and module
 * gate, even for an opted-in page. Every decision is asked of the composition's `AccessDecisionGate`.
 */
export const resolveModuleTargetHandler = Effect.fn('shell.composition.resolveModuleTarget')(
  function* resolveModuleTargetHandlerEffect(request: RequestWithHeaders, payload: ResolveModuleTargetPayload) {
    yield* noStore;
    const session = yield* requireShellSession(request.headers).pipe(
      observeGatewayPhase('module-target-authentication'),
    );
    if (session.state !== 'authenticated' && session.state !== 'tenant_authenticated') {
      return yield* failShellProblem(shellSelectionRequiredProblem());
    }
    const catalog = yield* captureShellRelease(payload.compositionRevision);
    const governedReads = yield* ShellGovernedReads;
    const correlationId = correlationFromRequest(request);
    const selector = {
      ...payload,
      // The captured release: the pinned one when the caller sent it, otherwise the current one.
      compositionRevision: catalog.composition.revision,
      correlationId,
      principal: session.principal,
    };
    const logTargetFailure = (error: ReadCoreError) =>
      logShellReadFailure(
        'module_target',
        request,
        error,
        moduleTargetLogAnnotations(catalog, {
          ...moduleTargetSourceHints(request.headers),
          selector: payload,
        }),
      );
    // A document request names its language: the owner's server-rendered page travels with the admitted target.
    const answer = Effect.fnUntraced(function* answer(target: ResolvedModuleTarget) {
      if (payload.documentLanguage === undefined) {
        return yield* decodeResponse(ResolvedModuleTargetSchema, target, shellInternalProblem);
      }
      const paged = yield* withOwnerPage(catalog, target, payload.documentLanguage).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Owner document unavailable', error._tag).pipe(
            Effect.andThen(failShellProblem(shellCapabilityUnavailableProblem())),
          ),
        ),
      );
      return yield* decodeResponse(ResolvedModuleTargetSchema, paged, shellInternalProblem);
    });
    if (session.state === 'tenant_authenticated') {
      // The tenant-only registration admits the target only when this exact page opted in and a genuine tenant
      // module.access permission allowed it; a company module decision is never consulted.
      const outcome = yield* governedReads.tenantModuleTarget(selector).pipe(
        Effect.provideService(CapturedShellCompositionCatalog, catalog),
        observeGatewayPhase('module-governed-target'),
        Effect.tapError(logTargetFailure),
        Effect.catch((error) => pipe(error, shellReadProblem, failShellProblem)),
      );
      if (outcome.state === 'selection_required') {
        return yield* failShellProblem(shellSelectionRequiredProblem());
      }
      return yield* answer(outcome.target);
    }
    const response = yield* governedReads.moduleTarget(selector).pipe(
      Effect.provideService(CapturedShellCompositionCatalog, catalog),
      observeGatewayPhase('module-governed-target'),
      Effect.tapError(logTargetFailure),
      Effect.catch((error) => pipe(error, shellReadProblem, failShellProblem)),
    );
    return yield* answer(response);
  },
);

/**
 * The targets the browser prepares together (every menu destination), with one session resolution and one captured
 * release. Each target is still its own governed read with its own evidence; its problem is its own outcome, while a
 * session or release problem fails the request. The `AccessDecisionGate` shares SpiceDB decisions only within this
 * request.
 */
export const moduleTargetsHandler = Effect.fn('shell.composition.moduleTargets')(function* moduleTargetsHandlerEffect(
  request: RequestWithHeaders,
  payload: ResolveModuleTargetsPayload,
) {
  const session = yield* requireAuthenticatedShellContext(request.headers).pipe(
    observeGatewayPhase('module-target-authentication'),
  );
  const catalog = yield* captureShellRelease(payload.compositionRevision);
  const governedReads = yield* ShellGovernedReads;
  const correlationId = correlationFromRequest(request);
  const outcomes = yield* Effect.forEach(
    payload.targets,
    (selector) =>
      governedReads
        .moduleTarget({
          ...selector,
          compositionRevision: catalog.composition.revision,
          correlationId,
          principal: session.principal,
        })
        .pipe(
          Effect.provideService(CapturedShellCompositionCatalog, catalog),
          observeGatewayPhase('module-governed-target'),
          Effect.map((target) => ({ state: 'resolved' as const, target })),
          Effect.tapError((error) =>
            logShellReadFailure(
              'module_target',
              request,
              error,
              moduleTargetLogAnnotations(catalog, {
                ...moduleTargetSourceHints(request.headers),
                selector,
              }),
            ),
          ),
          Effect.catch((error) => Effect.succeed({ problem: shellReadProblem(error), state: 'failed' as const })),
        ),
    // Each read holds a pooled connection only for its own short transaction; this matches the pool size.
    { concurrency: 4 },
  );
  return yield* decodeResponse(ResolvedModuleTargetsSchema, { outcomes }, shellInternalProblem);
});

/**
 * A module page document's target: the same governed read `resolveModuleTargetHandler` runs for the same principal
 * (`tenantModuleTarget` for a tenant session), against the document's captured release. Its problem is its own
 * outcome, never the document's, exactly as the separate request answered it.
 */
const documentTarget = Effect.fn('shell.composition.documentTarget')(function* documentTargetEffect(
  request: RequestWithHeaders,
  selector: ModuleTargetSelector,
  principal: TrustedPrincipalContext,
  catalog: ShellInstalledCatalog,
  context: 'company' | 'tenant',
  documentLanguage: ShellDocumentContextRequest['documentLanguage'],
) {
  const governedReads = yield* ShellGovernedReads;
  const input = {
    ...selector,
    compositionRevision: catalog.composition.revision,
    correlationId: correlationFromRequest(request),
    principal,
  };
  const read: Effect.Effect<ShellDocumentTarget, ReadCoreError> =
    context === 'tenant'
      ? governedReads.tenantModuleTarget(input)
      : governedReads.moduleTarget(input).pipe(Effect.map((target) => ({ state: 'resolved' as const, target })));
  return yield* read.pipe(
    Effect.provideService(CapturedShellCompositionCatalog, catalog),
    observeGatewayPhase('document-governed-target'),
    Effect.tapError((error) =>
      logShellReadFailure(
        'module_target',
        request,
        error,
        moduleTargetLogAnnotations(catalog, {
          ...moduleTargetSourceHints(request.headers),
          selector,
        }),
      ),
    ),
    Effect.catch((error) => Effect.succeed({ problem: shellReadProblem(error), state: 'failed' as const })),
    // A server-rendered module page carries the owner's own markup for the admitted target, in the document's language.
    Effect.flatMap((outcome): Effect.Effect<ShellDocumentTarget, never, HttpClient.HttpClient> =>
      documentLanguage === undefined || outcome.state !== 'resolved'
        ? Effect.succeed(outcome)
        : withOptionalOwnerPage(withOwnerPage(catalog, outcome.target, documentLanguage), outcome.target).pipe(
            Effect.map((target) => ({ state: 'resolved' as const, target })),
            Effect.orElseSucceed(() => ({ problem: shellCapabilityUnavailableProblem(), state: 'failed' as const })),
          ),
    ),
    observeGatewayPhase('document-target'),
  );
});

/** The caller as a tenant-wide principal, for a company-free operation (a tenant's theme, a reserved upload's row). */
const withoutSelectedLegalEntity = ({ legalEntityId: _selected, ...tenantWide }: TrustedPrincipalContext) => tenantWide;

/** The signed-in tenant's effective theme; none when it could not be read, which the document then reports. */
const documentTheme = (request: RequestWithHeaders, principal: TrustedPrincipalContext) =>
  Effect.gen(function* readDocumentTheme() {
    const runtime = yield* ReadRuntime;
    return yield* runtime.runRead({
      input: {},
      principal: withoutSelectedLegalEntity(principal),
      registration: tenantThemeRead,
      transport: { correlationId: correlationFromRequest(request) },
    });
  }).pipe(
    Effect.tapError((failure) => logShellReadFailure('tenant_theme', request, failure)),
    Effect.option,
    observeGatewayPhase('document-theme'),
  );

/**
 * Server rendering of a Shell document reads everything it needs here, from one resolution of the session's context:
 * reading session, legal entities, tenants, composition and the people capability as separate requests resolved the
 * same context (Better Auth session plus legal-entity checks) five times per document, each in its own invocation on
 * the document's isolate. Each part keeps its own outcome; the browser keeps the separate, cached endpoints.
 * It issues no gateway assertions: the HTML waited for one signature and one scope-grant registration per audience
 * here, while the browser obtains them in one batch (`auth/gateway-contexts`) as soon as the document renders.
 */
export const documentContextHandler = Effect.fn('shell.composition.documentContext')(
  function* documentContextHandlerEffect(request: RequestWithHeaders, payload: ShellDocumentContextRequest) {
    yield* noStore;
    const authentication = yield* AuthenticationService;
    const headers = requestHeaders(request.headers);
    const { context, tenants: tenantResult } = yield* authentication
      .resolveDocumentContext(headers)
      .pipe(observeGatewayPhase('document-authentication'), Effect.mapError(problem));
    yield* forwardSetCookieHeaders(context.setCookieHeaders);
    const session = yield* decodeResponse(
      CurrentSessionSchema,
      Match.value(context).pipe(
        Match.discriminators('state')({
          access_blocked: currentAccessBlockedResponse,
          anonymous: currentAnonymousResponse,
          authenticated: currentAuthenticatedResponse,
          selection_required: currentSelectionRequiredResponse,
          tenant_authenticated: currentTenantAuthenticatedResponse,
        }),
        Match.exhaustive,
      ),
      authenticationInternalProblem,
    );
    if (context.state === 'anonymous') {
      return { session };
    }
    const tenants = Result.match(tenantResult, {
      onFailure: (error) => ({
        state: Predicate.isTagged(tenantAuthenticationProblem(error), 'TenantAuthenticationRequiredProblem')
          ? ('authentication_required' as const)
          : ('unavailable' as const),
      }),
      onSuccess: ({ tenants: available }) => ({ state: 'available' as const, tenants: available }),
    });
    // The tenant's theme reads beside the rest of the document, for every signed-in state.
    const theme = yield* Effect.forkChild(documentTheme(request, context.principal), { startImmediately: true });
    // The company-switcher hint grants no composition or people access. Join it only when assembling the document.
    const { document, tenantContextAvailable } = yield* Effect.all(
      {
        document: Effect.gen(function* loadDocument() {
          if (context.state !== 'authenticated') {
            return {
              // Tenant authentication is valid, but a company composition still requires a selected company.
              composition: {
                navigation: [] as const,
                state: context.state === 'tenant_authenticated' ? ('selection_required' as const) : context.state,
              },
              session,
              tenants,
            };
          }
          const { legalEntityId } = context.identity;
          const { principal } = context;
          if (!hasCompanyScope(principal) || principal.legalEntityId !== legalEntityId) {
            return yield* Effect.fail(authenticationInternalProblem());
          }
          const capability = yield* Effect.forkChild(
            // A check that could not answer is told apart from a refusal: the document shows no people
            // administration either way, but says nothing the browser could keep as an answer.
            peopleAdministrationDecision(principal).pipe(
              Effect.map(({ outcome }) =>
                outcome === 'UNAVAILABLE' ? Option.none<boolean>() : Option.some(outcome === 'ALLOWED'),
              ),
              Effect.orElseSucceed(() => Option.none<boolean>()),
            ),
            { startImmediately: true },
          );
          const composition = Effect.gen(function* loadDocumentComposition() {
            const catalog = yield* captureShellRelease(payload.compositionRevision).pipe(
              observeGatewayPhase('document-admission'),
            );
            // The page target reads beside the composition, against the same captured release.
            const target =
              payload.target === undefined
                ? Option.none<Fiber.Fiber<ShellDocumentTarget>>()
                : Option.some(
                    yield* Effect.forkChild(
                      documentTarget(request, payload.target, principal, catalog, 'company', payload.documentLanguage),
                      { startImmediately: true },
                    ),
                  );
            const governedReads = yield* ShellGovernedReads;
            const response = yield* governedReads
              .composition({
                correlationId: correlationFromRequest(request),
                principal: context.principal,
              })
              .pipe(
                Effect.provideService(CapturedShellCompositionCatalog, catalog),
                Effect.tapError((error) => logShellReadFailure('composition', request, error)),
              );
            const documentComposition = yield* decodeResponse(ShellCompositionSchema, response, shellInternalProblem);
            return { catalog, composition: documentComposition, target };
          }).pipe(
            observeGatewayPhase('document-composition'),
            Effect.catch((error) =>
              Effect.succeed({
                catalog: null,
                composition: {
                  state: Predicate.isTagged(error, 'ShellReloadRequiredProblem')
                    ? ('reload_required' as const)
                    : ('unavailable' as const),
                },
                target: Option.none<Fiber.Fiber<ShellDocumentTarget>>(),
              }),
            ),
          );
          const captured = yield* composition;
          const documentComposition = captured.composition;
          const baseDocument = { composition: documentComposition, session, tenants };
          const base =
            documentComposition.state === 'available'
              ? { ...baseDocument, compositionRevision: documentComposition.compositionRevision }
              : baseDocument;
          if (documentComposition.state !== 'available' || captured.catalog === null) {
            return base;
          }
          // Shell-owned people navigation does not depend on a workforce module contributing a legacy capability item.
          const capabilityAnswer = yield* Fiber.join(capability);
          const canManagePeople = Option.getOrElse(capabilityAnswer, () => false);
          const home =
            payload.home === true
              ? yield* resolveDocumentHome({
                  canManagePeople,
                  composition: documentComposition,
                  principal,
                }).pipe(
                  observeGatewayPhase('document-home'),
                  Effect.provideService(CapturedShellCompositionCatalog, captured.catalog),
                  Effect.provideService(DocumentHomeCorrelationId, correlationFromRequest(request)),
                )
              : undefined;
          const answered = Option.isSome(capabilityAnswer) ? { ...base, canManagePeople } : base;
          const withHome = home === undefined ? answered : { ...answered, home };
          return Option.isNone(captured.target)
            ? withHome
            : { ...withHome, target: yield* Fiber.join(captured.target.value) };
        }),
        tenantContextAvailable: Effect.option(canSelectTenantContext(context.principal)),
      },
      { concurrency: 2 },
    );
    let tenantRelease = Option.none<string>();
    let tenantTarget = Option.none<ShellDocumentTarget>();
    if (context.state === 'tenant_authenticated') {
      // The release hint serves only tenant-context page dispatch, so it goes to exactly the people that dispatch
      // admits: the dispatch Read's own carrier, asked in the tenant context (O28).
      const governedReads = yield* ShellGovernedReads;
      const admitted = yield* tenantReleaseHintAdmitted(
        governedReads.tenantModuleTargetCarrier,
        preserveSystemPrincipalContextTrust(context.principal, {
          ...context.principal,
          correlationId: correlationFromRequest(request),
        }),
      );
      if (admitted) {
        const tenantCatalog = yield* Effect.option(captureShellRelease(payload.compositionRevision));
        tenantRelease = tenantCatalog.pipe(Option.map((catalog) => catalog.composition.revision));
        // A page target counts only beside the release hint; without it the page shows "select a company".
        if (Option.isSome(tenantCatalog) && payload.target !== undefined) {
          tenantTarget = Option.some(
            yield* documentTarget(
              request,
              payload.target,
              context.principal,
              tenantCatalog.value,
              'tenant',
              payload.documentLanguage,
            ),
          );
        }
      }
    }
    const assembled = {
      ...document,
      legalEntities: withOptionalProperty(
        {
          legalEntities: context.availableLegalEntities,
          tenantContextAvailable: Option.getOrElse(tenantContextAvailable, () => false),
        },
        context.state === 'authenticated',
        'selectedLegalEntityId',
        context.state === 'authenticated' ? context.identity.legalEntityId : undefined,
        { state: context.state },
      ),
    };
    // The switcher hint shows "no tenant context" when its check could not answer, and says so.
    const answered = Option.isNone(tenantContextAvailable)
      ? { ...assembled, tenantContextUnavailable: true as const }
      : assembled;
    const themeAnswer = yield* Fiber.join(theme);
    const result = Option.isSome(themeAnswer) ? { ...answered, theme: themeAnswer.value } : answered;
    if (Option.isNone(tenantRelease)) {
      return result;
    }
    const withRelease = { ...result, compositionRevision: tenantRelease.value };
    return Option.isSome(tenantTarget) ? { ...withRelease, target: tenantTarget.value } : withRelease;
  },
);

// Session, legal-entity and composition checks of one document share their SpiceDB decisions.
const documentContextGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'documentContext', (handlers) =>
  handlers.handle('documentContext', ({ payload, request }) =>
    documentContextHandler(request, payload).pipe(
      Effect.flatMap((response) => decodeResponse(ShellDocumentContextSchema, response, authenticationInternalProblem)),
      withGatewayTimings,
      recoverUnexpectedDefect(request, 'Unexpected Shell document context defect', () =>
        Effect.fail(authenticationInternalProblem()),
      ),
    ),
  ),
).pipe(Layer.provide(Layer.mergeAll(TenantThemeKitLive, FetchHttpClient.layer)));

const compositionGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'composition', (handlers) =>
  handlers
    .handle('shellComposition', ({ query, request }) =>
      Effect.gen(function* shellCompositionHandler() {
        yield* noStore;
        const session = yield* requireShellSession(request.headers);
        if (session.state === 'access_blocked') {
          return yield* decodeResponse(
            ShellCompositionSchema,
            { navigation: [], state: 'access_blocked' },
            shellInternalProblem,
          );
        }
        if (session.state !== 'authenticated') {
          return yield* decodeResponse(
            ShellCompositionSchema,
            { navigation: [], state: 'selection_required' },
            shellInternalProblem,
          );
        }
        const catalog = yield* captureShellRelease(query.compositionRevision);
        const governedReads = yield* ShellGovernedReads;
        const correlationId = correlationFromRequest(request);
        const response = yield* governedReads
          .composition({
            correlationId,
            principal: session.principal,
          })
          .pipe(
            Effect.provideService(CapturedShellCompositionCatalog, catalog),
            Effect.tapError((error) => logShellReadFailure('composition', request, error)),
            Effect.catch((error) => pipe(error, shellListReadProblem, failShellProblem)),
          );
        return yield* decodeResponse(ShellCompositionSchema, response, shellInternalProblem);
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell composition defect', () =>
          failShellProblem(shellInternalProblem()),
        ),
      ),
    )
    .handle('resolveModuleTarget', ({ payload, request }) =>
      resolveModuleTargetHandler(request, payload).pipe(
        observeGatewayPhase('module-target-request'),
        withGatewayTimings,
        recoverUnexpectedDefect(request, 'Unexpected module target defect', () =>
          failShellProblem(shellInternalProblem()),
        ),
      ),
    )
    .handle('resolveModuleTargets', ({ payload, request }) =>
      moduleTargetsHandler(request, payload).pipe(
        observeGatewayPhase('module-targets-request'),
        withGatewayTimings,
        recoverUnexpectedDefect(request, 'Unexpected module targets defect', () =>
          failShellProblem(shellInternalProblem()),
        ),
      ),
    ),
).pipe(Layer.provide(FetchHttpClient.layer));

export type { ShellResourceGateways } from './modules/shell-resources.ts';

const unavailableResourceGateways: ShellResourceGateways = {
  resource: {
    detail: () => Effect.fail(new ShellProviderUnavailableError()),
    timeline: () => Effect.fail(new ShellProviderUnavailableError()),
  },
  search: {
    search: () => Effect.fail(new ShellProviderUnavailableError()),
  },
};

const resourcesGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'resources', (handlers) =>
  handlers
    .handle('search', ({ payload, request }) =>
      Effect.gen(function* searchHandler() {
        // The session first: a caller without one is refused before the release is read.
        const [session, catalog] = yield* Effect.all(
          [readSearchSession(request.headers), captureShellRelease(payload.compositionRevision)],
          { concurrency: 1 },
        );
        const governedReads = yield* ShellGovernedReads;
        const response = yield* governedReads
          .search({
            correlationId: correlationFromRequest(request),
            decide: session.decide,
            principal: session.principal,
            ...payload,
          })
          .pipe(
            Effect.provideService(CapturedShellCompositionCatalog, catalog),
            Effect.provideService(HttpClient.TracerPropagationEnabled, false),
            // A request the module cannot answer as asked is never retried as is: 422, not 503. A stale
            // continuation is its own 422 the client answers by restarting from the first page.
            Effect.catchIf(isSearchReadFailure, (error) =>
              failShellProblem(
                isOntosSearchRequestRejected(error) ? ontosSearchRefusalProblem(error) : shellListReadProblem(error),
              ),
            ),
          );
        const answer = yield* decodeResponse(OntosSearchResponseSchema, response, shellInternalProblem);
        return { ...answer, results: withRecordDestinations(catalog, answer.results) };
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell search defect', () =>
          failShellProblem(shellInternalProblem()),
        ),
      ),
    )
    .handle('suggestions', ({ payload, request }) =>
      Effect.gen(function* suggestionsHandler() {
        // The session first: a caller without one is refused before the release is read.
        const [session, catalog] = yield* Effect.all(
          [readSearchSession(request.headers), captureShellRelease(payload.compositionRevision)],
          { concurrency: 1 },
        );
        const governedReads = yield* ShellGovernedReads;
        const response = yield* governedReads
          .suggestions({
            correlationId: correlationFromRequest(request),
            decide: session.decide,
            principal: session.principal,
            ...payload,
          })
          .pipe(
            Effect.provideService(CapturedShellCompositionCatalog, catalog),
            Effect.provideService(HttpClient.TracerPropagationEnabled, false),
            // A typeahead request has no continuation: every refusal is a policy refusal, never retried as is.
            Effect.catchIf(isSearchReadFailure, (error) =>
              failShellProblem(
                isOntosSearchRequestRejected(error) ? shellPolicyUnprocessableProblem() : shellListReadProblem(error),
              ),
            ),
          );
        const answer = yield* decodeResponse(OntosSearchSuggestionsResponseSchema, response, shellInternalProblem);
        return { suggestions: withRecordDestinations(catalog, answer.suggestions) };
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell search suggestions defect', () =>
          failShellProblem(shellInternalProblem()),
        ),
      ),
    )
    .handle('resourceDetail', ({ payload, request }) =>
      Effect.gen(function* resourceDetailHandler() {
        const session = yield* requireAuthenticatedShellContext(request.headers);
        const { compositionRevision, ...ref } = payload;
        const catalog = yield* captureShellRelease(compositionRevision);
        const governedReads = yield* ShellGovernedReads;
        const response = yield* governedReads
          .resourceDetail({
            correlationId: correlationFromRequest(request),
            principal: session.principal,
            ref,
          })
          .pipe(
            Effect.provideService(CapturedShellCompositionCatalog, catalog),
            Effect.catch((error) => pipe(error, shellReadProblem, failShellProblem)),
          );
        return yield* decodeResponse(ShellResourceResponseSchema, response, shellInternalProblem);
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell resource-detail defect', () =>
          failShellProblem(shellInternalProblem()),
        ),
      ),
    )
    .handle('attachMedia', ({ payload, request }) =>
      Effect.gen(function* attachMediaHandler() {
        const session = yield* requireAuthenticatedShellContext(request.headers);
        const { compositionRevision, ...ref } = payload;
        const catalog = yield* captureShellRelease(compositionRevision);
        const resolution = yield* attachShellMedia(
          {
            ...session.principal,
            correlationId: correlationFromRequest(request),
            legalEntityId: session.identity.legalEntityId,
          },
          ref,
        ).pipe(Effect.provideService(CapturedShellCompositionCatalog, catalog));
        return yield* Match.value(resolution).pipe(
          Match.discriminators('outcome')({
            forbidden: mediaAttachmentForbidden,
            not_found: mediaAttachmentNotFound,
            resolved: mediaAttachmentResolved,
            unavailable: mediaAttachmentUnavailable,
          }),
          Match.exhaustive,
        );
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell media-attachment defect', () =>
          failShellProblem(shellInternalProblem()),
        ),
      ),
    ),
);

const requiredIdempotencyKey = (headers: RequestHeaders) => {
  const value = headerValue(headers, 'idempotency-key');
  return value === undefined ? failIdentityProblem(shellPreconditionRequiredProblem()) : Effect.succeed(value);
};

const safeIdentity = <Value, Error, Requirements>(
  request: RequestWithHeaders,
  effect: Effect.Effect<Value, Error, Requirements>,
) =>
  effect.pipe(
    recoverUnexpectedDefect(request, 'Unexpected Shell identity defect', () =>
      failIdentityProblem(shellInternalProblem()),
    ),
  );

const isConnectorPartnerKind = Schema.is(ConnectorPartnerKindSchema);
/** An agent's key is managed in its company; a tenant-managed key in the tenant context. */
const callerContextOf = (scope: 'company-agent' | 'tenant-managed') =>
  scope === 'company-agent' ? 'company' : 'tenant';

const keyResponse =
  <ResponseSchema extends Schema.Constraint>(schema: ResponseSchema) =>
  <Value extends object, Requirements>(effect: Effect.Effect<Value, IdentityLifecycleError, Requirements>) =>
    Effect.matchEffect(
      Effect.tap(effect, () => noStore),
      {
        onFailure: (error) => pipe(error, identityProblem, failIdentityProblem),
        onSuccess: (response) => decodeResponse(schema, response, shellInternalProblem),
      },
    );
const keyIssuanceResponse = keyResponse(ApiKeyIssueResponseSchema);
/** A managed key's issue or rotation answers a generated key's secret, or no secret for a registered value. */
const managedKeyIssuanceResponse = keyResponse(ManagedApiKeyIssueResponseSchema);

const identityGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'identity', (handlers) => {
  const authenticated = Effect.fn('shell.identity.authenticated')((request: RequestWithHeaders) =>
    Effect.gen(function* authenticatedIdentity() {
      const authentication = yield* AuthenticationService;
      const resolved = yield* authentication
        .resolveTenantContext(requestHeaders(request.headers))
        .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
      yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
      if (resolved.state !== 'authenticated') {
        return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
      }
      return resolved;
    }),
  );
  const demoAccountCaller = Effect.fn('shell.identity.demoAccountCaller')(function* demoAccountCaller(
    request: RequestWithHeaders,
  ) {
    const authentication = yield* AuthenticationService;
    const session = yield* authentication
      .resolveShellContext(requestHeaders(request.headers))
      .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
    yield* forwardSetCookieHeaders(session.setCookieHeaders);
    if (session.state !== 'authenticated') {
      return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
    }
    const { legalEntityId } = session.identity;
    const { principal } = session;
    if (!hasCompanyScope(principal) || principal.legalEntityId !== legalEntityId) {
      return yield* failIdentityProblem(shellTargetForbiddenProblem());
    }
    return {
      legalName:
        session.availableLegalEntities.find((entry) => entry.legalEntityId === legalEntityId)?.legalName ??
        legalEntityId,
      principal,
    };
  });
  /** `company`: the caller acts in its selected company (an agent's key, an integration's registrations). */
  const mutationContext = Effect.fn('shell.identity.mutationContext')(function* mutationContext(
    request: RequestWithHeaders,
    headers: RequestHeaders,
    callerContext: 'company' | 'tenant' = 'tenant',
  ) {
    const resolved = callerContext === 'company' ? yield* demoAccountCaller(request) : yield* authenticated(request);
    const idempotencyKey = yield* requiredIdempotencyKey(headers);
    const service = yield* IdentityLifecycle;
    return {
      context: {
        correlationId: correlationFromRequest(request),
        idempotencyKey,
        principal: resolved.principal,
      },
      service,
    };
  });
  return handlers
    .handle('configureDemoCompanies', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* configureDemoCompaniesHandler() {
          const { context, service } = yield* mutationContext(request, headers);
          const response = yield* service
            .configureDemoCompanies({ ...context, payload })
            .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
          yield* rebrandRentalDemoAccounts(context.principal.tenantId).pipe(
            Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)),
          );
          return yield* decodeResponse(ConfigureDemoCompaniesResponseSchema, response, shellInternalProblem);
        }),
      ),
    )
    .handle('demoAccountCapability', ({ request }) =>
      safeIdentity(
        request,
        Effect.gen(function* demoAccountCapabilityHandler() {
          const caller = yield* demoAccountCaller(request);
          const response = yield* peopleAdministrationCapability(caller);
          yield* noStore;
          return yield* decodeResponse(DemoAccountCapabilitySchema, response, shellInternalProblem);
        }),
      ),
    )
    .handle('createNonHumanPrincipal', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* createNonHumanPrincipalHandler() {
          const { context, service } = yield* mutationContext(request, headers);
          const response = yield* service
            .createNonHumanPrincipal({
              ...context,
              payload,
            })
            .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
          return yield* decodeResponse(PrincipalMutationResponseSchema, response, shellInternalProblem);
        }),
      ),
    )
    .handle('changeSystemWorkloadEnrollment', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* changeSystemWorkloadEnrollmentHandler() {
          const { context, service } = yield* mutationContext(request, headers);
          const response = yield* service
            .changeSystemWorkloadEnrollment({
              ...context,
              payload,
            })
            .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
          return yield* decodeResponse(SystemWorkloadEnrollmentResponseSchema, response, shellInternalProblem);
        }),
      ),
    )
    .handle('registerIntegrationWorkloads', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* registerIntegrationWorkloadsHandler() {
          // The registrations name the selected company, so the caller acts in that company.
          const { context, service } = yield* mutationContext(request, headers, 'company');
          const response = yield* service
            .registerIntegrationWorkloads({ ...context, payload })
            .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
          return yield* decodeResponse(RegisterIntegrationWorkloadsResponseSchema, response, shellInternalProblem);
        }),
      ),
    )
    .handle('changePrincipalStatus', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* changePrincipalStatusHandler() {
          const { context, service } = yield* mutationContext(request, headers);
          const result = yield* service
            .changePrincipalStatus({
              ...context,
              payload,
            })
            .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
          return yield* decodeResponse(
            PrincipalMutationResponseSchema,
            { status: result.status },
            shellInternalProblem,
          );
        }),
      ),
    )
    .handle('issueSelfApiKey', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* issueSelfApiKeyHandler() {
          const { context, service } = yield* mutationContext(request, headers);
          return yield* service
            .issue(
              withOptionalProperty(context, payload.name !== undefined, 'name', payload.name, {
                requestHeaders: requestHeaders(request.headers),
              }),
            )
            .pipe(keyIssuanceResponse);
        }),
      ),
    )
    .handle('listSelfApiKeys', ({ payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* listSelfApiKeysHandler() {
          const resolved = yield* authenticated(request);
          const runtime = yield* ReadRuntime;
          const keys = yield* ApiKeyService;
          const resolver = yield* PrincipalResolver;
          const result = yield* runtime
            .runRead({
              input: payload,
              principal: resolved.principal,
              registration: selfApiKeyBindingsRead,
              transport: { correlationId: correlationFromRequest(request) },
            })
            .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
          const items = yield* Effect.forEach(
            result.items,
            (binding) => {
              if (binding.authBindingId === undefined) {
                return Effect.succeed({});
              }
              return resolver
                .loadApiKeyBindingForAdministration({
                  authBindingId: binding.authBindingId,
                  principalId: resolved.principal.principalId,
                  tenantId: resolved.principal.tenantId,
                })
                .pipe(
                  Effect.flatMap((bindingState) =>
                    keys
                      .metadata(bindingState.providerSubjectId)
                      .pipe(Effect.map((metadata) => ({ bindingState, metadata }))),
                  ),
                  Effect.map(({ bindingState, metadata }) =>
                    withOptionalProperty(
                      withOptionalProperty(
                        {
                          authBindingId: binding.authBindingId,
                          expiresAt: metadata.expiresAt,
                          name: metadata.name,
                          start: metadata.start,
                        },
                        binding.createdAt !== undefined,
                        'createdAt',
                        metadata.createdAt,
                        {},
                      ),
                      binding.status !== undefined,
                      'enabled',
                      metadata.enabled,
                      binding.status === undefined
                        ? {}
                        : { cleanupPending: metadata.enabled !== (bindingState.status === 'active') },
                    ),
                  ),
                  Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)),
                );
            },
            { concurrency: 1 },
          );
          return yield* decodeResponse(
            SelfApiKeyListResponseSchema,
            { items, nextOffset: Option.getOrNull(result.nextOffset) },
            shellInternalProblem,
          );
        }),
      ),
    )
    .handle('issueManagedApiKey', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* issueManagedApiKeyHandler() {
          const { context, service } = yield* mutationContext(request, headers, callerContextOf(payload.scope));
          const input = withOptionalProperty(
            { ...context, managedPrincipalId: payload.principalId, managedScope: payload.scope },
            payload.name !== undefined,
            'name',
            payload.name,
            { requestHeaders: requestHeaders(request.headers) },
          );
          // A tenant-managed key may register a value the integration already holds; an agent key is always generated.
          return yield* (
            payload.scope === 'tenant-managed' && payload.secret !== undefined
              ? service.register({ ...input, suppliedSecret: payload.secret })
              : service.issue(input)
          ).pipe(managedKeyIssuanceResponse);
        }),
      ),
    )
    .handle('listManagedApiKeys', ({ payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* listManagedApiKeysHandler() {
          const resolved =
            payload.scope === 'company-agent' ? yield* demoAccountCaller(request) : yield* authenticated(request);
          const runtime = yield* ReadRuntime;
          const keys = yield* ApiKeyService;
          const resolver = yield* PrincipalResolver;
          // Two canonical carriers, one owner implementation: the tenant-managed list is decided in
          // the tenant context, the company-agent list in the exact named company (O7, O28).
          const transport = { correlationId: correlationFromRequest(request) };
          const result = yield* (
            payload.scope === 'company-agent'
              ? runtime.runRead({
                  input: payload,
                  principal: resolved.principal,
                  registration: companyManagedPrincipalsRead,
                  transport,
                })
              : runtime.runRead({
                  input: payload,
                  principal: resolved.principal,
                  registration: managedPrincipalsRead,
                  transport,
                })
          ).pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
          const items = yield* Effect.forEach(
            result.items,
            Effect.fn(function* loadManagedApiKey(item) {
              const authBindingId = item.authBindingId === undefined ? null : Option.getOrNull(item.authBindingId);
              // A partner this Shell does not declare is listed as a generic integration.
              const integrationKind = Option.getOrNull(item.integrationKind);
              const withPartner = <Row extends object>(row: Row) =>
                withOptionalProperty(
                  row,
                  isConnectorPartnerKind(integrationKind),
                  'integrationKind',
                  integrationKind,
                  {},
                );
              if (authBindingId === null) {
                return withPartner(
                  withOptionalProperty(
                    {
                      key: null,
                      kind: item.kind,
                      principalId: item.principalId,
                      principalStatus: item.principalStatus,
                    },
                    item.displayName !== undefined,
                    'displayName',
                    item.displayName,
                    {},
                  ),
                );
              }
              return yield* resolver
                .loadApiKeyBindingForAdministration({
                  authBindingId,
                  principalId: item.principalId,
                  tenantId: resolved.principal.tenantId,
                })
                .pipe(
                  Effect.flatMap((bindingState) =>
                    keys
                      .metadata(bindingState.providerSubjectId)
                      .pipe(Effect.map((metadata) => ({ bindingState, metadata }))),
                  ),
                  Effect.map(({ bindingState, metadata }) =>
                    withPartner({
                      displayName: item.displayName,
                      key: {
                        authBindingId,
                        bindingStatus: bindingState.status,
                        cleanupPending: metadata.enabled !== (bindingState.status === 'active'),
                        createdAt: metadata.createdAt,
                        enabled: metadata.enabled,
                        expiresAt: metadata.expiresAt,
                        name: metadata.name,
                        start: metadata.start,
                      },
                      kind: item.kind,
                      principalId: item.principalId,
                      principalStatus: item.principalStatus,
                    }),
                  ),
                  Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)),
                );
            }),
            { concurrency: 1 },
          );
          return yield* decodeResponse(
            ManagedApiKeyListResponseSchema,
            { items, nextOffset: Option.getOrNull(result.nextOffset) },
            shellInternalProblem,
          );
        }),
      ),
    )
    .handle('setSelfApiKeyStatus', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* setSelfKeyHandler() {
          const { context, service } = yield* mutationContext(request, headers);
          const response = yield* service
            .setStatus({
              ...payload,
              ...context,
            })
            .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
          return yield* decodeResponse(ApiKeyLifecycleResponseSchema, response, shellInternalProblem);
        }),
      ),
    )
    .handle('setManagedApiKeyStatus', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* setManagedKeyHandler() {
          const { context, service } = yield* mutationContext(request, headers, callerContextOf(payload.scope));
          const { principalId, scope, ...statusPayload } = payload;
          const response = yield* service
            .setStatus({
              ...statusPayload,
              ...context,
              managedPrincipalId: principalId,
              managedScope: scope,
            })
            .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
          return yield* decodeResponse(ApiKeyLifecycleResponseSchema, response, shellInternalProblem);
        }),
      ),
    )
    .handle('rotateSelfApiKey', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* rotateSelfKeyHandler() {
          const { context, service } = yield* mutationContext(request, headers);
          return yield* service
            .rotate(
              withOptionalProperty(context, payload.name !== undefined, 'name', payload.name, {
                oldAuthBindingId: payload.oldAuthBindingId,
                reason: payload.reason,
                requestHeaders: requestHeaders(request.headers),
              }),
            )
            .pipe(keyIssuanceResponse);
        }),
      ),
    )
    .handle('rotateManagedApiKey', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* rotateManagedKeyHandler() {
          const { context, service } = yield* mutationContext(request, headers, callerContextOf(payload.scope));
          const input = withOptionalProperty(
            { ...context, managedPrincipalId: payload.principalId, managedScope: payload.scope },
            payload.name !== undefined,
            'name',
            payload.name,
            {
              oldAuthBindingId: payload.oldAuthBindingId,
              reason: payload.reason,
              requestHeaders: requestHeaders(request.headers),
            },
          );
          return yield* (
            payload.scope === 'tenant-managed' && payload.secret !== undefined
              ? service.rotateRegistering({ ...input, suppliedSecret: payload.secret })
              : service.rotate(input)
          ).pipe(managedKeyIssuanceResponse);
        }),
      ),
    )
    .handle('startSupportImpersonation', ({ headers, payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* startSupportImpersonationHandler() {
          const idempotencyKey = yield* requiredIdempotencyKey(headers);
          const service = yield* SupportImpersonationService;
          const result = yield* service
            .start({
              idempotencyKey,
              reason: payload.reason,
              requestHeaders: requestHeaders(request.headers),
              targetPrincipalId: payload.targetPrincipalId,
            })
            .pipe(
              Effect.provideService(SupportImpersonationCorrelationId, correlationFromRequest(request)),
              Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)),
            );
          yield* forwardSetCookieHeaders(result.setCookieHeaders);
          return yield* decodeResponse(
            SupportImpersonationResponseSchema,
            {
              active: result.active,
              targetPrincipalId: result.targetPrincipalId,
            },
            shellInternalProblem,
          );
        }),
      ),
    )
    .handle('stopSupportImpersonation', ({ headers, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* stopSupportImpersonationHandler() {
          const idempotencyKey = yield* requiredIdempotencyKey(headers);
          const service = yield* SupportImpersonationService;
          const result = yield* service
            .stop({
              idempotencyKey,
              requestHeaders: requestHeaders(request.headers),
            })
            .pipe(
              Effect.provideService(SupportImpersonationCorrelationId, correlationFromRequest(request)),
              Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)),
            );
          yield* forwardSetCookieHeaders(result.setCookieHeaders);
          if (result.checkpointPending) {
            return yield* failIdentityProblem(shellCapabilityUnavailableProblem());
          }
          return yield* decodeResponse(
            SupportImpersonationResponseSchema,
            { active: result.active },
            shellInternalProblem,
          );
        }),
      ),
    );
});

const requireGatewayRelease = Effect.fn('ShellGateway.requireRelease')(function* requireGatewayReleaseEffect(
  compositionRevision?: string,
  /** For a browser-session endpoint: what to log when its document's release is refused. */
  caller?: { readonly endpoint: string; readonly headers: GatewayReleaseRefusalHeaders },
) {
  const authority = yield* ShellInstalledModuleCatalog;
  const catalog = yield* authority.load.pipe(
    observeGatewayPhase('gateway-release'),
    Effect.catchTags({
      InstalledModuleCatalogUnavailableError: () =>
        withShellGatewayReleaseDiagnostic(
          'catalog_unavailable',
          failGatewayProblem(
            withRefusalReason(gatewayAuthenticationUnavailableProblem(), 'installed_release_unavailable'),
          ),
        ),
    }),
  );
  if (
    (compositionRevision !== undefined && compositionRevision !== catalog.composition.revision) ||
    catalog.composition.shell.deployment.appId !== ultramodernDeliveryUnit.appId ||
    catalog.composition.shell.deployment.buildMarker !== ultramodernDeliveryUnit.buildMarker
  ) {
    if (caller !== undefined) {
      yield* Effect.logInfo('gateway release refused').pipe(
        Effect.annotateLogs({
          ...gatewayReleaseRefusal({
            currentRevision: catalog.composition.revision,
            endpoint: caller.endpoint,
            headers: caller.headers,
            sentRevision: compositionRevision ?? null,
          }),
          shellBuildCurrent: catalog.composition.shell.deployment.buildMarker === ultramodernDeliveryUnit.buildMarker,
        }),
      );
    }
    return yield* withShellGatewayReleaseDiagnostic(
      compositionRevision !== undefined && compositionRevision !== catalog.composition.revision
        ? 'composition_revision_mismatch'
        : 'shell_marker_mismatch',
      failGatewayProblem(
        extendedProblemDetails(
          'GatewayReloadRequiredProblem',
          'The document release is no longer admitted. Reload to continue.',
          409,
          'Reload required',
          'https://ontos.dev/problems/gateway-reload-required',
          { reason: 'release_changed' as const, reloadRequired: true as const },
        ),
      ),
    );
  }
  return catalog.composition.revision;
});

/**
 * A storefront client's API key is accepted only by the token endpoint, so its secret can neither reach an owner nor
 * mint a customer context around the Commerce Storefront API.
 */
const refuseStorefrontClientKey = Effect.fn('ShellGateway.refuseStorefrontClientKey')(
  function* refuseStorefrontClientKey(identity: { readonly principalId: string; readonly tenantId: string }) {
    const storefrontClient = yield* (yield* StorefrontClientAdmission)
      .isStorefrontClient(identity)
      .pipe(
        Effect.catchTag('StorefrontClientUnavailable', () =>
          failApiKeyGatewayProblem(gatewayAuthenticationUnavailableProblem()),
        ),
      );
    return storefrontClient ? yield* failApiKeyGatewayProblem(gatewayForbiddenProblem()) : yield* Effect.void;
  },
);

/** The same refusal for the delegated caller; what else is wrong with the key is the delegation's own decision. */
const refuseStorefrontClientCaller = Effect.fn('ShellGateway.refuseStorefrontClientCaller')(
  function* refuseStorefrontClientCaller(providerKeyId: string) {
    return yield* (yield* PrincipalResolver).resolveBetterAuthApiKey(providerKeyId).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          Predicate.isTagged(error, 'PrincipalResolverUnavailableError')
            ? failApiKeyGatewayProblem(gatewayAuthenticationUnavailableProblem())
            : Effect.void,
        onSuccess: refuseStorefrontClientKey,
      }),
    );
  },
);

/**
 * Verifies an integration API key and resolves its subject. The subject's operational scope is resolved by Core
 * before a requested company is admitted, so a scoped key never selects a company outside its own scope.
 */
const resolveApiKeyGatewayPrincipal = Effect.fn('ShellGateway.resolveApiKeyPrincipal')(function* resolveApiKeyPrincipal(
  rawKey: string | undefined,
  requestedLegalEntityId?: string,
) {
  const keys = yield* ApiKeyService;
  const resolver = yield* PrincipalResolver;
  if (rawKey === undefined || rawKey.trim().length === 0) {
    return yield* failApiKeyGatewayProblem(gatewayAuthenticationRequiredProblem());
  }
  const verified = yield* keys.verify(rawKey).pipe(
    observeGatewayPhase('key-verify'),
    Effect.catch((error) => failApiKeyGatewayProblem(apiKeyProviderGatewayProblem(error))),
  );
  // A module credential acts only through the delegated endpoint, which names the subject it acts for.
  yield* admitIntegrationCredential(verified.providerKeyId).pipe(
    Effect.catchTag('GatewayDelegationError', (error) =>
      failApiKeyGatewayProblem(
        error.code === 'forbidden' ? gatewayForbiddenProblem() : gatewayAuthenticationUnavailableProblem(),
      ),
    ),
  );
  const identity = yield* resolver.resolveBetterAuthApiKey(verified.providerKeyId).pipe(
    observeGatewayPhase('principal-resolve'),
    Effect.catch((error) => pipe(error, principalResolutionGatewayProblem, failApiKeyGatewayProblem)),
  );
  const principal = withOptionalProperty(
    {
      authBindingId: identity.authBindingId,
      authContextRef: `better-auth-api-key:${verified.providerKeyId}`,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key' as const,
      principalId: identity.principalId,
      tenantId: identity.tenantId,
    },
    requestedLegalEntityId !== undefined,
    'legalEntityId',
    requestedLegalEntityId,
    {},
  );
  const platformKeys = yield* PlatformWorkloadKeyAdmission;
  const scopeResolver = yield* OperationalScopeResolver;
  const random = yield* SecureRandom.SecureRandom;
  const correlationId = yield* random.uuidV4();
  // Three independent reads about the resolved principal: they run at once and are judged in order, so the caller is
  // refused for the same reason as when they were read one after another.
  const [storefrontClient, workloadKey, resolvedScope] = yield* Effect.all(
    [
      Effect.exit(refuseStorefrontClientKey(identity)),
      Effect.exit(
        platformKeys.admit({
          legalEntityId: requestedLegalEntityId ?? null,
          principalId: identity.principalId,
          providerKeyId: verified.providerKeyId,
          tenantId: identity.tenantId,
        }),
      ),
      Effect.exit(scopeResolver.resolve({ correlationId, legalEntityScope: 'optional', principal })),
    ],
    { concurrency: 3 },
  );
  yield* storefrontClient;
  // An internal workload principal acts only with the key the platform issued it for this release.
  yield* workloadKey.pipe(
    Effect.catchTag('GatewayDelegationError', (error) =>
      failApiKeyGatewayProblem(
        error.code === 'forbidden'
          ? withRefusalReason(gatewayForbiddenProblem(), error.reason)
          : withRefusalReason(gatewayAuthenticationUnavailableProblem(), error.reason),
      ),
    ),
  );
  const scope = yield* resolvedScope.pipe(
    Effect.catch((error) =>
      failApiKeyGatewayProblem(
        Predicate.isTagged(error, 'OperationContextUnavailable')
          ? gatewayAuthorizationUnavailableProblem()
          : gatewayForbiddenProblem(),
      ),
    ),
  );
  if (requestedLegalEntityId !== undefined) {
    yield* validateAuthorizedLegalEntity({
      legalEntityId: requestedLegalEntityId,
      scope,
    }).pipe(
      Effect.catch((error) =>
        failApiKeyGatewayProblem(
          Predicate.isTagged(error, 'LegalEntitySelectionUnavailableError')
            ? gatewayAuthorizationUnavailableProblem()
            : gatewayForbiddenProblem(),
        ),
      ),
    );
  }
  return { keyExpiresAt: verified.expiresAt ?? null, principal, principalKind: identity.principalKind };
});

const LIVE_LEGAL_ENTITY_HEADER = 'x-ontos-legal-entity-id';
const LIVE_AUDIENCES_HEADER = 'x-ontos-live-audiences';
const LIVE_AUDIENCE = /^[a-z][a-z0-9-]{0,99}$/u;
const MAX_LIVE_AUDIENCES = 8;

/**
 * What a storefront server's live-changes connection may hear about: its integration API key (`x-api-key`) acting for
 * its company (`x-ontos-legal-entity-id`), and the owner APIs it names (`x-ontos-live-audiences`), each of which the key
 * must obtain a gateway context for, exactly as the API-key read relay admits it. One the issuer refuses refuses the
 * connection: a storefront that trusted the stream for an owner it never hears about would keep that owner's old answers.
 */
const resolveApiKeyLiveChangeScope = Effect.fn('Shell.resolveApiKeyLiveChangeScope')(
  function* resolveApiKeyLiveChangeScopeEffect(rawKey: string, headers: RequestHeaders) {
    const legalEntityId = headerValue(headers, LIVE_LEGAL_ENTITY_HEADER);
    const audiences = [...new Set((headerValue(headers, LIVE_AUDIENCES_HEADER) ?? '').split(','))].filter((audience) =>
      LIVE_AUDIENCE.test(audience),
    );
    if (legalEntityId === undefined || audiences.length === 0 || audiences.length > MAX_LIVE_AUDIENCES) {
      return Option.none<LiveScope>();
    }
    const [catalog, { principal }] = yield* Effect.all(
      [captureShellRelease(), resolveApiKeyGatewayPrincipal(rawKey, legalEntityId)],
      { concurrency: 2 },
    );
    yield* Effect.forEach(
      audiences,
      (audience) =>
        issueGatewayContextAssertion({ audience, compositionRevision: catalog.composition.revision, principal }),
      { concurrency: MAX_LIVE_AUDIENCES, discard: true },
    );
    return Option.some<LiveScope>({
      allowedApps: new Set(audiences),
      legalEntityId,
      moduleApps: new Map(
        catalog.contracts.map((contract) => [contract.manifest.module.id, contract.deployment.appId]),
      ),
      principalId: principal.principalId,
      tenantId: principal.tenantId,
    });
  },
);

/** The demo storefront access token the Storefront API edge relays a live-changes connection with. */
const LIVE_STOREFRONT_ACCESS_HEADER = 'x-ontos-storefront-access-token';
/** The only module whose credential relays a storefront's live-changes connection. */
const STOREFRONT_EDGE_APP_ID = 'commerce-storefront-api';
/** The owners a demo storefront shares answers of, and so may hear about. */
const STOREFRONT_LIVE_AUDIENCES: ReadonlySet<string> = new Set(['catalog', 'commerce-market-catalog', 'merchandise']);

const storefrontLiveRefusal = (error: { readonly code: string }) =>
  Match.value(error.code).pipe(
    Match.when('authentication_required', () => gatewayAuthenticationRequiredProblem()),
    Match.when('unavailable', () => gatewayAuthenticationUnavailableProblem()),
    Match.orElse(() => gatewayForbiddenProblem()),
  );

/**
 * Demo divergence: a demo storefront's live-changes connection, relayed by the Storefront API edge once the edge has
 * admitted it like any storefront request (access token, module state, Channel, current application, registered
 * origin). The edge calls with its own module credential (`x-api-key`) and the storefront's access token; Shell checks
 * the token as the subject of that module's delegation (signature, release, the client still admitted) and scopes the
 * stream to the token's company and the storefront owners it names.
 */
const resolveStorefrontLiveChangeScope = Effect.fn('Shell.resolveStorefrontLiveChangeScope')(
  function* resolveStorefrontLiveChangeScopeEffect(
    rawKey: string,
    accessToken: Redacted.Redacted,
    headers: RequestHeaders,
  ) {
    const audiences = [...new Set((headerValue(headers, LIVE_AUDIENCES_HEADER) ?? '').split(','))].filter((audience) =>
      STOREFRONT_LIVE_AUDIENCES.has(audience),
    );
    if (audiences.length === 0) {
      return Option.none<LiveScope>();
    }
    const verified = yield* (yield* ApiKeyService)
      .verify(rawKey)
      .pipe(Effect.catch((error) => failApiKeyGatewayProblem(apiKeyProviderGatewayProblem(error))));
    const bindings = yield* loadGatewayModuleBindings.pipe(
      Effect.catch((error) =>
        Effect.logWarning('Storefront live changes: the module bindings are unavailable', error).pipe(
          Effect.andThen(failApiKeyGatewayProblem(gatewayAuthenticationUnavailableProblem())),
        ),
      ),
    );
    const binding = bindings.find((candidate) => candidate.providerKeyId === verified.providerKeyId);
    if (binding?.sourceAppId !== STOREFRONT_EDGE_APP_ID) {
      return yield* failApiKeyGatewayProblem(gatewayForbiddenProblem());
    }
    const [catalog, namespaces] = yield* Effect.all(
      [
        captureShellRelease(),
        delegationNamespaceRegistryEffect.pipe(
          Effect.catch((error) =>
            Effect.logWarning('Storefront live changes: the authentication namespaces are unavailable', error).pipe(
              Effect.andThen(failApiKeyGatewayProblem(gatewayAuthenticationUnavailableProblem())),
            ),
          ),
        ),
      ],
      { concurrency: 2 },
    );
    const currentDate = DateTime.toDateUtc(yield* DateTime.now);
    const admitted = yield* admitAssertionSubject({
      assertion: accessToken,
      binding,
      currentDate,
      now: Math.floor(currentDate.getTime() / 1000),
      requestedCompositionRevision: catalog.composition.revision,
    }).pipe(
      Effect.provideService(AuthenticationNamespaceRegistry, namespaces),
      Effect.catchTag('GatewayDelegationError', (error) => error.pipe(storefrontLiveRefusal, failApiKeyGatewayProblem)),
    );
    const { legalEntityId, principalId, tenantId } = admitted.principal;
    if (legalEntityId === undefined) {
      return Option.none<LiveScope>();
    }
    return Option.some<LiveScope>({
      allowedApps: new Set(audiences),
      legalEntityId,
      moduleApps: new Map(
        catalog.contracts.map((contract) => [contract.manifest.module.id, contract.deployment.appId]),
      ),
      principalId,
      tenantId,
    });
  },
);

/**
 * What one live-changes connection may hear about: the session's tenant and selected legal entity, and the module
 * APIs its composition admits (the same gateway audiences the document gets); a storefront server's API key instead
 * hears the owner APIs it names (`resolveApiKeyLiveChangeScope`). Resolved once per connection; the connection ends
 * after its maximum age, so a revoked permission stops reaching the browser within minutes.
 */
const resolveLiveChangeScopeOrProblem = Effect.fn('Shell.resolveLiveChangeScope')(
  function* resolveLiveChangeScopeEffect(request: RequestWithHeaders) {
    const rawKey = headerValue(request.headers, 'x-api-key');
    const storefrontAccessToken = headerValue(request.headers, LIVE_STOREFRONT_ACCESS_HEADER);
    if (rawKey !== undefined && storefrontAccessToken !== undefined) {
      return yield* resolveStorefrontLiveChangeScope(rawKey, Redacted.make(storefrontAccessToken), request.headers);
    }
    if (rawKey !== undefined) {
      return yield* resolveApiKeyLiveChangeScope(rawKey, request.headers);
    }
    const session = yield* requireAuthenticatedShellContext(request.headers);
    const { principal } = session;
    if (!hasCompanyScope(principal)) {
      return Option.none<LiveScope>();
    }
    const catalog = yield* captureShellRelease();
    const governedReads = yield* ShellGovernedReads;
    const composition = yield* governedReads
      .composition({ correlationId: correlationFromRequest(request), principal })
      .pipe(Effect.provideService(CapturedShellCompositionCatalog, catalog));
    if (composition.state !== 'available') {
      return Option.none<LiveScope>();
    }
    return Option.some<LiveScope>({
      allowedApps: new Set([...composition.gatewayAudiences, SHELL_APP]),
      legalEntityId: principal.legalEntityId,
      moduleApps: new Map(
        catalog.contracts.map((contract) => [contract.manifest.module.id, contract.deployment.appId]),
      ),
      principalId: principal.principalId,
      tenantId: principal.tenantId,
    });
  },
);

const liveScopeStatus = (error: { readonly _tag: string }): LiveScopeUnavailable['status'] => {
  if (
    Predicate.isTagged(error, 'ShellAuthenticationRequiredProblem') ||
    Predicate.isTagged(error, 'GatewayAuthenticationRequiredProblem')
  ) {
    return 401;
  }
  return Predicate.isTagged(error, 'GatewayForbiddenProblem') ? 403 : 503;
};
const liveScopeFailure = (error: { readonly _tag: string }) =>
  new LiveScopeUnavailable({ status: liveScopeStatus(error) });

/** No company context or no available composition: nothing to subscribe to. */
const liveScopeOrRefusal = Option.match({
  onNone: () => Effect.fail(new LiveScopeUnavailable({ status: 409 })),
  onSome: (scope: LiveScope) => Effect.succeed(scope),
});

/** Mints a subject's gateway context for an integration API key; a module credential is never such a key. */
export const issueApiKeyContext = Effect.fn('ShellGateway.issueApiKeyContext')(function* issueApiKeyContextEffect(
  payload: ApiKeyGatewayContextRequest,
  rawKey: string | undefined,
  request: RequestWithHeaders,
) {
  const compositionRevision = yield* requireGatewayRelease(payload.compositionRevision);
  const { principal } = yield* resolveApiKeyGatewayPrincipal(rawKey, payload.legalEntityId);
  return yield* issueGatewayContextAssertion({
    audience: payload.audience,
    compositionRevision,
    principal,
  }).pipe(
    observeGatewayPhase('assertion-issue'),
    Effect.tapError((error) => logGatewayIssuerFailure('api_key', request, error)),
    Effect.catch((error) => pipe(error, gatewayIssuerProblem, failGatewayProblem)),
  );
});
/** Core Media ingest and own-upload metadata opt into tenant API keys; a supplied key never falls back to a session. */
const resolveCoreMediaIngressPrincipal = Effect.fn('CoreMedia.resolveIngressPrincipal')(function* resolveIngress(
  request: RequestWithHeaders,
) {
  const rawKey = headerValue(request.headers, 'x-api-key');
  if (rawKey !== undefined) {
    yield* noStore;
    const legalEntityId = headerValue(request.headers, 'x-legal-entity-id');
    // The key is judged first: the company header of a caller whose key is not accepted is never answered about.
    const malformedLegalEntityId =
      legalEntityId !== undefined && !Schema.is(Schema.String.check(Schema.isUUID()))(legalEntityId);
    const identity = yield* resolveApiKeyGatewayPrincipal(
      rawKey,
      malformedLegalEntityId ? undefined : legalEntityId,
    ).pipe(
      Effect.mapError((error): IdentityProblem =>
        Match.value(error).pipe(
          Match.tags({
            GatewayAuthenticationRequiredProblem: apiKeyAuthenticationRequiredProblem,
            GatewayForbiddenProblem: shellTargetForbiddenProblem,
            GatewayRateLimitedProblem: identityApiKeyRateLimitedProblem,
            GatewayUnavailableProblem: shellCapabilityUnavailableProblem,
          }),
          Match.exhaustive,
        ),
      ),
    );
    // Native API-key resolution excludes Core system principals; never create their attestation at this edge.
    if (identity.principalKind !== 'integration' && identity.principalKind !== 'service') {
      return yield* failIdentityProblem(shellTargetForbiddenProblem());
    }
    if (malformedLegalEntityId) {
      return yield* failIdentityProblem(shellPolicyUnprocessableProblem());
    }
    const principal: TrustedPrincipalContext = identity.principal;
    return { principal };
  }
  const authentication = yield* AuthenticationService;
  const resolved = yield* authentication
    .resolveTenantContext(requestHeaders(request.headers))
    .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
  yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
  if (resolved.state !== 'authenticated') {
    return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
  }
  return { principal: resolved.principal };
});

/** Forward the caller’s safe correlation ID to the owner; defect logs prefer the edge request ID. */
const symmyCorrelationId = Effect.fn('SymmyIngress.correlationId')(function* symmyCorrelation(
  request: HttpServerRequest.HttpServerRequest,
  destination: 'owner' | 'log',
) {
  const rawKey = request.headers['x-api-key']?.trim();
  const containsKey = (value: string) => rawKey !== undefined && rawKey.length > 0 && value.includes(rawKey);
  const callerId = request.headers['x-correlation-id'];
  if (destination === 'owner' && callerId !== undefined && isValidRequestId(callerId) && !containsKey(callerId)) {
    return callerId;
  }
  const requestId = authenticationRequestId(new Headers(request.headers));
  const span = Option.getOrUndefined(yield* Effect.option(Effect.currentSpan));
  const traceId = span?.traceId;
  const safeTraceId = traceId !== undefined && !containsKey(traceId) ? traceId : undefined;
  return requestId === 'missing' || requestId === 'invalid' || containsKey(requestId) ? safeTraceId : requestId;
});

/** Verifies the caller's key and resolves its Integration Principal: once for every assertion acquired with it. */
const resolveSymmyCaller = Effect.fn('ShellGateway.resolveSymmyCaller')(function* resolveSymmyCaller(
  rawKey: string,
  legalEntityId?: string,
) {
  const { keyExpiresAt, principal, principalKind } = yield* resolveApiKeyGatewayPrincipal(rawKey, legalEntityId);
  return principalKind === 'integration'
    ? { keyExpiresAt, principal, principalKind }
    : yield* Effect.fail(gatewayForbiddenProblem());
});
type SymmyCaller = Effect.Success<ReturnType<typeof resolveSymmyCaller>>;

/**
 * Refuses a verified key that ended since. Between its verification and a mint a caller may wait for another unit's
 * proof and for an owner; the mint itself reads the key's binding, principal and workload again, but not its end.
 */
const requireUnexpiredSymmyKey = Effect.fn('ShellGateway.requireUnexpiredSymmyKey')(function* requireUnexpiredKey({
  keyExpiresAt,
}: SymmyCaller) {
  return keyExpiresAt !== null && keyExpiresAt <= (yield* Clock.currentTimeMillis)
    ? yield* failApiKeyGatewayProblem(gatewayAuthenticationRequiredProblem())
    : yield* Effect.void;
});

const mintSymmyOwnerAssertion = Effect.fn('ShellGateway.mintSymmyOwnerAssertion')(function* mintSymmyOwner(
  caller: SymmyCaller,
  input: { readonly audience: string; readonly legalEntityId?: string },
  compositionRevision?: string,
  routeProof?: SymmyRouteScopeProof,
) {
  const { principal, principalKind } = caller;
  const revision = yield* requireGatewayRelease(compositionRevision).pipe(
    Effect.catchTags({
      GatewayReloadRequiredProblem: () => Effect.fail(symmyUnavailableProblem),
      GatewayUnavailableProblem: () => Effect.fail(symmyUnavailableProblem),
    }),
  );
  yield* requireUnexpiredSymmyKey(caller);
  let assertion: Effect.Success<ReturnType<typeof issueGatewayContextAssertion>>;
  if (routeProof === undefined) {
    const issue =
      input.audience === 'symmy-integration'
        ? issueSymmyGatewayContextAssertion({ compositionRevision: revision, principal, principalKind })
        : issueGatewayContextAssertion({ audience: input.audience, compositionRevision: revision, principal });
    assertion = yield* issue.pipe(Effect.catchTag('GatewayIssuerError', () => Effect.fail(symmyUnavailableProblem)));
  } else {
    assertion = yield* issueSymmyRouteScopeAssertion(
      routeProof,
      withOptionalProperty(
        { audience: input.audience, principal },
        input.legalEntityId !== undefined,
        'legalEntityId',
        input.legalEntityId,
        {},
      ),
    ).pipe(
      Effect.catchTag('GatewayDelegationError', (error) =>
        Effect.fail(error.code === 'forbidden' ? gatewayForbiddenProblem() : symmyUnavailableProblem),
      ),
    );
  }
  return {
    apiBaseUrl: assertion.apiBaseUrl,
    assertion: Redacted.make(assertion.token),
    compositionRevision: assertion.compositionRevision,
  };
});

/** Resolves a route with its owner for a caller whose key was verified before it waited for its turn to ask. */
const proveSymmyIngressRoute = Effect.fn('ShellGateway.proveSymmyIngressRoute')(function* proveSymmyRoute(
  caller: SymmyCaller,
  request: HttpServerRequest.HttpServerRequest,
  compositionRevision: string,
  routeRequest: typeof SymmyRouteContextRequestSchema.Encoded,
) {
  yield* requireGatewayRelease(compositionRevision).pipe(
    Effect.catchTags({
      GatewayReloadRequiredProblem: () => Effect.fail(symmyUnavailableProblem),
      GatewayUnavailableProblem: () => Effect.fail(symmyUnavailableProblem),
    }),
  );
  yield* requireUnexpiredSymmyKey(caller);
  const proof = yield* acquireSymmyRouteScopeProof({
    compositionRevision,
    principal: caller.principal,
    requestCorrelation: (yield* symmyCorrelationId(request, 'owner')) ?? 'missing',
    routeRequest,
  }).pipe(
    Effect.catchTag('GatewayDelegationError', (error) =>
      Effect.fail(error.code === 'forbidden' ? gatewayForbiddenProblem() : symmyUnavailableProblem),
    ),
  );
  const route = yield* readSymmyRouteScope(proof).pipe(
    Effect.catchTag('GatewayDelegationError', () => Effect.fail(symmyUnavailableProblem)),
  );
  return { proof, route };
});

export const admitSymmyIngress = Effect.fn('ShellGateway.admitSymmyIngress')(function* admitSymmyIngressEffect(
  rawKey: string,
  request: HttpServerRequest.HttpServerRequest,
  /** The Symmy endpoint being admitted, whose tenant-local workload is checked before its request is decoded. */
  endpoint: string,
) {
  const admitted = yield* resolveSymmyCaller(rawKey);
  yield* requireSymmyRouteWorkload(admitted.principal, endpoint).pipe(
    Effect.catchTag('GatewayDelegationError', (error) =>
      Effect.fail(error.code === 'forbidden' ? gatewayForbiddenProblem() : symmyUnavailableProblem),
    ),
  );
  const admission = yield* mintSymmyOwnerAssertion(admitted, { audience: 'symmy-integration' });
  const random = yield* SecureRandom.SecureRandom;
  const context =
    yield* Effect.context<
      Effect.Services<
        ReturnType<typeof resolveSymmyCaller | typeof mintSymmyOwnerAssertion | typeof proveSymmyIngressRoute>
      >
    >();
  const routes = symmyProvenRoutes();
  const prove = (caller: SymmyCaller, routeRequest: typeof SymmyRouteContextRequestSchema.Encoded) =>
    routes.provenFor(
      routeRequest,
      proveSymmyIngressRoute(caller, request, admission.compositionRevision, routeRequest),
    );
  const acquireRoute = Effect.fn('ShellGateway.acquireSymmyRouteAssertion')(function* acquireRouteAssertion(
    input: typeof SymmyRouteContextRequestSchema.Encoded,
  ) {
    const caller = yield* resolveSymmyCaller(rawKey);
    const proven = yield* prove(caller, input);
    const { proof, route } = proven;
    const target = withOptionalProperty(
      { audience: 'symmy-integration' },
      route.legalEntityId !== undefined,
      'legalEntityId',
      route.legalEntityId,
      {},
    );
    const assertion = yield* mintSymmyOwnerAssertion(caller, target, admission.compositionRevision, proof);
    yield* routes.select(input, proven);
    return { ...assertion, route };
  });
  const acquireOwner = Effect.fn('ShellGateway.acquireSymmyReadAssertion')(function* acquireOwnerAssertion(input: {
    readonly audience: string;
    readonly legalEntityId?: string;
  }) {
    const selected = yield* routes.selected();
    const routeAdmission = decideSymmyOwnerRouteAdmission(selected.request, input);
    if (routeAdmission.kind === 'unscoped') {
      const caller = yield* resolveSymmyCaller(rawKey, input.legalEntityId);
      return yield* mintSymmyOwnerAssertion(caller, input, admission.compositionRevision);
    }
    if (routeAdmission.kind === 'refused') {
      return yield* Effect.fail(gatewayForbiddenProblem());
    }
    const caller = yield* resolveSymmyCaller(rawKey);
    const proof = Option.isSome(selected.proof)
      ? selected.proof.value
      : (yield* prove(caller, routeAdmission.routeRequest)).proof;
    return yield* mintSymmyOwnerAssertion(caller, input, admission.compositionRevision, proof);
  });
  return {
    ...admission,
    acquireOwnerAssertion: (input: { readonly audience: string; readonly legalEntityId?: string }) =>
      acquireOwner(input).pipe(Effect.provide(context)),
    acquireRouteAssertion: (input: typeof SymmyRouteContextRequestSchema.Encoded) =>
      acquireRoute(input).pipe(Effect.provide(context)),
    newRequestIdentifier: random.uuidV4(),
  };
});

/** Every Symmy handler receives its admitted caller from here, before any part of its request is decoded. */
export const SymmyIngressAuthenticationLive = Layer.effect(
  SymmyAuthentication,
  Effect.gen(function* configureSymmyAuthentication() {
    const ingress = yield* SymmyIngress;
    return {
      apiKey: (httpEffect, { credential, endpoint }) =>
        httpEffect.pipe(
          Effect.provideServiceEffect(SymmyAdmittedCaller, admitSymmyCaller(ingress, credential, endpoint.identifier)),
        ),
    };
  }),
);

export const SymmyIngressDefectLive = Layer.succeed(
  SymmyDefectBoundary,
  Effect.fn('SymmyIngress.sanitizeDefect')(function* sanitizeSymmyIngressDefect(operation) {
    if (!(yield* SymmyHostMount)) {
      return yield* Effect.fail(symmyRouteNotFoundProblem);
    }
    const correlationId = yield* symmyCorrelationId(yield* HttpServerRequest.HttpServerRequest, 'log');
    return yield* recoverUnexpectedDefect(
      { headers: { 'x-correlation-id': correlationId } },
      'Unexpected Symmy ingress defect',
      () => Effect.fail(symmyInternalProblem),
      // Defect values and annotations can contain credentials. Retain every reason's classification.
      (cause) => ({ reasons: cause.reasons.map((reason) => reason._tag) }),
    )(operation);
  }),
);

/** The reason code of a key the provider could not verify, when the provider (not the key) is at fault. */
const apiKeyProviderRefusalReason = (error: ApiKeyProviderError): GatewayRefusalReason | null =>
  Match.value(error).pipe(
    Match.tags({
      ApiKeyCredentialInvalidError: () => null,
      ApiKeyProviderUnavailableError: () => 'key_provider_unavailable' as const,
      ApiKeyRateLimitedError: () => null,
      ApiKeyStateInconsistentError: () => 'key_state_inconsistent' as const,
    }),
    Match.exhaustive,
  );
/** API key resolution answers 401, 403, 429 or 503; only the first two are a decision about the key. */
const paymentRouteRefusalOfGatewayProblem = (gatewayProblem: {
  readonly status: number;
}): PaymentRouteRefused['reason'] => {
  if (gatewayProblem.status === 401) {
    return 'unauthenticated';
  }
  return gatewayProblem.status === 403 ? 'forbidden' : 'unavailable';
};

/**
 * Payment gateway relay authority (#1157): the API key is verified fresh, the integration principal and its
 * workloads are re-read natively, the binding route comes from Payment's protected Read, and the issued
 * assertion is scoped to the one route operation of the requested workload. A fresh assertion (and JTI) is
 * issued for every HTTP attempt.
 */
const authorizePaymentRoute = Effect.fn('ShellGateway.authorizePaymentRoute')(function* authorizePaymentRoute(
  input: PaymentRouteAuthorizationInput,
  request: HttpServerRequest.HttpServerRequest,
) {
  const { principal, principalKind } = yield* resolveApiKeyGatewayPrincipal(Redacted.value(input.apiKey)).pipe(
    Effect.catch((error) => paymentRouteRefused(paymentRouteRefusalOfGatewayProblem(error))),
  );
  if (principalKind !== 'integration') {
    return yield* paymentRouteRefused('forbidden');
  }
  const compositionRevision = yield* requireGatewayRelease().pipe(
    Effect.catchTags({
      GatewayReloadRequiredProblem: () => paymentRouteRefused('unavailable'),
      GatewayUnavailableProblem: () => paymentRouteRefused('unavailable'),
    }),
  );
  const scoped = yield* Effect.gen(function* routeScopedAssertion() {
    const proof = yield* acquirePaymentRouteScopeProof({
      compositionRevision,
      notificationPath: input.notificationPath,
      principal,
      requestCorrelation: correlationFromRequest(request),
      routeKey: input.routeKey,
      workload: input.workload,
    });
    return yield* issuePaymentRouteScopeAssertion(proof, { principal });
  }).pipe(Effect.catchTag('PaymentRouteScopeError', (error) => paymentRouteRefused(error.code)));
  const baseUrl = yield* resolvePaymentOwnerReleaseBase(scoped.assertion.apiBaseUrl).pipe(
    Effect.catchTag('PaymentOwnerReleaseRefused', () => paymentRouteRefused('unavailable')),
  );
  return {
    assertion: Redacted.make(scoped.assertion.token),
    baseUrl,
    compositionRevision: scoped.assertion.compositionRevision,
    route: scoped.route,
  };
});

/** Shell's defect seam for the relay groups: only reason classes are logged, never values or annotations. */
export const PaymentGatewayDefectSeamLive = Layer.succeed(PaymentGatewayDefectSeam, {
  recover: (message, fail) => recoverUnexpectedDefect({ headers: {} }, message, fail, describePaymentGatewayDefect),
});

const gatewayContextGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'gatewayContext', (handlers) =>
  handlers
    .handle('issueGatewayContext', ({ payload, request }) =>
      Effect.gen(function* issueGatewayContextHandler() {
        yield* noStore;
        yield* requireGatewayRelease(payload.compositionRevision, {
          endpoint: 'auth/gateway-context',
          headers: { referer: request.headers['referer'], 'user-agent': request.headers['user-agent'] },
        });
        const authentication = yield* AuthenticationService;
        const sessionResult = yield* authentication
          .resolveShellContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, gatewayAuthenticationProblem, failGatewayProblem)));
        yield* forwardSetCookieHeaders(sessionResult.setCookieHeaders);
        if (sessionResult.state !== 'authenticated' && sessionResult.state !== 'tenant_authenticated') {
          return yield* failGatewayProblem(gatewayAuthenticationRequiredProblem());
        }
        if (payload.legalEntityId !== undefined && payload.legalEntityId !== sessionResult.principal.legalEntityId) {
          return yield* failGatewayProblem(gatewayForbiddenProblem());
        }

        const catalog = yield* (yield* ShellInstalledModuleCatalog).load.pipe(
          Effect.catchTag('InstalledModuleCatalogUnavailableError', () => failGatewayProblem(gatewayInternalProblem())),
        );
        // A tenant-level module takes no company (D23-G51): its assertion carries the person's tenant only.
        const principal = isTenantLevelAudience(catalog.composition.modules, payload.audience)
          ? withoutSelectedLegalEntity(sessionResult.principal)
          : sessionResult.principal;

        return yield* issueGatewayContextAssertion({
          audience: payload.audience,
          compositionRevision: payload.compositionRevision,
          principal,
        }).pipe(
          observeGatewayPhase('assertion-issue'),
          Effect.tapError((error) => logGatewayIssuerFailure('session', request, error)),
          Effect.catch((error) => pipe(error, gatewayIssuerProblem, failGatewayProblem)),
        );
      }).pipe(
        withGatewayTimings,
        recoverUnexpectedDefect(request, 'Unexpected Shell gateway assertion defect', () =>
          failGatewayProblem(gatewayInternalProblem()),
        ),
      ),
    )
    .handle('issueApiKeyGatewayContext', ({ headers, payload, request }) =>
      Effect.gen(function* issueApiKeyGatewayContextHandler() {
        yield* noStore;
        return yield* issueApiKeyContext(payload, headers['x-api-key'], request);
      }).pipe(
        withGatewayTimings,
        recoverUnexpectedDefect(request, 'Unexpected API-key gateway assertion defect', () =>
          failGatewayProblem(gatewayInternalProblem()),
        ),
      ),
    )
    .handle('issueDelegatedGatewayContext', ({ headers, payload, request }) =>
      // One mint resolves each key and asks each identity question once (`withAdmissionReads`).
      withAdmissionReads(
        Effect.gen(function* issueDelegatedGatewayContextHandler() {
          // A refusal before the issuer runs: one warning, and its reason in the problem the caller receives. Nothing
          // here is authenticated yet, so the warning names no calling module and no tenant from the request body.
          const refuse = <Problem extends GatewayContextProblem>(
            refusedProblem: Problem,
            reason: GatewayRefusalReason,
          ) =>
            logDelegationRefusal({
              audience: payload.audience,
              context: {},
              reason,
              status: refusedProblem._tag,
            }).pipe(Effect.andThen(failApiKeyGatewayProblem(withRefusalReason(refusedProblem, reason))));
          yield* requireGatewayRelease(payload.compositionRevision).pipe(
            Effect.catch((releaseError) =>
              releaseError.reason === undefined ? Effect.fail(releaseError) : refuse(releaseError, releaseError.reason),
            ),
          );
          const keys = yield* ApiKeyService;
          const rawKey = headers['x-api-key'];
          if (rawKey === undefined || rawKey.trim().length === 0) {
            return yield* failApiKeyGatewayProblem(gatewayAuthenticationRequiredProblem());
          }
          const verified = yield* keys.verify(rawKey).pipe(
            Effect.catch((error) => {
              const reason = apiKeyProviderRefusalReason(error);
              return reason === null
                ? failApiKeyGatewayProblem(apiKeyProviderGatewayProblem(error))
                : refuse(apiKeyProviderGatewayProblem(error), reason);
            }),
          );
          yield* refuseStorefrontClientCaller(verified.providerKeyId);
          // Only the finite Privacy dispatch resolves the original human at Privacy. The issuer
          // independently checks the authenticated module binding and the native dispatch evidence.
          const delegationNamespaceRegistry = yield* (
            Schema.is(GatewayPrivacyDispatchSubjectSchema)(payload.subject)
              ? privacyDispatchOriginatorNamespaces
              : delegationNamespaceRegistryOf(verified.providerKeyId)
          ).pipe(
            Effect.catchTag('GatewayDelegationError', (error) =>
              refuse(gatewayAuthenticationUnavailableProblem(), error.reason),
            ),
          );
          const requestCorrelation = correlationFromRequest(request);
          const storefrontSearchRead = storefrontSearchReadOf(request);
          // The issuer writes the warning of its own refusals: it knows the calling module and the subject's tenant.
          return yield* issueDelegatedGatewayContextAssertion({
            payload,
            requestCorrelation,
            storefrontSearchRead,
            verifiedProviderKeyId: verified.providerKeyId,
          }).pipe(
            Effect.provideService(AuthenticationNamespaceRegistry, delegationNamespaceRegistry),
            // The exchanges of one storefront request share its client binding read: one caller, one request the
            // edge generated an identifier for. The correlation is not that key, since a storefront client may choose
            // it; an exchange that names no generated request shares nothing. A read-only storefront search shares
            // the caller's binding reads across requests for five seconds (`storefrontSearchReadShare`).
            Effect.provideService(
              StorefrontAdmissionRequest,
              Option.map(storefrontRequestOf(request), (storefrontRequest) =>
                storefrontSearchRead
                  ? storefrontSearchReadShare(verified.providerKeyId)
                  : storefrontRequestShare(verified.providerKeyId, storefrontRequest),
              ),
            ),
            Effect.catchTags({
              GatewayDelegationError: (error) =>
                failApiKeyGatewayProblem(
                  withRefusalReason(
                    Match.value(error.code).pipe(
                      Match.when('authentication_required', () => gatewayAuthenticationRequiredProblem()),
                      Match.when('forbidden', () => gatewayForbiddenProblem()),
                      Match.when('module_not_installed', () => gatewayModuleNotInstalledProblem()),
                      Match.when('unavailable', () => gatewayAuthenticationUnavailableProblem()),
                      Match.when('reload_required', () =>
                        extendedProblemDetails(
                          'GatewayReloadRequiredProblem',
                          'The document release is no longer admitted. Reload to continue.',
                          409,
                          'Reload required',
                          'https://ontos.dev/problems/gateway-reload-required',
                          { reloadRequired: true as const },
                        ),
                      ),
                      Match.exhaustive,
                    ),
                    error.reason,
                  ),
                ),
              GatewayIssuerError: (error) => failApiKeyGatewayProblem(gatewayIssuerProblem(error)),
            }),
          );
        }).pipe(
          recoverUnexpectedDefect(request, 'Unexpected gateway delegation defect', () =>
            failApiKeyGatewayProblem(gatewayInternalProblem()),
          ),
        ),
      ),
    ),
);

// Demo divergence: the API-key read relay is its own handler group (ApiKeyGatewayReadApiGroup), so main's gatewayContext
// group keeps exactly its three issuing endpoints. The handler below is moved verbatim from that group.
const apiKeyGatewayReadGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'apiKeyGatewayRead', (handlers) =>
  handlers.handle('readWithApiKeyGatewayContext', ({ headers, payload: payloadBytes, request }) =>
    Effect.gen(function* readWithApiKeyGatewayContextHandler() {
      yield* noStore;
      const payload = yield* decodeApiKeyGatewayReadRequest(payloadBytes);
      const issuerMetadata =
        payload.legalEntityId === undefined
          ? { audience: payload.audience }
          : { audience: payload.audience, legalEntityId: payload.legalEntityId };
      const context = yield* issueApiKeyContext(issuerMetadata, headers['x-api-key'], request);
      const prefix = '/shell-super-app-api/module-api/';
      if (!context.apiBaseUrl.startsWith(prefix)) {
        return yield* failGatewayProblem(
          problemDetails(
            'GatewayAudienceInvalidProblem',
            'The requested audience is not an available MicroVertical.',
            400,
            'Invalid gateway audience',
            'https://ontos.dev/problems/gateway-audience-invalid',
          ),
        );
      }
      // Dispatch in-process, through the very same composition/release admission and owner transport.
      // Never forward the API key, cookies or arbitrary caller headers to the owner.
      const body = yield* payload.ownerBody.pipe(Effect.orDie);
      const encodedContext = yield* Schema.encodeEffect(Schema.fromJsonString(GatewayContextResponseSchema))(
        context,
      ).pipe(Effect.orDie);
      const ownerRequest = new Request(
        `https://shell.invalid${context.apiBaseUrl.slice('/shell-super-app-api'.length)}/reads/${encodeURIComponent(payload.readName)}`,
        {
          body,
          headers: {
            authorization: `Bearer ${context.token}`,
            'content-type': 'application/json',
            'x-correlation-id': correlationFromRequest(request),
            'x-ontos-composition-revision': context.compositionRevision,
          },
          method: 'POST',
        },
      );
      const response = yield* dispatchModuleApiRequest(ownerRequest).pipe(
        observeGatewayPhase('owner-dispatch'),
        Effect.catch((error) =>
          HttpServerResponse.schemaJson(Schema.Struct({ code: Schema.Literal('gateway_dispatch_failed') }))(
            { code: 'gateway_dispatch_failed' },
            { status: Predicate.isTagged(error, 'ModuleApiDispatchError') ? error.status : 503 },
          ).pipe(Effect.map(HttpServerResponse.toWeb), Effect.orDie),
        ),
      );
      // The receiving runtime still redeems the assertion and rechecks principal/binding status,
      // tenant/legal-entity scope and operation authorization. No authorization result is cached here.
      return HttpServerResponse.fromWeb(response).pipe(
        HttpServerResponse.setHeader(API_KEY_GATEWAY_CONTEXT_HEADER, encodedContext),
        noStoreResponse,
      );
    }).pipe(
      withGatewayTimings,
      recoverUnexpectedDefect(request, 'Unexpected API-key gateway read defect', () =>
        failGatewayProblem(gatewayInternalProblem()),
      ),
    ),
  ),
);

// One session issuance for every module audience of a Shell document a browser navigation needs: one release check and
// one session read, then the document assertions of `issueDocumentGatewayAssertions`.
const documentGatewayGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'documentGateway', (handlers) =>
  handlers.handle('issueDocumentGatewayContexts', ({ payload, request }) =>
    Effect.gen(function* issueDocumentGatewayContextsHandler() {
      yield* noStore;
      yield* requireGatewayRelease(payload.compositionRevision, {
        endpoint: 'auth/gateway-contexts',
        headers: { referer: request.headers['referer'], 'user-agent': request.headers['user-agent'] },
      });
      const authentication = yield* AuthenticationService;
      const sessionResult = yield* authentication
        .resolveShellContext(requestHeaders(request.headers))
        .pipe(Effect.catch((error) => pipe(error, gatewayAuthenticationProblem, failGatewayProblem)));
      yield* forwardSetCookieHeaders(sessionResult.setCookieHeaders);
      if (sessionResult.state !== 'authenticated' && sessionResult.state !== 'tenant_authenticated') {
        return yield* failGatewayProblem(gatewayAuthenticationRequiredProblem());
      }
      const assertions = yield* issueDocumentGatewayAssertions(
        sessionResult.principal,
        payload.compositionRevision,
        payload.audiences,
      ).pipe(
        observeGatewayPhase('assertion-issue'),
        Effect.tapError((error) => logGatewayIssuerFailure('session', request, error)),
        Effect.catch((error) => pipe(error, gatewayIssuerProblem, failGatewayProblem)),
      );
      return { assertions };
    }).pipe(
      withGatewayTimings,
      recoverUnexpectedDefect(request, 'Unexpected Shell document gateway assertions defect', () =>
        failGatewayProblem(gatewayInternalProblem()),
      ),
    ),
  ),
);

/** Refuse cross-site origins before session mutations. */
const requireShellOrigin = Effect.fn('shell.connectionsAdmin.requireShellOrigin')(function* requireShellOrigin(
  request: RequestWithHeaders,
) {
  const config = yield* loadOAuthServerConfig;
  const issuerOrigin = URL.canParse(config.issuer) ? new URL(config.issuer).origin : '';
  if (!isSameOriginRequest(request.headers, issuerOrigin)) {
    return yield* failIdentityProblem(
      problemDetails(
        'ShellTargetForbiddenProblem',
        'Žádost nepřišla z OntOS. Otevřete aplikaci v OntOS a zkuste to znovu.',
        403,
        'Module target forbidden',
        'https://ontos.dev/problems/module-target-forbidden',
      ),
    );
  }
  return yield* Effect.void;
});

// Platform approval layer for AI agents (lane approvals-platform). Agents use their API key; people their session.
type AgentPlatformError = Effect.Error<
  ReturnType<
    | typeof submitAgentProposals
    | typeof listOwnAgentBatches
    | typeof loadAgentActivity
    | typeof loadAgentQueue
    | typeof decideAgentItems
    | typeof revertAgentBatch
  >
>;

const agentPlatformFailure = (error: AgentPlatformError) => {
  if (Schema.isSchemaError(error)) {
    return failIdentityProblem(shellInvalidRequestProblem());
  }
  return Match.value(error).pipe(
    Match.tags({
      AgentPlatformForbidden: ({ reason }) =>
        failIdentityProblem(
          problemDetails(
            'ShellTargetForbiddenProblem',
            reason,
            403,
            'Module target forbidden',
            'https://ontos.dev/problems/module-target-forbidden',
          ),
        ),
      AgentPlatformInvalid: ({ reason }) =>
        failIdentityProblem(
          problemDetails(
            'ShellPolicyUnprocessableProblem',
            reason,
            422,
            'Policy violation',
            'https://ontos.dev/problems/policy-violation',
          ),
        ),
      AgentProposalCommandError: ({ code }) =>
        failIdentityProblem(
          Match.value(code).pipe(
            Match.when('agent_proposal_conflict', shellPolicyConflictProblem),
            Match.when('agent_proposal_invalid', shellPolicyUnprocessableProblem),
            Match.when('agent_proposal_unavailable', shellCapabilityUnavailableProblem),
            Match.exhaustive,
          ),
        ),
      AgentStoreUnavailable: () => failIdentityProblem(shellCapabilityUnavailableProblem()),
    }),
    Match.orElse((nativeError) => pipe(nativeError, identityProblem, failIdentityProblem)),
  );
};

const agentPlatformSessionCaller = Effect.fn('shell.agentPlatform.sessionCaller')(function* agentPlatformSessionCaller(
  request: RequestWithHeaders,
) {
  const authentication = yield* AuthenticationService;
  const session = yield* authentication
    .resolveShellContext(requestHeaders(request.headers))
    .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
  yield* forwardSetCookieHeaders(session.setCookieHeaders);
  if (session.state !== 'authenticated') {
    return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
  }
  const { legalEntityId } = session.identity;
  const { principal } = session;
  if (!hasCompanyScope(principal) || principal.legalEntityId !== legalEntityId) {
    return yield* failIdentityProblem(shellTargetForbiddenProblem());
  }
  // The one scope every gate question of this caller runs in: resolved once here, from the session's own carrier.
  const scopeResolver = yield* OperationalScopeResolver;
  const scope = yield* scopeResolver
    .resolve({
      correlationId: correlationFromRequest(request),
      legalEntityScope: 'required',
      principal,
    })
    .pipe(
      Effect.catch((error) =>
        failIdentityProblem(
          Predicate.isTagged(error, 'OperationContextUnavailable')
            ? shellCapabilityUnavailableProblem()
            : shellTargetForbiddenProblem(),
        ),
      ),
    );
  const caller: AgentPlatformCaller = {
    legalName:
      session.availableLegalEntities.find((entry) => entry.legalEntityId === legalEntityId)?.legalName ?? legalEntityId,
    principal,
    scope,
  };
  return caller;
});

export const agentPlatformKeyCaller = Effect.fn('shell.agentPlatform.keyCaller')(function* agentPlatformKeyCaller(
  rawKey: string | undefined,
  legalEntityId: string,
) {
  if (rawKey === undefined || rawKey.trim().length === 0) {
    return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
  }
  const keys = yield* ApiKeyService;
  const resolver = yield* PrincipalResolver;
  const verified = yield* keys.verify(rawKey).pipe(
    Effect.catchTags({
      ApiKeyCredentialInvalidError: () => failIdentityProblem(shellAuthenticationRequiredProblem()),
      ApiKeyProviderUnavailableError: () => failIdentityProblem(shellAuthenticationRequiredProblem()),
      ApiKeyRateLimitedError: () => failIdentityProblem(shellAuthenticationRequiredProblem()),
      ApiKeyStateInconsistentError: () => failIdentityProblem(shellAuthenticationRequiredProblem()),
    }),
  );
  // A module credential acts only through the delegated endpoint, never as an agent of its own.
  yield* admitIntegrationCredential(verified.providerKeyId).pipe(
    Effect.catchTag('GatewayDelegationError', (error) =>
      failIdentityProblem(
        error.code === 'forbidden' ? shellTargetForbiddenProblem() : shellCapabilityUnavailableProblem(),
      ),
    ),
  );
  const identity = yield* resolver.resolveBetterAuthApiKey(verified.providerKeyId).pipe(
    Effect.catchTags({
      PrincipalBindingAmbiguousError: () => failIdentityProblem(shellAuthenticationRequiredProblem()),
      PrincipalBindingInactiveError: () => failIdentityProblem(shellAuthenticationRequiredProblem()),
      PrincipalBindingMissingError: () => failIdentityProblem(shellAuthenticationRequiredProblem()),
      PrincipalInactiveError: () => failIdentityProblem(shellAuthenticationRequiredProblem()),
      PrincipalResolverUnavailableError: () => failIdentityProblem(shellAuthenticationRequiredProblem()),
      TenantInactiveError: () => failIdentityProblem(shellAuthenticationRequiredProblem()),
    }),
  );
  // An internal workload principal acts only with the key the platform issued it, never as an agent caller.
  yield* (yield* PlatformWorkloadKeyAdmission)
    .admit({
      legalEntityId,
      principalId: identity.principalId,
      providerKeyId: verified.providerKeyId,
      tenantId: identity.tenantId,
    })
    .pipe(
      Effect.catchTag('GatewayDelegationError', (error) =>
        failIdentityProblem(
          error.code === 'forbidden' ? shellTargetForbiddenProblem() : shellCapabilityUnavailableProblem(),
        ),
      ),
    );
  const principal: AgentPlatformCaller['principal'] = {
    authBindingId: identity.authBindingId,
    authContextRef: `better-auth-api-key:${verified.providerKeyId}`,
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key' as const,
    legalEntityId,
    principalId: identity.principalId,
    tenantId: identity.tenantId,
  };
  const scopeResolver = yield* OperationalScopeResolver;
  const random = yield* SecureRandom.SecureRandom;
  // The one scope every gate question of this caller runs in: the API-key carrier revalidated against persistence.
  const scope = yield* scopeResolver
    .resolve({
      correlationId: yield* random.uuidV4(),
      legalEntityScope: 'required',
      principal,
    })
    .pipe(
      Effect.catch((error) =>
        failIdentityProblem(
          Predicate.isTagged(error, 'OperationContextUnavailable')
            ? shellCapabilityUnavailableProblem()
            : shellTargetForbiddenProblem(),
        ),
      ),
    );
  const selected = yield* validateAuthorizedLegalEntity({ legalEntityId, scope }).pipe(
    Effect.catchTags({
      LegalEntitySelectionForbiddenError: () => failIdentityProblem(shellTargetForbiddenProblem()),
      LegalEntitySelectionUnavailableError: () => failIdentityProblem(shellCapabilityUnavailableProblem()),
    }),
  );
  return { legalName: selected.legalName, principal, scope } satisfies AgentPlatformCaller;
});

const agentPlatformDefect = (request: RequestWithHeaders) =>
  recoverUnexpectedDefect(request, 'Unexpected agent platform defect', () =>
    failIdentityProblem(shellInternalProblem()),
  );

const agentPlatformGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'agentPlatform', (handlers) =>
  handlers
    .handle('submitAgentProposals', ({ headers, payload, request }) =>
      Effect.gen(function* submitAgentProposalsHandler() {
        const agent = yield* agentPlatformKeyCaller(headers['x-api-key'], payload.legalEntityId);
        // An API-key agent is always shown under its own principal name; only MCP connections name the acting party.
        const { agentLabel: _agentLabel, ...submission } = payload;
        const transport = {
          correlationId: correlationFromRequest(request),
          idempotencyKey: yield* requiredIdempotencyKey(headers),
        };
        const response = yield* submitAgentProposals(agent, submission).pipe(
          Effect.provideService(AgentReadRequestIdentity, transport),
          Effect.provideService(AgentActionRequestIdentity, transport),
          Effect.catch(agentPlatformFailure),
        );
        yield* noStore;
        return response;
      }).pipe(agentPlatformDefect(request)),
    )
    .handle('listOwnAgentProposals', ({ headers, payload, request }) =>
      Effect.gen(function* listOwnAgentProposalsHandler() {
        const agent = yield* agentPlatformKeyCaller(headers['x-api-key'], payload.legalEntityId);
        const response = yield* listOwnAgentBatches(agent).pipe(
          Effect.provideService(AgentReadRequestIdentity, { correlationId: correlationFromRequest(request) }),
          Effect.catch(agentPlatformFailure),
        );
        yield* noStore;
        return response;
      }).pipe(agentPlatformDefect(request)),
    )
    .handle('agentQueue', ({ payload, request }) =>
      Effect.gen(function* agentQueueHandler() {
        const caller = yield* agentPlatformSessionCaller(request);
        const response = yield* withRoundTripLog('queue', loadAgentQueue(caller, payload)).pipe(
          Effect.provideService(AgentReadRequestIdentity, { correlationId: correlationFromRequest(request) }),
          Effect.catch(agentPlatformFailure),
        );
        yield* noStore;
        return response;
      }).pipe(agentPlatformDefect(request)),
    )
    .handle('agentDecide', ({ headers, payload, request }) =>
      Effect.gen(function* agentDecideHandler() {
        yield* requireShellOrigin(request);
        const caller = yield* agentPlatformSessionCaller(request);
        const transport = {
          correlationId: correlationFromRequest(request),
          idempotencyKey: yield* requiredIdempotencyKey(headers),
        };
        const response = yield* withRoundTripLog('decide', decideAgentItems(caller, payload)).pipe(
          Effect.provideService(AgentReadRequestIdentity, transport),
          Effect.provideService(AgentActionRequestIdentity, transport),
          Effect.catch(agentPlatformFailure),
        );
        yield* noStore;
        return response;
      }).pipe(agentPlatformDefect(request)),
    )
    .handle('agentRevert', ({ headers, payload, request }) =>
      Effect.gen(function* agentRevertHandler() {
        yield* requireShellOrigin(request);
        const caller = yield* agentPlatformSessionCaller(request);
        const transport = {
          correlationId: correlationFromRequest(request),
          idempotencyKey: yield* requiredIdempotencyKey(headers),
        };
        const response = yield* withRoundTripLog('revert', revertAgentBatch(caller, payload)).pipe(
          Effect.provideService(AgentReadRequestIdentity, transport),
          Effect.provideService(AgentActionRequestIdentity, transport),
          Effect.catch(agentPlatformFailure),
        );
        yield* noStore;
        return response;
      }).pipe(agentPlatformDefect(request)),
    )
    .handle('agentActivity', ({ payload, request }) =>
      Effect.gen(function* agentActivityHandler() {
        const caller = yield* agentPlatformSessionCaller(request);
        const transport = { correlationId: correlationFromRequest(request) };
        const services = yield* Layer.build(CompanyDirectoryLive({ principal: caller.principal, transport }));
        const response = yield* withRoundTripLog('activity', loadAgentActivity(caller, payload)).pipe(
          Effect.provideService(AgentReadRequestIdentity, transport),
          Effect.provide(services),
          Effect.catch(agentPlatformFailure),
        );
        yield* noStore;
        return response;
      }).pipe(agentPlatformDefect(request)),
    ),
);

// "Připojené aplikace" management (lane mcp-connections-ui): session callers; grants via connection-grants services.
const connectionsAdminFailure = (error: ConnectionsAdminError) =>
  Match.value(error).pipe(
    Match.tags({
      ConnectionsForbidden: ({ reason }) =>
        failIdentityProblem(
          problemDetails(
            'ShellTargetForbiddenProblem',
            reason,
            403,
            'Module target forbidden',
            'https://ontos.dev/problems/module-target-forbidden',
          ),
        ),
      ConnectionsGone: ({ reason }) =>
        failIdentityProblem(
          problemDetails(
            'ShellPolicyConflictProblem',
            reason,
            409,
            'Policy conflict',
            'https://ontos.dev/problems/policy-conflict',
          ),
        ),
      ConnectionsInvalid: ({ reason }) =>
        failIdentityProblem(
          problemDetails(
            'ShellPolicyUnprocessableProblem',
            reason,
            422,
            'Policy violation',
            'https://ontos.dev/problems/policy-violation',
          ),
        ),
      ConnectionsNotFound: ({ reason }) =>
        failIdentityProblem(
          problemDetails(
            'ShellTargetNotFoundProblem',
            reason,
            404,
            'Target not found',
            'https://ontos.dev/problems/target-not-found',
          ),
        ),
      // Unavailability is retryable for the caller, but the operator needs the underlying cause.
      ConnectionsUnavailable: (failure) =>
        Effect.logWarning('Connections administration unavailable', Cause.fail(failure)).pipe(
          Effect.andThen(failIdentityProblem(shellCapabilityUnavailableProblem())),
        ),
    }),
    Match.exhaustive,
  );

const connectionsCaller = Effect.fn('shell.connectionsAdmin.caller')(function* connectionsCaller(
  request: RequestWithHeaders,
  withAdminRight: boolean,
) {
  const caller = yield* agentPlatformSessionCaller(request);
  // The company's connected applications are administered through Core's own capability,
  // `core.identity.oauth-connection.administer`, asked in the caller's selected company.
  const isCompanyAdmin = withAdminRight
    ? yield* connectedAppsAdministration(
        preserveSystemPrincipalContextTrust(caller.principal, {
          ...caller.principal,
          correlationId: correlationFromRequest(request),
        }),
      )
    : false;
  const result: ConnectionsCaller = {
    isCompanyAdmin,
    legalEntityId: caller.principal.legalEntityId,
    legalName: caller.legalName,
    principal: caller.principal,
    principalId: caller.principal.principalId,
    tenantId: caller.principal.tenantId,
  };
  return result;
});

const connectionsAdminDefect = (request: RequestWithHeaders) =>
  recoverUnexpectedDefect(request, 'Unexpected connections admin defect', () =>
    failIdentityProblem(shellInternalProblem()),
  );

const peopleAdministrationFailure = (error: IdentityRuntimeError | Schema.SchemaError) =>
  Schema.isSchemaError(error)
    ? failIdentityProblem(shellInternalProblem())
    : failIdentityProblem(identityProblem(error));

const peopleAdministrationGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'peopleAdministration',
  (handlers) => {
    const principalFor = Effect.fn('shell.peopleAdministration.principalFor')(function* peoplePrincipal(
      request: RequestWithHeaders,
      scope: 'company' | 'tenant',
    ) {
      yield* noStore;
      const authentication = yield* AuthenticationService;
      if (scope === 'company') {
        const session = yield* authentication
          .resolveShellContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => failIdentityProblem(identityProblem(error))));
        yield* forwardSetCookieHeaders(session.setCookieHeaders);
        if (session.state !== 'authenticated') {
          return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
        }
        if (!hasCompanyScope(session.principal) || session.principal.legalEntityId !== session.identity.legalEntityId) {
          return yield* failIdentityProblem(shellTargetForbiddenProblem());
        }
        return session.principal;
      }
      const session = yield* authentication
        .resolveTenantContext(requestHeaders(request.headers))
        .pipe(Effect.catch((error) => failIdentityProblem(identityProblem(error))));
      yield* forwardSetCookieHeaders(session.setCookieHeaders);
      if (session.state !== 'authenticated') {
        return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
      }
      // Tenant admission must issue the original tenant carrier, never a modified company carrier.
      if (session.principal.legalEntityId !== undefined) {
        return yield* failIdentityProblem(shellTargetForbiddenProblem());
      }
      return session.principal;
    });
    const commandContext = Effect.fn('shell.peopleAdministration.commandContext')(function* peopleCommandContext(
      request: RequestWithHeaders,
      headers: RequestHeaders,
      scope: 'company' | 'tenant',
    ) {
      yield* requireShellOrigin(request);
      const idempotencyKey = headerValue(headers, 'idempotency-key');
      if (idempotencyKey === undefined) {
        return yield* failIdentityProblem(shellPreconditionRequiredProblem());
      }
      const principal = yield* principalFor(request, scope);
      return { principal, transport: { correlationId: correlationFromRequest(request), idempotencyKey } };
    });
    return handlers
      .handle('requestPeopleSearchRebuild', ({ headers, payload, request }) =>
        Effect.gen(function* rebuildPeopleSearchHandler() {
          const context = yield* commandContext(request, headers, 'tenant');
          const result = yield* requestPeopleSearchRebuild(context, payload).pipe(
            Effect.catch(peopleAdministrationFailure),
          );
          return yield* decodeResponse(RequestPeopleSearchRebuildHttpResponseSchema, result, shellInternalProblem);
        }).pipe(connectionsAdminDefect(request)),
      )
      .handle('invitePerson', ({ headers, payload, request }) =>
        Effect.gen(function* invitePersonHandler() {
          const context = yield* commandContext(request, headers, 'company');
          const result = yield* invitePeoplePerson(context, payload).pipe(Effect.catch(peopleAdministrationFailure));
          return yield* decodeResponse(InvitePeopleResponseSchema, result, shellInternalProblem);
        }).pipe(connectionsAdminDefect(request)),
      )
      .handle('listCompanyPeople', ({ payload, request }) =>
        Effect.gen(function* listCompanyPeopleHandler() {
          const principal = yield* principalFor(request, 'company');
          const result = yield* listPeople(
            { principal, transport: { correlationId: correlationFromRequest(request) } },
            payload,
          ).pipe(Effect.catch(peopleAdministrationFailure));
          return yield* decodeResponse(PeopleListResponseSchema, result, shellInternalProblem);
        }).pipe(connectionsAdminDefect(request)),
      )
      .handle('listTenantPeople', ({ payload, request }) =>
        Effect.gen(function* listTenantPeopleHandler() {
          const principal = yield* principalFor(request, 'tenant');
          const result = yield* listPeople(
            { principal, transport: { correlationId: correlationFromRequest(request) } },
            payload,
          ).pipe(Effect.catch(peopleAdministrationFailure));
          return yield* decodeResponse(PeopleListResponseSchema, result, shellInternalProblem);
        }).pipe(connectionsAdminDefect(request)),
      )
      .handle('setPeopleCompanyMembership', ({ headers, payload, request }) =>
        Effect.gen(function* setCompanyMembershipHandler() {
          const context = yield* commandContext(request, headers, 'company');
          const result = yield* setPeopleCompanyMembership(context, payload).pipe(
            Effect.catch(peopleAdministrationFailure),
          );
          return yield* decodeResponse(SetPeopleCompanyMembershipResponseSchema, result, shellInternalProblem);
        }).pipe(connectionsAdminDefect(request)),
      );
  },
);

const connectionsAdminDeps = Effect.fn('shell.connectionsAdmin.dependencies')(function* connectionsAdminDeps(
  caller: Pick<ConnectionsCaller, 'principal'>,
  transport: OperationalScopeRequest & { readonly idempotencyKey?: string },
) {
  const request = { principal: caller.principal, transport };
  const services = yield* Layer.build(Layer.merge(CompanyDirectoryLive(request), GrantAdminLive(request))).pipe(
    Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)),
  );
  const directory = Context.get(services, CompanyDirectory);
  const grants = Context.get(services, GrantAdmin);
  const mcpUrl = yield* mcpResourceUrl;
  const deps: ConnectionsAdminDeps<never> = {
    directory,
    grants,
    mcpUrl,
  };
  return deps;
});

const oauthConnectionsAdminGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'oauthConnectionsAdmin',
  (handlers) =>
    handlers
      .handle('listMyConnections', ({ request }) =>
        Effect.gen(function* listMyConnectionsHandler() {
          yield* noStore;
          const caller = yield* connectionsCaller(request, false);
          const deps = yield* connectionsAdminDeps(caller, { correlationId: correlationFromRequest(request) });
          return yield* listMine(caller, deps).pipe(Effect.catch(connectionsAdminFailure));
        }).pipe(connectionsAdminDefect(request)),
      )
      .handle('listCompanyConnections', ({ payload, request }) =>
        Effect.gen(function* listCompanyConnectionsHandler() {
          yield* noStore;
          const caller = yield* connectionsCaller(request, true);
          const deps = yield* connectionsAdminDeps(caller, { correlationId: correlationFromRequest(request) });
          return yield* listForAdmin(caller, deps, payload).pipe(Effect.catch(connectionsAdminFailure));
        }).pipe(connectionsAdminDefect(request)),
      )
      .handle('updateConnectionAccess', ({ payload, request }) =>
        Effect.gen(function* updateConnectionAccessHandler() {
          yield* noStore;
          yield* requireShellOrigin(request);
          const caller = yield* connectionsCaller(request, false);
          const deps = yield* connectionsAdminDeps(caller, { correlationId: correlationFromRequest(request) });
          return yield* updateConnection(caller, deps, payload).pipe(Effect.catch(connectionsAdminFailure));
        }).pipe(connectionsAdminDefect(request)),
      )
      .handle('revokeConnection', ({ payload, request }) =>
        Effect.gen(function* revokeConnectionHandler() {
          yield* noStore;
          yield* requireShellOrigin(request);
          const caller = yield* connectionsCaller(request, true);
          const deps = yield* connectionsAdminDeps(caller, { correlationId: correlationFromRequest(request) });
          return yield* revokeConnection(caller, deps, payload).pipe(Effect.catch(connectionsAdminFailure));
        }).pipe(connectionsAdminDefect(request)),
      )
      .handle('listAgentEntities', ({ request }) =>
        Effect.gen(function* listAgentEntitiesHandler() {
          yield* noStore;
          const caller = yield* agentPlatformSessionCaller(request);
          const deps = yield* connectionsAdminDeps(caller, { correlationId: correlationFromRequest(request) });
          return yield* listAgentEntities(caller, new Headers(Object.entries(request.headers)), deps).pipe(
            Effect.provideService(AgentReadRequestIdentity, { correlationId: correlationFromRequest(request) }),
            Effect.catch(connectionsAdminFailure),
          );
        }).pipe(connectionsAdminDefect(request)),
      )
      .handle('manageAgentEntity', ({ headers, payload, request }) =>
        Effect.gen(function* manageAgentEntityHandler() {
          yield* noStore;
          yield* requireShellOrigin(request);
          const idempotencyKey = headers['idempotency-key'];
          if (idempotencyKey === undefined) {
            return yield* failIdentityProblem(shellPreconditionRequiredProblem());
          }
          const caller = yield* agentPlatformSessionCaller(request);
          const transport = { correlationId: correlationFromRequest(request), idempotencyKey };
          const deps = yield* connectionsAdminDeps(caller, transport);
          return yield* manageAgentEntity(caller, payload, new Headers(Object.entries(request.headers)), deps).pipe(
            Effect.provideService(AgentReadRequestIdentity, transport),
            Effect.provideService(AgentActionRequestIdentity, transport),
            Effect.catch(connectionsAdminFailure),
          );
        }).pipe(connectionsAdminDefect(request)),
      )
      .handle('replaceAgentOperators', ({ payload, request }) =>
        Effect.gen(function* replaceAgentOperatorsHandler() {
          yield* noStore;
          yield* requireShellOrigin(request);
          const caller = yield* connectionsCaller(request, true);
          const deps = yield* connectionsAdminDeps(caller, { correlationId: correlationFromRequest(request) });
          return yield* replaceAgentOperators(caller, deps, payload).pipe(Effect.catch(connectionsAdminFailure));
        }).pipe(connectionsAdminDefect(request)),
      ),
);

// Only static configuration, ready Better Auth instances and imported public keys survive request scopes.
// Pools, adapters, session callbacks and JWKS reads remain bound to the current request.
const authenticationIsolateRuntime = ManagedRuntime.make(Layer.merge(BetterAuthRuntimeLive, OAuthAccessTokensLive));
const authenticationIsolateLive = Layer.effectContext(authenticationIsolateRuntime.contextEffect);

const issueStorefrontClientTokenHandler = Effect.fn('ShellStorefrontClientToken.handle')(function* handle({
  headers,
  payload,
  request,
}: {
  readonly headers: { readonly authorization?: Redacted.Redacted };
  readonly payload: Parameters<typeof issueStorefrontClientToken>[0]['payload'];
  readonly request: HttpServerRequest.HttpServerRequest;
}) {
  const limits = yield* requireStorefrontClientTokenLimits;
  return yield* issueStorefrontClientToken({
    authorization: headers.authorization,
    limits,
    payload,
    source: storefrontClientTokenRequestSource(request, limits),
  }).pipe(Effect.catchTag('StorefrontClientTokenRefusal', failTokenRefusal));
});

const storefrontClientTokenGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'storefrontClientToken',
  (handlers) => handlers.handle('issueStorefrontClientToken', issueStorefrontClientTokenHandler),
);

/** The token endpoint's defect seam: only reason classes are logged, never values or annotations. */
const storefrontClientTokenBoundaryLive = storefrontClientTokenBoundaryLayer(
  recoverUnexpectedDefect(
    { headers: {} },
    'Unexpected storefront client token defect',
    () => Effect.fail(unavailableTokenProblem),
    (cause) => ({ reasons: cause.reasons.map((reason) => reason._tag) }),
  ),
);
const storefrontClientTokenHandlersLive = storefrontClientTokenGroupLive.pipe(
  Layer.provide(storefrontClientTokenBoundaryLive),
);

/** The Shell's Core pool, stated once: every Core persistence layer of the Shell opens it. */
const shellCorePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.shellRuntime)),
);
const corePersistenceLive = shellCorePersistenceLive.pipe(Layer.provide(DatabaseConfigLive));
/**
 * The Shell's own database identity enrollment, owner-neutral for the API process: it declares only the
 * published identity contracts this process issues owner-scoped gateway grants for. Every Core access port
 * and store reads it beside Core persistence, so it is provided explicitly here and in the worker host.
 */
const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT);
/**
 * The five enforcement ports this composition reads its authority through (CUTOVER-PLAN §3.1).
 * They stay in the output on purpose: the Action and Read runtimes bind the same gate through
 * `bindLiveAccessGate`, so one composition builds them once and shares them.
 */
const accessEnforcementPortsLive = AccessEnforcementPortsLive.pipe(
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(shellCorePersistenceLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(ShellCryptoLive),
  Layer.provide(databaseIdentitiesLive),
);
/**
 * The one access gate of this composition: the seam over those five ports. Every Shell surface —
 * reads, navigation, page opens, search providers, company selection and impersonation — asks it,
 * and no Shell surface keeps a check of its own. A suite supplies its own gate through the runtime's
 * `accessDecisionLayer` argument, exactly as it already supplies its Context access and providers.
 */
const defaultAccessDecisionLive = AccessDecisionLive.pipe(Layer.provide(accessEnforcementPortsLive));
/** The gate layer a composition may be given; a suite's scripted gate is one of these. */
type ShellAccessDecisionLayer = Layer.Layer<AccessDecisionGate, Layer.Error<typeof defaultAccessDecisionLive>>;
const defaultContextAccessLive = Layer.mergeAll(ContextAccessLive, StaffAuthenticationNamespaceRegistryLive);
const authPersistenceLive = AuthPersistenceLive.pipe(Layer.provide(AuthConfigLive));
const betterAuthNativeAdapterLive = BetterAuthNativeAdapterLive.pipe(Layer.provide(authPersistenceLive));
const oauthAuthenticationAuditLive = OAuthAuthenticationAuditLive.pipe(Layer.provide(corePersistenceLive));
const oauthGrantRegistryLive = OAuthGrantRegistryLive.pipe(Layer.provide(corePersistenceLive));
const oauthCredentialsLive = OAuthCredentialsLive.pipe(Layer.provide(authPersistenceLive));
const oauthEndpointGuardDataLive = OAuthEndpointGuardDataLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      oauthGrantRegistryLive,
      oauthCredentialsLive,
      AgentConnectionStoreLive.pipe(Layer.provide(Layer.merge(corePersistenceLive, databaseIdentitiesLive))),
    ),
  ),
);
const principalResolverLive = PrincipalResolverLive({
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
}).pipe(Layer.provide(corePersistenceLive));
const legalEntityContextLive = LegalEntityContextLive.pipe(Layer.provide(corePersistenceLive));
const tenantModuleStateServiceLive = TenantModuleStateServiceLive.pipe(Layer.provide(corePersistenceLive));
const authenticationDependenciesLive = Layer.mergeAll(
  authenticationIsolateLive,
  authPersistenceLive,
  betterAuthNativeAdapterLive,
  oauthGrantRegistryLive,
  oauthCredentialsLive,
  oauthAuthenticationAuditLive,
  oauthEndpointGuardDataLive,
  defaultContextAccessLive,
  legalEntityContextLive,
  principalResolverLive,
);
// Framework dispatch, native session callbacks and guards stay in the same request scope.
const oauthConnectionHooksLive = OAuthConnectionHooksLive.pipe(Layer.provide(oauthGrantRegistryLive));
const betterAuthFrameworkLive = BetterAuthFrameworkLive().pipe(
  Layer.provide(Layer.merge(authenticationDependenciesLive, oauthConnectionHooksLive)),
);
const oauthEndpointGuardsLive = OAuthEndpointGuardsLive.pipe(
  Layer.provide(Layer.merge(authenticationDependenciesLive, betterAuthFrameworkLive)),
);
const authenticationServiceLive = AuthenticationServiceLive.pipe(
  Layer.provide(Layer.mergeAll(authenticationDependenciesLive, betterAuthFrameworkLive, oauthEndpointGuardsLive)),
  Layer.provide(ShellCryptoLive),
);
const apiKeyServiceLive = ApiKeyServiceLive.pipe(Layer.provide(Layer.merge(authPersistenceLive, ShellCryptoLive)));
const supportRecoveryPrincipalLive = SupportRecoveryPrincipalContextResolverLive({
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
}).pipe(Layer.provide(corePersistenceLive));

// @ontos-codesmith-core-read-server-groups:start

// @ontos-core-read legal-entity-detail
const coreReadLegalEntityDetailGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreReadLegalEntityDetail',
  (handlers) =>
    handlers.handle('executeLegalEntityDetail', ({ payload, request }) =>
      Effect.gen(function* executeLegalEntityDetailCoreRead() {
        const authentication = yield* AuthenticationService;
        const resolved = yield* authentication
          .resolveTenantContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
        yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
        if (resolved.state !== 'authenticated') {
          return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
        }
        const runtime = yield* ReadRuntime;
        return yield* runtime
          .runRead({
            input: payload,
            principal: resolved.principal,
            registration: legalEntityDetailRead,
            transport: { correlationId: correlationFromRequest(request) },
          })
          .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell Core read defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
);

// @ontos-core-read asset-metadata
const coreReadAssetMetadataGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreReadAssetMetadata',
  (handlers) =>
    handlers.handle('executeAssetMetadata', ({ payload, request }) =>
      Effect.gen(function* executeAssetMetadataCoreRead() {
        const resolved = yield* resolveCoreMediaIngressPrincipal(request);
        const runtime = yield* ReadRuntime;
        return yield* runtime
          .runRead({
            input: payload,
            principal: resolved.principal,
            registration: assetMetadataRead,
            transport: { correlationId: correlationFromRequest(request) },
          })
          .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell Core read defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
);

// @ontos-core-read tenant-theme
const coreReadTenantThemeGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'coreReadTenantTheme', (handlers) =>
  handlers.handle('executeTenantTheme', ({ payload, request }) =>
    Effect.gen(function* executeTenantThemeCoreRead() {
      const authentication = yield* AuthenticationService;
      const resolved = yield* authentication
        .resolveTenantContext(requestHeaders(request.headers))
        .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
      yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
      if (resolved.state !== 'authenticated') {
        return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
      }
      const runtime = yield* ReadRuntime;
      return yield* runtime
        .runRead({
          input: payload,
          principal: withoutSelectedLegalEntity(resolved.principal),
          registration: tenantThemeRead,
          transport: { correlationId: correlationFromRequest(request) },
        })
        .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
    }).pipe(
      recoverUnexpectedDefect(request, 'Unexpected Shell Core read defect', () =>
        failIdentityProblem(shellInternalProblem()),
      ),
    ),
  ),
).pipe(Layer.provide(TenantThemeKitLive));
// @ontos-codesmith-core-read-server-groups:end

/**
 * The request-scoped evidence of the Core Media confirm route. The confirm Action decides on a verification of the
 * stored object, and only the host can produce one: a payload field could be forged by any caller. So the host reads
 * the reserved row through the same `authenticated_principal` byte-source Read the byte edge uses (the row and the
 * reserving principal authorize the read-back; the confirm capability is still decided by the Action), lets the Core
 * settle the upload against the stored object, and hands the Action the verification it asked for. For a sealed or closed
 * asset the provider is not asked, but the Action still decides the caller and follows the row.
 */
const settleReservedUpload = Effect.fn('shell.coreMedia.settleReservedUpload')(function* settleReservedUpload<
  Failure extends { readonly _tag: string },
  Requirements,
>(
  context: {
    readonly payload: { readonly mediaAssetRef: { readonly resourceId: string; readonly tenantId: string } };
    readonly principal: TrustedPrincipalContext;
    readonly transport: ActionTransportMetadata;
  },
  run: Effect.Effect<ConfirmAssetResult, Failure, Requirements>,
) {
  const { payload, principal, transport } = context;
  // The tenant is the authenticated principal's, never the request's: another tenant's id is "not found", and no
  // read-back is made for it (the Action would answer the same, but only after the provider had been asked).
  if (payload.mediaAssetRef.tenantId !== principal.tenantId) {
    return yield* mediaAssetNotFound();
  }
  const mediaAssetRef = {
    moduleId: 'core.media',
    resourceId: payload.mediaAssetRef.resourceId,
    resourceType: 'core.media.asset',
    tenantId: principal.tenantId,
  } as const;
  const reads = yield* ReadRuntime;
  let offered = Option.none<MediaByteSourceOffer>();
  yield* reads
    .runRead({
      input: { mediaAssetRef },
      principal: withoutSelectedLegalEntity(principal),
      registration: assetByteSourceRead,
      transport,
    })
    .pipe(
      Effect.provideService(MediaByteSource, {
        offer: (asset) =>
          Effect.sync(() => {
            offered = Option.some(asset);
          }),
      }),
      // Only an absent asset is "not found"; every other refusal is retryable here, and its tag is logged, never sent.
      Effect.tapError((error) =>
        Effect.logWarning('core.media.confirm.read-failed').pipe(Effect.annotateLogs({ failureTag: error._tag })),
      ),
      Effect.mapError((error) =>
        Predicate.isTagged(error, 'ReadHandlerNotFound')
          ? mediaAssetNotFound()
          : mediaUnavailable('The reserved asset could not be read'),
      ),
    );
  // The Read offered the reserved row after its decision; it is used only now that the Read completed.
  if (Option.isNone(offered)) {
    return yield* mediaUnavailable('The reserved asset could not be read');
  }
  const actions = yield* ActionRuntime;
  // The same attempt as `run`, under the same key, told that an uncertain answer is the expected one.
  const decide = actions.runAction({
    expectedFailureTag: 'MediaIngestUncertain',
    payload,
    principal,
    registration: confirmAssetAction,
    savedReply: 'answer',
    transport,
  });
  return yield* confirmReservedUpload<
    Failure | Effect.Error<typeof decide>,
    Exclude<Requirements | Effect.Services<typeof decide>, StoredMediaObjectVerification>
  >({
    asset: offered.value,
    confirm: (verification, beforeReadBack) => {
      const attempt: Effect.Effect<
        ConfirmAssetResult,
        Failure | Effect.Error<typeof decide>,
        Requirements | Effect.Services<typeof decide>
      > = beforeReadBack === true ? decide : run;
      return attempt.pipe(Effect.provideService(StoredMediaObjectVerification, verification));
    },
    mediaAssetRef,
    principalId: principal.principalId,
    selectedLegalEntityId: principal.legalEntityId,
  });
});
const provideConfirmAssetEvidence =
  (context: Parameters<typeof settleReservedUpload>[0]) =>
  <Failure extends { readonly _tag: string }, Requirements>(
    run: Effect.Effect<ConfirmAssetResult, Failure, Requirements>,
  ) =>
    settleReservedUpload(context, run);

// @ontos-codesmith-core-action-server-groups:start

// @ontos-core-action rename-display-filename
const coreActionRenameDisplayFilenameProblem = (
  error: ActionCoreError | typeof renameDisplayFilenameAction.descriptor.domainErrorSchema.Type,
): MediaActionProblem =>
  Schema.is(renameDisplayFilenameAction.descriptor.domainErrorSchema)(error)
    ? Match.value(error).pipe(
        Match.tags({
          MediaAssetNotFound: shellTargetNotFoundProblem,
          MediaContentErased: shellContentErasedProblem,
          MediaUnavailable: shellCapabilityUnavailableProblem,
        }),
        Match.exhaustive,
      )
    : identityProblem(error);

const coreActionRenameDisplayFilenameGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreActionRenameDisplayFilename',
  (handlers) =>
    handlers.handle('executeRenameDisplayFilename', ({ headers, payload, request }) =>
      Effect.gen(function* executeRenameDisplayFilenameCoreAction() {
        const authentication = yield* AuthenticationService;
        const resolved = yield* authentication
          .resolveTenantContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
        yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
        if (resolved.state !== 'authenticated') {
          return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
        }
        const idempotencyKey = yield* requiredIdempotencyKey(headers);
        const correlationId = correlationFromRequest(request);
        const runtime = yield* ActionRuntime;
        return yield* runtime
          .runAction({
            payload,
            principal: resolved.principal,
            registration: renameDisplayFilenameAction,
            savedReply: 'answer',
            transport: { correlationId, idempotencyKey },
          })
          .pipe(Effect.catch((error) => pipe(error, coreActionRenameDisplayFilenameProblem, failIdentityProblem)));
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell Core Action defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
);

// @ontos-core-action confirm-asset
const coreActionConfirmAssetProblem = (
  error: ActionCoreError | typeof confirmAssetAction.descriptor.domainErrorSchema.Type,
): MediaActionProblem =>
  Schema.is(confirmAssetAction.descriptor.domainErrorSchema)(error)
    ? Match.value(error).pipe(
        Match.tags({
          MediaAssetNotFound: shellTargetNotFoundProblem,
          MediaContentConflict: shellPolicyConflictProblem,
          MediaContentErased: shellContentErasedProblem,
          MediaIngestUncertain: shellCapabilityUnavailableProblem,
          MediaIntegrityFailed: shellPolicyUnprocessableProblem,
          MediaNotReady: shellPolicyConflictProblem,
          MediaUnavailable: shellCapabilityUnavailableProblem,
        }),
        Match.exhaustive,
      )
    : identityProblem(error);

const coreActionConfirmAssetGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreActionConfirmAsset',
  (handlers) =>
    handlers.handle('executeConfirmAsset', ({ headers, payload, request }) =>
      Effect.gen(function* executeConfirmAssetCoreAction() {
        const resolved = yield* resolveCoreMediaIngressPrincipal(request);

        const idempotencyKey = yield* requiredIdempotencyKey(headers);
        const correlationId = correlationFromRequest(request);
        const runtime = yield* ActionRuntime;
        return yield* provideConfirmAssetEvidence({
          payload,
          principal: resolved.principal,
          transport: { correlationId, idempotencyKey },
        })(
          runtime.runAction({
            payload,
            principal: resolved.principal,
            registration: confirmAssetAction,
            savedReply: 'answer',
            transport: { correlationId, idempotencyKey },
          }),
        ).pipe(Effect.catch((error) => pipe(error, coreActionConfirmAssetProblem, failIdentityProblem)));
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell Core Action defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
);
// @ontos-core-action upload-asset
const coreActionUploadAssetProblem = (
  error: ActionCoreError | typeof uploadAssetAction.descriptor.domainErrorSchema.Type,
): IdentityProblem =>
  Schema.is(uploadAssetAction.descriptor.domainErrorSchema)(error)
    ? Match.value(error).pipe(
        Match.tags({
          MediaForbidden: shellTargetForbiddenProblem,
          MediaTooLarge: shellPolicyUnprocessableProblem,
          MediaUnavailable: shellCapabilityUnavailableProblem,
        }),
        Match.exhaustive,
      )
    : identityProblem(error);

const coreActionUploadAssetGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreActionUploadAsset',
  (handlers) =>
    handlers.handle('executeUploadAsset', ({ headers, payload, request }) =>
      Effect.gen(function* executeUploadAssetCoreAction() {
        const resolved = yield* resolveCoreMediaIngressPrincipal(request);

        const idempotencyKey = yield* requiredIdempotencyKey(headers);
        const correlationId = correlationFromRequest(request);
        const runtime = yield* ActionRuntime;
        return yield* runtime
          .runAction({
            payload,
            principal: resolved.principal,
            registration: uploadAssetAction,
            savedReply: 'answer',
            transport: { correlationId, idempotencyKey },
          })
          .pipe(Effect.catch((error) => pipe(error, coreActionUploadAssetProblem, failIdentityProblem)));
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell Core Action defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
);

// @ontos-core-action save-tenant-theme
const coreActionSaveTenantThemeProblem = (
  error: ActionCoreError | typeof saveTenantThemeAction.descriptor.domainErrorSchema.Type,
): IdentityProblem =>
  Schema.is(saveTenantThemeAction.descriptor.domainErrorSchema)(error)
    ? Match.value(error).pipe(
        Match.tags({
          TenantThemeInvalid: shellPolicyUnprocessableProblem,
          TenantThemeUnavailable: shellCapabilityUnavailableProblem,
        }),
        Match.exhaustive,
      )
    : identityProblem(error);

const coreActionSaveTenantThemeGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreActionSaveTenantTheme',
  (handlers) =>
    handlers.handle('executeSaveTenantTheme', ({ headers, payload, request }) =>
      Effect.gen(function* executeSaveTenantThemeCoreAction() {
        const authentication = yield* AuthenticationService;
        const resolved = yield* authentication
          .resolveTenantContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
        yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
        if (resolved.state !== 'authenticated') {
          return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
        }
        const idempotencyKey = yield* requiredIdempotencyKey(headers);
        const correlationId = correlationFromRequest(request);
        const runtime = yield* ActionRuntime;
        return yield* runtime
          .runAction({
            payload,
            principal: withoutSelectedLegalEntity(resolved.principal),
            registration: saveTenantThemeAction,
            savedReply: 'answer',
            transport: { correlationId, idempotencyKey },
          })
          .pipe(Effect.catch((error) => pipe(error, coreActionSaveTenantThemeProblem, failIdentityProblem)));
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell Core Action defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
).pipe(Layer.provide(TenantThemeKitLive));

// @ontos-core-action attach-tenant-theme
const coreActionAttachTenantThemeProblem = (
  error: ActionCoreError | typeof attachTenantThemeAction.descriptor.domainErrorSchema.Type,
): IdentityProblem =>
  Schema.is(attachTenantThemeAction.descriptor.domainErrorSchema)(error)
    ? Match.value(error).pipe(
        Match.tags({
          TenantThemeNotFound: shellTargetNotFoundProblem,
          TenantThemeUnavailable: shellCapabilityUnavailableProblem,
        }),
        Match.exhaustive,
      )
    : identityProblem(error);

const coreActionAttachTenantThemeGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreActionAttachTenantTheme',
  (handlers) =>
    handlers.handle('executeAttachTenantTheme', ({ headers, payload, request }) =>
      Effect.gen(function* executeAttachTenantThemeCoreAction() {
        const authentication = yield* AuthenticationService;
        const resolved = yield* authentication
          .resolveTenantContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
        yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
        if (resolved.state !== 'authenticated') {
          return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
        }
        const idempotencyKey = yield* requiredIdempotencyKey(headers);
        const correlationId = correlationFromRequest(request);
        const runtime = yield* ActionRuntime;
        return yield* runtime
          .runAction({
            payload,
            principal: withoutSelectedLegalEntity(resolved.principal),
            registration: attachTenantThemeAction,
            savedReply: 'answer',
            transport: { correlationId, idempotencyKey },
          })
          .pipe(Effect.catch((error) => pipe(error, coreActionAttachTenantThemeProblem, failIdentityProblem)));
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell Core Action defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
);

// @ontos-core-action change-document-link
const coreActionChangeDocumentLinkProblem = (
  error: ActionCoreError | typeof changeDocumentLinkAction.descriptor.domainErrorSchema.Type,
): MediaActionProblem =>
  Schema.is(changeDocumentLinkAction.descriptor.domainErrorSchema)(error)
    ? Match.value(error).pipe(
        Match.tags({
          MediaAssetNotFound: shellTargetNotFoundProblem,
          MediaContentErased: shellContentErasedProblem,
          MediaForbidden: shellTargetForbiddenProblem,
          MediaUnavailable: shellCapabilityUnavailableProblem,
        }),
        Match.exhaustive,
      )
    : identityProblem(error);

const coreActionChangeDocumentLinkGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreActionChangeDocumentLink',
  (handlers) =>
    handlers.handle('executeChangeDocumentLink', ({ headers, payload, request }) =>
      Effect.gen(function* executeChangeDocumentLinkCoreAction() {
        const authentication = yield* AuthenticationService;
        const resolved = yield* authentication
          .resolveTenantContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
        yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
        if (resolved.state !== 'authenticated') {
          return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
        }
        const idempotencyKey = yield* requiredIdempotencyKey(headers);
        const correlationId = correlationFromRequest(request);
        const runtime = yield* ActionRuntime;
        return yield* runtime
          .runAction({
            payload,
            principal: resolved.principal,
            registration: changeDocumentLinkAction,
            savedReply: 'answer',
            transport: { correlationId, idempotencyKey },
          })
          .pipe(Effect.catch((error) => pipe(error, coreActionChangeDocumentLinkProblem, failIdentityProblem)));
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell Core Action defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
);

// @ontos-core-action grant-public-use
const coreActionGrantPublicUseProblem = (
  error: ActionCoreError | typeof grantPublicUseAction.descriptor.domainErrorSchema.Type,
): MediaActionProblem =>
  Schema.is(grantPublicUseAction.descriptor.domainErrorSchema)(error)
    ? Match.value(error).pipe(
        Match.tags({
          MediaAssetNotFound: shellTargetNotFoundProblem,
          MediaContentErased: shellContentErasedProblem,
          MediaNotReady: shellPolicyConflictProblem,
          MediaTypeNotPublic: shellPolicyUnprocessableProblem,
          MediaUnavailable: shellCapabilityUnavailableProblem,
        }),
        Match.exhaustive,
      )
    : identityProblem(error);

const coreActionGrantPublicUseGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreActionGrantPublicUse',
  (handlers) =>
    handlers.handle('executeGrantPublicUse', ({ headers, payload, request }) =>
      Effect.gen(function* executeGrantPublicUseCoreAction() {
        const authentication = yield* AuthenticationService;
        const resolved = yield* authentication
          .resolveTenantContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
        yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
        if (resolved.state !== 'authenticated') {
          return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
        }
        const idempotencyKey = yield* requiredIdempotencyKey(headers);
        const correlationId = correlationFromRequest(request);
        const runtime = yield* ActionRuntime;
        return yield* runtime
          .runAction({
            payload,
            principal: resolved.principal,
            registration: grantPublicUseAction,
            savedReply: 'answer',
            transport: { correlationId, idempotencyKey },
          })
          .pipe(Effect.catch((error) => pipe(error, coreActionGrantPublicUseProblem, failIdentityProblem)));
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell Core Action defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
);

// @ontos-core-action revoke-public-use
const coreActionRevokePublicUseProblem = (
  error: ActionCoreError | typeof revokePublicUseAction.descriptor.domainErrorSchema.Type,
): IdentityProblem =>
  Schema.is(revokePublicUseAction.descriptor.domainErrorSchema)(error)
    ? Match.value(error).pipe(
        Match.tags({
          MediaAssetNotFound: shellTargetNotFoundProblem,
          MediaUnavailable: shellCapabilityUnavailableProblem,
        }),
        Match.exhaustive,
      )
    : identityProblem(error);

const coreActionRevokePublicUseGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreActionRevokePublicUse',
  (handlers) =>
    handlers.handle('executeRevokePublicUse', ({ headers, payload, request }) =>
      Effect.gen(function* executeRevokePublicUseCoreAction() {
        const authentication = yield* AuthenticationService;
        const resolved = yield* authentication
          .resolveTenantContext(requestHeaders(request.headers))
          .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
        yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
        if (resolved.state !== 'authenticated') {
          return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
        }
        const idempotencyKey = yield* requiredIdempotencyKey(headers);
        const correlationId = correlationFromRequest(request);
        const runtime = yield* ActionRuntime;
        return yield* runtime
          .runAction({
            payload,
            principal: resolved.principal,
            registration: revokePublicUseAction,
            savedReply: 'answer',
            transport: { correlationId, idempotencyKey },
          })
          .pipe(Effect.catch((error) => pipe(error, coreActionRevokePublicUseProblem, failIdentityProblem)));
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell Core Action defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
);

// @ontos-codesmith-core-action-server-groups:end

/**
 * The one delivery of exact bytes, for whoever asks: the governed `download` Core Read decides afresh as `principal`,
 * and only an allowed decision opens the stored object, behind the verifier. `HEAD` stats it and reads no byte.
 */
const deliverCoreMediaBytes = Effect.fn('ShellCoreMedia.deliverBytes')(function* deliverCoreMediaBytes(input: {
  /** Named only by a document owner workload; the download Read matches it against the asset's links. */
  readonly documentRef?: typeof LinkedDocumentRefSchema.Type | undefined;
  readonly mediaAssetId: string;
  readonly principal: TrustedPrincipalContext;
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly statOnly?: boolean | undefined;
}) {
  const runtime = yield* ReadRuntime;
  let offered = Option.none<MediaVerifiableAssetOffer>();
  // The tenant is the authenticated principal's, never the request's: another tenant's id is "not found".
  const mediaAssetRef = {
    moduleId: 'core.media',
    resourceId: input.mediaAssetId,
    resourceType: 'core.media.asset',
    tenantId: input.principal.tenantId,
  } as const;
  const authorization = yield* runtime
    .runRead({
      input: input.documentRef === undefined ? { mediaAssetRef } : { documentRef: input.documentRef, mediaAssetRef },
      principal: input.principal,
      registration: assetDownloadRead,
      transport: { correlationId: correlationFromRequest(input.request) },
    })
    .pipe(
      Effect.provideService(MediaDownloadSource, {
        offer: (asset) =>
          Effect.sync(() => {
            offered = Option.some(asset);
          }),
      }),
      Effect.catch((error) =>
        Match.value(error).pipe(
          Match.tag('MediaContentErased', () => failIdentityProblem(shellContentErasedProblem())),
          Match.tag('MediaNotReady', () => failIdentityProblem(shellPolicyConflictProblem())),
          Match.orElse((other) => pipe(other, identityProblem, failIdentityProblem)),
        ),
      ),
    );
  // The Read offered the stored object's facts after its decision; they are used only now that it completed.
  if (Option.isNone(offered)) {
    return yield* failIdentityProblem(shellCapabilityUnavailableProblem());
  }
  // HEAD falls back to this GET route: it is its own decision too. It stats the stored object and reads no byte,
  // so it never answers success for an object GET would refuse before its first byte.
  if (input.statOnly === true || input.request.method === 'HEAD') {
    yield* checkConfirmedBytes(offered.value).pipe(
      Effect.catchTags({
        MediaContentErased: () => failIdentityProblem(shellContentErasedProblem()),
        MediaNotReady: () => failIdentityProblem(shellPolicyConflictProblem()),
        MediaUnavailable: () => failIdentityProblem(shellCapabilityUnavailableProblem()),
      }),
    );
    return HttpServerResponse.empty({ headers: downloadResponseHeaders(authorization) });
  }
  const download = yield* streamConfirmedBytes(offered.value, authorization).pipe(
    Effect.catchTags({
      MediaContentErased: () => failIdentityProblem(shellContentErasedProblem()),
      MediaIntegrityFailed: () => failIdentityProblem(shellPolicyUnprocessableProblem()),
      MediaNotReady: () => failIdentityProblem(shellPolicyConflictProblem()),
      MediaUnavailable: () => failIdentityProblem(shellCapabilityUnavailableProblem()),
    }),
  );
  return HttpServerResponse.stream(download.body, { headers: downloadResponseHeaders(authorization) });
});

/**
 * Core Media byte delivery (#1443 download, #1436 transfer). Each request is its own decision: it authenticates,
 * runs the governed `download` Core Read (authorization, module state, evidence, all fresh), and only an allowed
 * request opens the stored object and streams it through the verifier. No URL, token or decision outlives the
 * request; `Range` and every conditional header are ignored, so a retry or reconnect is a new request and a new
 * decision, while a transfer already authorized at its start finishes even if the Permission is revoked meanwhile.
 */
const coreMediaDownloadGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'coreMediaDownload', (handlers) =>
  handlers.handle('downloadAsset', ({ params, request }) =>
    Effect.gen(function* downloadCoreMediaAsset() {
      const authentication = yield* AuthenticationService;
      const resolved = yield* authentication
        .resolveTenantContext(requestHeaders(request.headers))
        .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
      yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
      if (resolved.state !== 'authenticated') {
        return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
      }
      return yield* deliverCoreMediaBytes({
        mediaAssetId: params.mediaAssetId,
        principal: resolved.principal,
        request,
      });
    }).pipe(
      recoverUnexpectedDefect(request, 'Unexpected Core Media download defect', () =>
        failIdentityProblem(shellInternalProblem()),
      ),
    ),
  ),
);

/** The one Core Media workload of the first document owner (#1791): it carries no other capability. */
const catalogDocumentDownloadWorkload = registerSystemWorkload({ jobKey: 'core.media.catalog-document-download' });
const CATALOG_APP_ID = 'catalog';

/**
 * Authenticates one module deployment (`appId`) by the module credential it already holds, and only while that credential
 * attests exactly the installed app, build and composition and Core still resolves it: an active binding of an active
 * `service` principal in an active tenant, the same admission as the delegated issuance. Any other key, a person's or
 * another module's, is refused. The module's principal lives in the platform tenant and serves every tenant, so its tenant
 * is not compared with the asset's: the asset's tenant is bounded by that tenant's own workload enrolment.
 */
const authenticateMediaModuleCaller = Effect.fn('ShellCoreMedia.authenticateModuleCaller')(
  function* authenticateMediaModuleCaller(appId: string, rawKey: string | undefined) {
    if (rawKey === undefined || rawKey.trim().length === 0) {
      return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
    }
    const keys = yield* ApiKeyService;
    const verified = yield* keys
      .verify(rawKey.trim())
      .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
    const attested = yield* loadGatewayModuleBindingOf(verified.providerKeyId).pipe(
      Effect.catchTag('InstalledModuleCatalogUnavailableError', () =>
        failIdentityProblem(shellCapabilityUnavailableProblem()),
      ),
      Effect.catchTag('GatewayDelegationPolicyUnavailable', () =>
        failIdentityProblem(shellCapabilityUnavailableProblem()),
      ),
    );
    const catalog = yield* ShellInstalledModuleCatalog;
    const installed = yield* catalog.load.pipe(
      Effect.catchTag('InstalledModuleCatalogUnavailableError', () =>
        failIdentityProblem(shellCapabilityUnavailableProblem()),
      ),
    );
    const binding = Option.getOrUndefined(attested);
    const contract = installed.contracts.find((candidate) => candidate.deployment.appId === appId);
    if (
      binding?.sourceAppId !== appId ||
      binding.compositionRevision !== installed.composition.revision ||
      binding.sourceBuildMarker !== contract?.deployment.buildMarker
    ) {
      return yield* failIdentityProblem(shellTargetForbiddenProblem());
    }
    const caller = yield* (yield* PrincipalResolver)
      .resolveBetterAuthApiKey(verified.providerKeyId)
      .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
    if (caller.principalKind !== 'service') {
      return yield* failIdentityProblem(shellTargetForbiddenProblem());
    }
    return yield* Effect.void;
  },
);

/**
 * The byte transport of the document owner (#1791). Catalog authenticates as its deployment; the Shell, which alone holds
 * the object store, then runs the download as the asset tenant's one enrolled workload of that owner. The `download` Read
 * still requires an active link of the exact asset to the exact document the caller names, so neither the credential
 * nor the enrolment alone opens anything. The workload selects no company: only a company-less asset is delivered this way.
 */
const coreMediaDocumentDownloadGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreMediaDocumentDownload',
  (handlers) =>
    handlers.handle('downloadDocumentAsset', ({ headers, payload, request }) =>
      Effect.gen(function* downloadCatalogDocumentAsset() {
        yield* authenticateMediaModuleCaller(CATALOG_APP_ID, headers['x-api-key']);
        const crypto = yield* SecureRandom.SecureRandom;
        const runReference = yield* crypto.uuidV4();
        const resolver = yield* SystemPrincipalContextResolver;
        const principal = yield* resolver
          .resolveEnrolled({
            registration: catalogDocumentDownloadWorkload,
            runReference,
            tenantId: payload.mediaAssetRef.tenantId,
          })
          .pipe(
            Effect.catch((error) =>
              failIdentityProblem(
                Predicate.isTagged(error, 'SystemPrincipalContextDeniedError')
                  ? shellTargetForbiddenProblem()
                  : shellCapabilityUnavailableProblem(),
              ),
            ),
          );
        return yield* deliverCoreMediaBytes({
          documentRef: payload.documentRef,
          mediaAssetId: payload.mediaAssetRef.resourceId,
          principal,
          request,
          statOnly: payload.statOnly,
        });
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Core Media document download defect', () =>
          failIdentityProblem(shellInternalProblem()),
        ),
      ),
    ),
);

/**
 * The failure of a Core Media upload as the client sees it: the media outcomes keep the status ERRORS.md gives them
 * (403 refused capability, 404 absent, foreign or another principal's, 409 state or content conflict, 410 disposed content,
 * 411 body of unstated length,
 * 422 proven corruption, 503 uncertain or unavailable), and every Action or Read failure of the confirm step keeps
 * its identity mapping. No problem carries a key, a digest, a locator or a provider message.
 */
const mediaUploadProblem = (error: IdentityRuntimeError | MediaFailure): MediaUploadProblem => {
  if (!isMediaFailure(error)) {
    return identityProblem(error);
  }
  return Match.value(error).pipe(
    Match.tags({
      ActionRequestHashConflict: shellPolicyConflictProblem,
      MediaAssetNotFound: shellTargetNotFoundProblem,
      MediaContentConflict: shellPolicyConflictProblem,
      MediaContentErased: shellContentErasedProblem,
      MediaDisposalBlocked: shellPolicyConflictProblem,
      MediaForbidden: shellTargetForbiddenProblem,
      MediaIngestUncertain: shellCapabilityUnavailableProblem,
      MediaIntegrityFailed: shellPolicyUnprocessableProblem,
      MediaLengthRequired: shellLengthRequiredProblem,
      MediaNotReady: shellPolicyConflictProblem,
      MediaTooLarge: shellPolicyUnprocessableProblem,
      MediaUnavailable: shellCapabilityUnavailableProblem,
    }),
    Match.exhaustive,
  );
};

/** Every answer of the upload edge, the failures too, is private, never cached and never sniffed. */
const privateUploadResponse = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeaders(response, uploadResponseHeaders)),
);

/**
 * The byte hop and the confirm of one reserved asset for one authenticated principal: the reserved row is read
 * through the `authenticated_principal` byte-source Read, the request body is streamed into the object store outside
 * any Core transaction, and the confirm Action, run as the same principal, seals the asset `ready`.
 */
const readReservedMediaAsset = Effect.fn('ShellCoreMedia.readReservedAsset')(function* readReservedMediaAsset(
  principal: TrustedPrincipalContext,
  mediaAssetRef: MediaAssetRef,
  request: HttpServerRequest.HttpServerRequest,
) {
  const reads = yield* ReadRuntime;
  let offered = Option.none<MediaByteSourceOffer>();
  yield* reads
    .runRead({
      input: { mediaAssetRef },
      // A copy of a machine principal would lose the provenance Core trusts it by, so only a selection is stripped.
      principal: principal.legalEntityId === undefined ? principal : withoutSelectedLegalEntity(principal),
      registration: assetByteSourceRead,
      transport: { correlationId: correlationFromRequest(request) },
    })
    .pipe(
      Effect.provideService(MediaByteSource, {
        offer: (asset) =>
          Effect.sync(() => {
            offered = Option.some(asset);
          }),
      }),
      Effect.mapError(mediaUploadProblem),
    );
  // The Read offered the reserved row after its decision; it is used only now that the Read completed.
  if (Option.isNone(offered)) {
    return yield* Effect.fail(shellCapabilityUnavailableProblem());
  }
  return offered.value;
});

const receiveCoreMediaBytes = Effect.fn('ShellCoreMedia.receiveBytes')(function* receiveCoreMediaBytes<BodyError>(
  principal: TrustedPrincipalContext,
  mediaAssetRef: MediaAssetRef,
  request: HttpServerRequest.HttpServerRequest,
  body: Stream.Stream<Uint8Array, BodyError>,
) {
  const correlationId = correlationFromRequest(request);
  const asset = yield* readReservedMediaAsset(principal, mediaAssetRef, request);
  const actions = yield* ActionRuntime;
  // Each request is its own fresh decision of the confirm capability, even when two requests share a correlation
  // and a clock reading; the asset row arbitrates, never the key.
  const [nanos, first, second] = yield* Effect.all([Clock.currentTimeNanos, Random.nextInt, Random.nextInt], {
    concurrency: 1,
  });
  const attempt = `${correlationId}\0${nanos}\0${first}\0${second}`;
  const confirmation = confirmAssetRequest(mediaAssetRef, attempt);
  const lateWrite = confirmAssetRequest(mediaAssetRef, `${attempt}\0late-write`);
  return yield* ingestMediaBytes({
    asset,
    body,
    confirm: (verification, beforeBytes) => {
      // A late write is reported after this attempt's invocation ended: it is a request of its own.
      const { idempotencyKey, payload } = verification.outcome === 'late_write_left' ? lateWrite : confirmation;
      return actions
        .runAction({
          expectedFailureTag: beforeBytes === true ? 'MediaIngestUncertain' : undefined,
          payload,
          principal,
          registration: confirmAssetAction,
          transport: { correlationId, idempotencyKey },
        })
        .pipe(Effect.provideService(StoredMediaObjectVerification, verification));
    },
    // Read again after the bytes moved, when a disposal may have been accepted in between.
    contentDisposed: readReservedMediaAsset(principal, mediaAssetRef, request).pipe(
      Effect.map((current) => current.contentDisposalRequestedAt !== null),
    ),
    contentLength: parseContentLength(headerValue(request.headers, 'content-length')),
    mediaAssetRef,
    principalId: principal.principalId,
    selectedLegalEntityId: principal.legalEntityId,
  }).pipe(Effect.mapError(mediaUploadProblem));
});

/** The one module that stores images it fetched itself, the workload it stores them as, and the largest one. */
const SYMMY_APP_ID = 'symmy-integration';
const moduleIngestWorkload = registerSystemWorkload({ jobKey: 'core.media.module-ingest' });
const MODULE_ASSET_MAX_BYTES = 10 * 1024 * 1024;

/**
 * The module credential serves every Tenant, so what bounds it is the named Tenant's own enrolment of the ingest
 * workload: a Tenant without one is refused.
 */
const resolveModuleIngestPrincipal = Effect.fn('ShellCoreMedia.resolveModuleIngest')(
  function* resolveModuleIngestPrincipal(tenantId: string) {
    const crypto = yield* SecureRandom.SecureRandom;
    const resolver = yield* SystemPrincipalContextResolver;
    return yield* resolver
      .resolveEnrolled({ registration: moduleIngestWorkload, runReference: yield* crypto.uuidV4(), tenantId })
      .pipe(
        Effect.catch((error) =>
          failIdentityProblem(
            Predicate.isTagged(error, 'SystemPrincipalContextDeniedError')
              ? shellTargetForbiddenProblem()
              : shellCapabilityUnavailableProblem(),
          ),
        ),
      );
  },
);

interface ReceivedModuleBytes {
  length: number;
  readonly parts: Uint8Array[];
}

/**
 * The whole image of a module upload, read before anything is reserved: no more than its stated length, and bytes
 * that are the declared image and have the declared digest. What fails here leaves no asset behind.
 */
const readModuleAsset = Effect.fn('ShellCoreMedia.readModuleAsset')(function* readModuleAsset(
  request: HttpServerRequest.HttpServerRequest,
  declared: { readonly byteSize: number; readonly contentSha256: string; readonly mimeType: string },
) {
  const chunks = yield* request.stream.pipe(
    Stream.mapError(() => shellCapabilityUnavailableProblem()),
    Stream.runFoldEffect(
      (): ReceivedModuleBytes => ({ length: 0, parts: [] }),
      (received, chunk) => {
        received.parts.push(chunk);
        received.length += chunk.byteLength;
        return received.length > declared.byteSize
          ? Effect.fail(shellPolicyConflictProblem())
          : Effect.succeed(received);
      },
    ),
  );
  if (chunks.length !== declared.byteSize) {
    return yield* Effect.fail(shellPolicyConflictProblem());
  }
  const bytes = new Uint8Array(chunks.length);
  let offset = 0;
  for (const part of chunks.parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  if (!hasPublicMediaSignature(declared.mimeType, bytes) || Hex.encode(sha256(bytes)) !== declared.contentSha256) {
    return yield* failIdentityProblem(shellPolicyUnprocessableProblem());
  }
  return bytes;
});

/** A grant answers the current public id when there is one, so every request states its own. */
const grantModuleAsset = Effect.fn('ShellCoreMedia.grantModuleAsset')(function* grantModuleAsset(
  principal: TrustedPrincipalContext,
  mediaAssetRef: MediaAssetRef,
  request: HttpServerRequest.HttpServerRequest,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const actions = yield* ActionRuntime;
  return yield* actions
    .runAction({
      payload: { mediaAssetRef },
      principal,
      registration: grantPublicUseAction,
      transport: { correlationId: correlationFromRequest(request), idempotencyKey: yield* crypto.uuidV4() },
    })
    .pipe(Effect.catch((error) => pipe(error, coreActionGrantPublicUseProblem, failIdentityProblem)));
});

/**
 * One image a module stored for its own records. The module authenticates as its deployment; the Shell, which alone
 * holds the object store, reserves the asset, takes its bytes, seals it and publishes it for the Storefront as the
 * Tenant's one enrolled `core.media.module-ingest` workload, so a Tenant without that enrolment stores nothing. A
 * repeated request with the same key completes the same asset.
 */
const coreMediaModuleIngestGroupLive = HttpApiBuilder.group(
  ShellAuthenticationApi,
  'coreMediaModuleIngest',
  (handlers) =>
    handlers
      .handle('ingestModuleAsset', ({ headers, request }) =>
        Effect.gen(function* ingestModuleAsset() {
          yield* privateUploadResponse;
          yield* authenticateMediaModuleCaller(SYMMY_APP_ID, headers['x-api-key']);
          const byteSize = parseContentLength(headerValue(request.headers, 'content-length'));
          if (byteSize === undefined) {
            return yield* Effect.fail(shellLengthRequiredProblem());
          }
          const mimeType = headers['content-type'];
          if (byteSize > MODULE_ASSET_MAX_BYTES || !PUBLIC_MEDIA_MIME_TYPES.includes(mimeType)) {
            return yield* failIdentityProblem(shellPolicyUnprocessableProblem());
          }
          const payload = yield* Schema.decodeUnknownEffect(UploadAssetPayloadSchema)({
            declaredByteSize: byteSize,
            declaredContentSha256: headers['x-media-content-sha256'],
            displayFilename: headers['x-media-file-name'],
            ingestionSource: 'integration',
            mimeType,
          }).pipe(Effect.catchTag('SchemaError', () => failIdentityProblem(shellPolicyUnprocessableProblem())));
          // The body is read only for a Tenant that enrolled the ingest workload.
          const { bytes, principal } = yield* resolveModuleIngestPrincipal(headers['x-media-tenant-id']).pipe(
            Effect.flatMap((enrolled) =>
              readModuleAsset(request, { byteSize, contentSha256: payload.declaredContentSha256, mimeType }).pipe(
                Effect.map((received) => ({ bytes: received, principal: enrolled })),
              ),
            ),
          );
          const actions = yield* ActionRuntime;
          const correlationId = correlationFromRequest(request);
          const reserved = yield* actions
            .runAction({
              payload,
              principal,
              registration: uploadAssetAction,
              savedReply: 'answer',
              transport: { correlationId, idempotencyKey: headers['idempotency-key'] },
            })
            .pipe(Effect.catch((error) => pipe(error, coreActionUploadAssetProblem, failIdentityProblem)));
          yield* receiveCoreMediaBytes(principal, reserved.mediaAssetRef, request, Stream.make(bytes));
          const granted = yield* grantModuleAsset(principal, reserved.mediaAssetRef, request);
          return { mediaAssetRef: granted.mediaAssetRef, publicId: granted.publicId };
        }).pipe(
          recoverUnexpectedDefect(request, 'Unexpected Core Media module upload defect', () =>
            Effect.fail(shellInternalProblem()),
          ),
        ),
      )
      .handle('publishModuleAsset', ({ headers, params, request }) =>
        Effect.gen(function* publishModuleAsset() {
          yield* privateUploadResponse;
          yield* authenticateMediaModuleCaller(SYMMY_APP_ID, headers['x-api-key']);
          const principal = yield* resolveModuleIngestPrincipal(headers['x-media-tenant-id']);
          const mediaAssetRef = {
            moduleId: 'core.media',
            resourceId: params.mediaAssetId,
            resourceType: 'core.media.asset',
            tenantId: principal.tenantId,
          } as const;
          const asset = yield* readReservedMediaAsset(principal, mediaAssetRef, request);
          // Only what this ingest workload stored is its to publish: a person's private file stays private.
          if (asset.processingStatus !== 'ready' || !isCallersReservation(asset, principal)) {
            return yield* failIdentityProblem(shellTargetNotFoundProblem());
          }
          const granted = yield* grantModuleAsset(principal, mediaAssetRef, request);
          return { mediaAssetRef: granted.mediaAssetRef, publicId: granted.publicId };
        }).pipe(
          recoverUnexpectedDefect(request, 'Unexpected Core Media module publication defect', () =>
            Effect.fail(shellInternalProblem()),
          ),
        ),
      ),
);

/**
 * Core Media byte ingress (#1433 upload, #1430): the middle leg of reserve, stream, confirm. It authenticates the
 * caller, reads the reserved row through the `authenticated_principal` byte-source Read (no capability: the row and
 * the reserving principal authorize the byte hop), streams the body into the object store OUTSIDE any Core
 * transaction through `ingestMediaBytes`, and answers only after the confirm Action, run as the caller, sealed the
 * asset `ready`. The success is `ready`; anything the bytes did not prove is a typed non-success and the same asset
 * stays recoverable by the same PUT.
 */
const coreMediaUploadGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'coreMediaUpload', (handlers) =>
  handlers.handle('uploadAssetBytes', ({ params, request }) =>
    Effect.gen(function* uploadCoreMediaBytes() {
      yield* privateUploadResponse;
      const { principal } = yield* resolveCoreMediaIngressPrincipal(request);
      // The tenant is the authenticated principal's, never the request's: another tenant's id is "not found".
      const mediaAssetRef = {
        moduleId: 'core.media',
        resourceId: params.mediaAssetId,
        resourceType: 'core.media.asset',
        tenantId: principal.tenantId,
      } as const;
      return yield* receiveCoreMediaBytes(principal, mediaAssetRef, request, request.stream);
    }).pipe(
      recoverUnexpectedDefect(request, 'Unexpected Core Media upload defect', () =>
        Effect.fail(shellInternalProblem()),
      ),
    ),
  ),
);

/** The failures of the two disposal Actions as the client sees them, with the status ERRORS.md gives them. */
const coreMediaDisposalProblem = (
  error: ActionCoreError | typeof requestAssetDisposalAction.descriptor.domainErrorSchema.Type,
): IdentityProblem =>
  Schema.is(requestAssetDisposalAction.descriptor.domainErrorSchema)(error)
    ? Match.value(error).pipe(
        Match.tags({
          MediaAssetNotFound: shellTargetNotFoundProblem,
          MediaContentConflict: shellPolicyConflictProblem,
          MediaDisposalBlocked: shellPolicyConflictProblem,
          MediaForbidden: shellTargetForbiddenProblem,
          MediaUnavailable: shellCapabilityUnavailableProblem,
        }),
        Match.exhaustive,
      )
    : identityProblem(error);

/**
 * Core Media content disposal (ADR-0042, #1558). Every call is the caller's own: the request Action under the client's
 * idempotency key, then the erasure with no Core transaction held, recorded by the outcome Action with the erasure as
 * its request-scoped proof. A key that already committed authorizes nothing, so the request is then decided again under
 * a key of this call: the same decision changes nothing and lets the disposal resume. A restore hold does not apply:
 * a disposal only takes content away.
 */
const coreMediaDisposalGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'coreMediaDisposal', (handlers) =>
  handlers.handle('disposeAsset', ({ headers, params, payload, request }) =>
    Effect.gen(function* disposeCoreMediaAsset() {
      const authentication = yield* AuthenticationService;
      const resolved = yield* authentication
        .resolveTenantContext(requestHeaders(request.headers))
        .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
      yield* forwardSetCookieHeaders(resolved.setCookieHeaders);
      if (resolved.state !== 'authenticated') {
        return yield* failIdentityProblem(shellAuthenticationRequiredProblem());
      }
      const idempotencyKey = yield* requiredIdempotencyKey(headers);
      const { principal } = resolved;
      // The tenant is the authenticated principal's, never the request's: another tenant's id is "not found".
      const mediaAssetRef = {
        moduleId: 'core.media',
        resourceId: params.mediaAssetId,
        resourceType: 'core.media.asset',
        tenantId: principal.tenantId,
      } as const;
      const correlationId = correlationFromRequest(request);
      const actions = yield* ActionRuntime;
      const attemptKey = Effect.all([Clock.currentTimeNanos, Random.nextInt, Random.nextInt], { concurrency: 1 }).pipe(
        Effect.map(([nanos, first, second]) =>
          disposalAttemptKey(mediaAssetRef, `${correlationId}\0${nanos}\0${first}\0${second}`),
        ),
      );
      const requestDisposal = (key: string) =>
        actions.runAction({
          payload: { decision: payload.decision, mediaAssetRef },
          principal,
          registration: requestAssetDisposalAction,
          transport: { correlationId, idempotencyKey: key },
        });
      return yield* disposeMediaContent({
        mediaAssetRef,
        record: (finding) =>
          attemptKey.pipe(
            Effect.flatMap((key) =>
              actions.runAction({
                payload: { mediaAssetRef },
                principal,
                registration: recordAssetDisposalOutcomeAction,
                transport: { correlationId, idempotencyKey: key },
              }),
            ),
            Effect.provideService(ProvenMediaDisposalFinding, finding),
          ),
        request: requestDisposal(idempotencyKey).pipe(
          Effect.catchTag('ActionAlreadyCommitted', () => attemptKey.pipe(Effect.flatMap(requestDisposal))),
        ),
      }).pipe(Effect.catch((error) => pipe(error, coreMediaDisposalProblem, failIdentityProblem)));
    }).pipe(
      recoverUnexpectedDefect(request, 'Unexpected Core Media disposal defect', () =>
        failIdentityProblem(shellInternalProblem()),
      ),
    ),
  ),
);

/**
 * The Core operations the Shell host serves to modules (#1443 P2): Core Media Current V1 for Catalog. The caller is a
 * MODULE relaying its requester as an audience-scoped Bearer assertion (never a session cookie), so this endpoint is
 * the only Shell route that reads one; `authenticateHostedOperation` verifies, redeems it once and requires that the
 * calling module's installed release declares exactly this operation, and the read then runs as the requester.
 */
export const hostedAssetCurrent = Effect.fn('CoreHostedOperation.handle')(function* hostedCurrent(input: {
  readonly payload: typeof assetCurrentRead.descriptor.inputSchema.Type;
  readonly request: Pick<HttpServerRequest.HttpServerRequest, 'headers'>;
}) {
  const { headers } = input.request;
  // Validate before spending the assertion: the governed handler is entered only after caller admission.
  const correlationId = headers['x-correlation-id'];
  if (
    correlationId === undefined ||
    correlationId.trim().length === 0 ||
    Result.isFailure(Schema.decodeUnknownResult(ActionTransportMetadataSchema.fields.correlationId)(correlationId))
  ) {
    return yield* Effect.fail(hostedOperationProblems.invalid());
  }
  return yield* Effect.gen(function* runHostedCurrent() {
    const { installed, principal } = yield* authenticateHostedOperation(assetCurrentRead)(
      Redacted.make(headers['authorization']),
      hostedOperationProblems,
    );
    const handler = makeGovernedReadHttpHandler({
      audience: SHELL_HOST_APP_ID,
      authenticatePrincipal: () => Effect.succeed(principal),
      problems: hostedOperationProblems,
      registration: assetCurrentRead,
    });
    // Build a request-local layer from the checked snapshot, never the unbound boot instance.
    const readRuntime = yield* Layer.build(Layer.fresh(ReadRuntimeLive)).pipe(
      Effect.provideService(CoreReadReceiverBindings, coreHostedReadReceiverBindings(installed)),
    );
    return yield* Effect.provideContext(handler(input), readRuntime);
  }).pipe(
    Effect.scoped,
    recoverUnexpectedDefect(
      input.request,
      'Unexpected hosted Core read defect',
      () => Effect.fail(hostedOperationProblems.internal()),
      (cause) => ({ reasons: cause.reasons.map((reason) => reason._tag) }),
    ),
  );
});

const coreHostedOperationsGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'coreHostedOperations', (handlers) =>
  handlers.handle('assetCurrent', hostedAssetCurrent),
);

/**
 * The technical guard on one step of the content digest (`CORE_MEDIA_DIGEST_STEP_TIMEOUT_MS`, never a product limit
 * and never a bound on the whole object). A host with a malformed value still boots, like the object store below:
 * the failure is logged and the built-in default applies.
 */
export const makeCoreMediaDigestStepTimeoutLive = (options: Parameters<typeof mediaDigestStepTimeoutLayer>[0] = {}) =>
  mediaDigestStepTimeoutLayer(options).pipe(
    Layer.catchTag('ObjectStorageConfigError', (failure) =>
      Layer.effectDiscard(
        Effect.logWarning('core.media.digest-step-timeout.invalid').pipe(
          Effect.annotateLogs({ reason: failure.reason }),
        ),
      ),
    ),
  );
const coreMediaDigestStepTimeoutLive = makeCoreMediaDigestStepTimeoutLive();

/**
 * The object store of Core Media. A host without a valid S3 configuration still boots: a reservation is refused with
 * no row, and every download ends as a retryable 503, because the unconfigured port matches no asset and reaches no
 * provider.
 */
const coreMediaObjectStoreLive = Layer.effect(
  ObjectStorage,
  loadS3ObjectStorageConfig().pipe(
    Effect.flatMap(makeS3ObjectStorage),
    Effect.catchTag('ObjectStorageConfigError', (failure) =>
      Effect.logWarning('core.media.object-storage.unconfigured').pipe(
        Effect.annotateLogs({ reason: failure.reason }),
        Effect.as(unconfiguredObjectStorage),
      ),
    ),
  ),
).pipe(Layer.provide(Layer.mergeAll(FetchHttpClient.layer, ShellCryptoLive)));

/**
 * What every Core Media route needs from the host: the object store and, beside it, the digest step guard that the
 * routes digesting bytes (download, byte PUT, confirm) read.
 */
const coreMediaRestoreHoldLive = mediaRestoreHoldLayer();

/** The metadata Read and the rename Action are withheld for a held tenant like the byte routes (#1792). */
const coreReadAssetMetadataHeldGroupLive = coreReadAssetMetadataGroupLive.pipe(Layer.provide(coreMediaRestoreHoldLive));
const coreActionRenameDisplayFilenameHeldGroupLive = coreActionRenameDisplayFilenameGroupLive.pipe(
  Layer.provide(coreMediaRestoreHoldLive),
);
const coreActionChangeDocumentLinkHeldGroupLive = coreActionChangeDocumentLinkGroupLive.pipe(
  Layer.provide(coreMediaRestoreHoldLive),
);

const coreMediaObjectStorageLive = Layer.mergeAll(
  coreMediaObjectStoreLive,
  coreMediaDigestStepTimeoutLive,
  coreMediaRestoreHoldLive,
);

/** The one workload that may record proven corruption: it carries no other capability (ADR-0030, `accessWorkload`). */
const coreMediaIntegrityWorkload = registerSystemWorkload({ jobKey: 'core.media.integrity' });

/**
 * Hands proven corruption to the integrity Action as the tenant's enrolled `core.media.integrity` workload principal:
 * the single active `system` principal the operator bound to that key in the asset's tenant (never the reader, who may
 * hold no write capability). The finding travels as the Action's request-scoped proof service, never as a payload
 * field. A tenant with no (or an ambiguous) enrolment, or a failed recording, changes nothing the client saw and is
 * logged as unrecorded; the next verification finds the same corruption and records it again.
 */
const coreMediaIntegrityRecorderLive = Layer.effect(
  MediaIntegrityRecorder,
  Effect.gen(function* makeCoreMediaIntegrityRecorder() {
    const actions = yield* ActionRuntime;
    const resolver = yield* SystemPrincipalContextResolver;
    return {
      record: (finding, mediaAssetRef) => {
        const request = integrityRecordRequest(finding, mediaAssetRef);
        return resolver
          .resolveEnrolled({
            registration: coreMediaIntegrityWorkload,
            runReference: request.transport.correlationId,
            tenantId: mediaAssetRef.tenantId,
          })
          .pipe(
            Effect.flatMap((principal) =>
              actions.runAction({ ...request, principal, registration: recordAssetIntegrityFailureAction }),
            ),
            Effect.provideService(ProvenMediaIntegrityFinding, finding),
            Effect.asVoid,
            Effect.matchEffect({
              onFailure: (error) =>
                logMediaRecovery({
                  category: 'unresolved',
                  operation: 'integrity',
                  ref: mediaRecoveryRef(finding.storageKey),
                }).pipe(
                  Effect.andThen(Effect.logWarning('core.media.integrity.unrecorded')),
                  Effect.annotateLogs({ failure: error._tag }),
                ),
              onSuccess: () => Effect.void,
            }),
          );
      },
    };
  }),
).pipe(Layer.provide(SystemPrincipalContextResolverLive));

/** The download route with its composed dependencies: the object store and the integrity recorder. */
const coreMediaDownloadHandlersLive = coreMediaDownloadGroupLive.pipe(
  Layer.provide(Layer.mergeAll(coreMediaObjectStorageLive, coreMediaIntegrityRecorderLive)),
);
/** The document owner's byte route: the same object store and recorder, plus the workload resolver. */
const coreMediaDocumentDownloadHandlersLive = coreMediaDocumentDownloadGroupLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      coreMediaObjectStorageLive,
      coreMediaIntegrityRecorderLive,
      SystemPrincipalContextResolverLive,
      ShellCryptoLive,
    ),
  ),
);
/** The module upload route: the object store and the workload resolver of the Tenant's enrolled ingest principal. */
const coreMediaModuleIngestHandlersLive = coreMediaModuleIngestGroupLive.pipe(
  Layer.provide(Layer.mergeAll(coreMediaObjectStorageLive, SystemPrincipalContextResolverLive, ShellCryptoLive)),
);
/** The upload route with its composed dependency: the object store. The confirm Action runs under the caller. */
const coreMediaUploadHandlersLive = coreMediaUploadGroupLive.pipe(Layer.provide(coreMediaObjectStorageLive));
/** The disposal route with its composed dependency: the object store it erases from. Both Actions run as the caller. */
const coreMediaDisposalHandlersLive = coreMediaDisposalGroupLive.pipe(Layer.provide(coreMediaObjectStorageLive));
const publicMediaHandlersLive = publicMediaGroupLive.pipe(Layer.provide(coreMediaObjectStorageLive));

// @ontos-codesmith-core-action-server-handlers:start

// @ontos-core-action confirm-asset
const coreActionConfirmAssetHandlersLive = coreActionConfirmAssetGroupLive.pipe(
  Layer.provide(coreMediaObjectStorageLive),
);

// @ontos-core-action upload-asset
const coreActionUploadAssetHandlersLive = coreActionUploadAssetGroupLive.pipe(
  Layer.provide(coreMediaObjectStorageLive),
);
// @ontos-codesmith-core-action-server-handlers:end

const runtimeObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
  Layer.succeed(UrlParams.CurrentRedactedNames, authenticationQueryRedactions),
);

/** The scoped Fetch edge for the generated Storefront Registry clients: the client's binding. */
const storefrontRegistryReleaseFetchLive = Layer.effect(
  FetchHttpClient.Fetch,
  Effect.gen(function* storefrontRegistryReleaseFetchLayer() {
    const services = yield* Effect.context<ActiveApplicationCompositionService>();
    return flow(forwardStorefrontRegistryRelease, Effect.runPromiseWith(services));
  }),
);
/** The scoped Fetch edge for the generated Payment route Read, capture and recovery clients. */
const paymentOwnerReleaseFetchLive = Layer.effect(
  FetchHttpClient.Fetch,
  Effect.gen(function* paymentOwnerReleaseFetchLayer() {
    const services = yield* Effect.context<ActiveApplicationCompositionService>();
    return flow(forwardPaymentOwnerRelease, Effect.runPromiseWith(services));
  }),
);

type ShellAuthenticationLayer = Layer.Layer<AuthenticationService, Layer.Error<typeof authenticationServiceLive>>;
type ShellModuleStateLayer = Layer.Layer<TenantModuleStateService, Layer.Error<typeof tenantModuleStateServiceLive>>;

const compositionHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(compositionHttpClientLive));
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(compositionSourceLive),
);
const approvedModuleCatalogLive = ShellInstalledModuleCatalogLive.pipe(Layer.provide(activeApplicationCompositionLive));

/** A suite may pin the Shell's own read authority; production reads the active composition. */
const shellReadAuthorityLayerFor = (shellReadAuthority: ActiveApplicationCompositionServiceContract | undefined) =>
  shellReadAuthority === undefined
    ? activeApplicationCompositionLive
    : Layer.succeed(ActiveApplicationCompositionService, shellReadAuthority);
const approvedGatewayIssuerLive = GatewayIssuerLive.pipe(
  Layer.provide(approvedModuleCatalogLive),
  Layer.provide(GatewayScopeGrantRegistrarLive.pipe(Layer.provide(Reactivity.layer))),
  Layer.provide(databaseIdentitiesLive),
);
/** The Shell's issuer with the signing configuration it signs with: the runtime verifies with that configuration. */
type ShellGatewayIssuerLayer = Layer.Layer<
  GatewayIssuer | GatewayIssuerConfig,
  Layer.Error<typeof approvedGatewayIssuerLive>
>;

/** Production provider projection: encode only canonical principal fields, never operational correlation/trace.
 * The real issuer still strictly decodes, binds the admitted audience/revision, signs and registers every assertion.
 */
export const issueShellSearchProviderAssertion = Effect.fn('ShellSearch.issueProviderAssertion')(
  function* issueProviderAssertion({
    appId,
    compositionRevision,
    context,
  }: Parameters<ShellProviderAssertionIssuer['issueAssertion']>[0]) {
    const gatewayIssuer = yield* GatewayIssuer;
    const principal = yield* Schema.encodeEffect(TrustedPrincipalContextSchema)(context).pipe(
      Effect.mapError((cause) => new ShellProviderUnavailableError({ cause })),
    );
    return yield* gatewayIssuer.issue({ audience: appId, compositionRevision, principal }).pipe(
      Effect.map(({ token }) => `Bearer ${token}`),
      Effect.catchTag('GatewayIssuerError', () => Effect.fail(new ShellProviderUnavailableError())),
    );
  },
);

const defaultScopedModuleStateFactory: ShellScopedModuleStateFactory = (transaction) =>
  makeTenantModuleStateService({ executor: transaction });

export type ShellAuthenticationApiRuntimeArguments = readonly [
  authenticationLayer: ShellAuthenticationLayer,
  issuerLayer: ShellGatewayIssuerLayer,
  moduleStateLayer?: ShellModuleStateLayer | undefined,
  loadInstalledModuleCatalog?: Effect.Effect<ShellInstalledCatalog, InstalledModuleCatalogUnavailableError> | undefined,
  enableInstalledOutboxMatcher?: boolean | undefined,
  contextAccessLayer?: Layer.Layer<ContextAccess, Layer.Error<typeof defaultContextAccessLive>> | undefined,
  resourceGateways?: ShellResourceGateways | undefined,
  scopedModuleStateFactory?: ShellScopedModuleStateFactory | undefined,
  externalIdentityDeploymentLayer?: ExternalIdentityDeploymentLayer | undefined,
  /** The access gate this composition asks; a suite supplies a scripted one (never a production default). */
  accessDecisionLayer?: ShellAccessDecisionLayer | undefined,
  shellReadAuthority?: ActiveApplicationCompositionServiceContract | undefined,
  runtimeDatabase?: DatabaseConnectionPair | undefined,
];

export { ShellAuthenticationApiRuntimeConfiguration } from './shell-authentication-api-runtime-configuration.ts';

/** The runtime contract of the composed Shell API, named so declaration emit prints it instead of spelling it out. */
export type ShellAuthenticationApiRuntimeDefinition = EffectBffDefinition<typeof ShellAuthenticationApi> &
  EffectBffRuntime<typeof ShellAuthenticationApi>;

/** The database the live-change tail and the email operations open: the given one, else the environment's. */
const databaseConfigLiveOf = (runtimeDatabase: DatabaseConnectionPair | undefined) =>
  runtimeDatabase === undefined ? DatabaseConfigLive : Layer.succeed(DatabaseConfig, runtimeDatabase.runtime);

export const makeShellAuthenticationApiRuntime = (
  ...args: ShellAuthenticationApiRuntimeArguments
): ShellAuthenticationApiRuntimeDefinition => {
  const [
    authenticationLayer,
    issuerLayer,
    moduleStateLayer,
    loadInstalledModuleCatalog,
    enableInstalledOutboxMatcher = false,
    contextAccessLayer = defaultContextAccessLive,
    resourceGateways = unavailableResourceGateways,
    scopedModuleStateFactory = defaultScopedModuleStateFactory,
    externalIdentityDeploymentLayer = ExternalIdentityNotInstalledLive,
    accessDecisionLayer,
    shellReadAuthority,
    runtimeDatabase,
  ] = args;
  const runtimeCorePersistenceLive =
    runtimeDatabase === undefined
      ? corePersistenceLive
      : shellCorePersistenceLive.pipe(Layer.provide(Layer.succeed(DatabaseConfig, runtimeDatabase.runtime)));
  const runtimeDatabaseConfigLive = databaseConfigLiveOf(runtimeDatabase);
  const runtimeAuthConfigLive =
    runtimeDatabase === undefined
      ? AuthConfigLive
      : Layer.effect(
          AuthConfig,
          AuthConfig.pipe(
            Effect.map((configuration) => ({
              ...configuration,
              connectionString: runtimeDatabase.runtime.connectionString,
            })),
          ),
        ).pipe(Layer.provide(AuthConfigLive));
  const runtimeAuthPersistenceLive =
    runtimeDatabase === undefined
      ? authPersistenceLive
      : AuthPersistenceFromConfigLive.pipe(Layer.provide(runtimeAuthConfigLive));
  const runtimePrincipalResolverLive =
    runtimeDatabase === undefined
      ? principalResolverLive
      : PrincipalResolverLive({
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        }).pipe(Layer.provide(runtimeCorePersistenceLive));
  const runtimeLegalEntityContextLive =
    runtimeDatabase === undefined
      ? legalEntityContextLive
      : LegalEntityContextLive.pipe(Layer.provide(runtimeCorePersistenceLive));
  const runtimeApiKeyServiceLive =
    runtimeDatabase === undefined
      ? apiKeyServiceLive
      : ApiKeyServiceLive.pipe(Layer.provide(runtimeAuthPersistenceLive));
  // OAuth's stores open this runtime's databases like every other store here. One Layer build memoizes a layer by
  // reference, so a store over the environment's persistence would build the shared Auth and Core database layers on
  // the environment's database for the whole runtime, API key verification included.
  const runtimeOAuthGrantRegistryLive = OAuthGrantRegistryLive.pipe(Layer.provide(runtimeCorePersistenceLive));
  const runtimeOAuthStoresLive = Layer.mergeAll(
    runtimeOAuthGrantRegistryLive,
    OAuthCredentialsLive.pipe(Layer.provide(runtimeAuthPersistenceLive)),
    OAuthAuthenticationAuditLive.pipe(Layer.provide(runtimeCorePersistenceLive)),
    OAuthConnectionCompaniesLive.pipe(Layer.provide(runtimeCorePersistenceLive)),
    OAuthGrantOwnersLive.pipe(Layer.provide(runtimeOAuthGrantRegistryLive)),
  );
  const runtimeSupportRecoveryPrincipalLive =
    runtimeDatabase === undefined
      ? supportRecoveryPrincipalLive
      : SupportRecoveryPrincipalContextResolverLive({
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        }).pipe(Layer.provide(runtimeCorePersistenceLive));
  const selectedModuleStateLayer =
    moduleStateLayer ??
    (runtimeDatabase === undefined
      ? tenantModuleStateServiceLive
      : TenantModuleStateServiceLive.pipe(Layer.provide(runtimeCorePersistenceLive)));
  const accessEnforcementPortsForRuntimeLive =
    runtimeDatabase === undefined
      ? accessEnforcementPortsLive
      : AccessEnforcementPortsLive.pipe(
          Layer.provide(TenantIntentLoaderLive),
          Layer.provide(runtimeCorePersistenceLive),
          Layer.provide(ShellCryptoLive),
          Layer.provide(databaseIdentitiesLive),
        );
  const accessEnforcementLive = Layer.mergeAll(
    accessDecisionLayer ??
      (runtimeDatabase === undefined
        ? defaultAccessDecisionLive
        : AccessDecisionLive.pipe(Layer.provide(accessEnforcementPortsForRuntimeLive))),
    accessEnforcementPortsForRuntimeLive,
  );
  const actionAuthorityLayer = ActionAuthorityLive.pipe(
    Layer.provide(Layer.merge(activeApplicationCompositionLive, accessEnforcementLive)),
  );
  const subjectInspectionLayer = SubjectAccessInspectionLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        accessEnforcementLive,
        activeApplicationCompositionLive,
        SubjectInspectionIdentitySourceLive.pipe(
          Layer.provide(Layer.merge(runtimeCorePersistenceLive, databaseIdentitiesLive)),
        ),
      ),
    ),
  );
  const shellReadAuthorityLayer = shellReadAuthorityLayerFor(shellReadAuthority);
  const moduleCatalogLayer =
    loadInstalledModuleCatalog === undefined
      ? approvedModuleCatalogLive
      : Layer.succeed(ShellInstalledModuleCatalog, {
          load: loadInstalledModuleCatalog,
        });
  const moduleGatesLive = ModuleEntrypointGatewayLive.pipe(Layer.provideMerge(ModuleStateGateLive));
  const operationalScopeResolverLayer = OperationalScopeResolverLive.pipe(
    Layer.provide(
      Layer.mergeAll(runtimeCorePersistenceLive, databaseIdentitiesLive, contextAccessLayer, accessEnforcementLive),
    ),
  );
  const sharedOperationLayers = Layer.mergeAll(
    runtimeCorePersistenceLive,
    contextAccessLayer,
    moduleGatesLive.pipe(Layer.provide(selectedModuleStateLayer)),
    operationalScopeResolverLayer,
  );
  const moduleCredentialEnrolmentLayer = ModuleCredentialEnrolmentSourceLive.pipe(
    Layer.provide(Layer.mergeAll(runtimeCorePersistenceLive, runtimeAuthPersistenceLive)),
  );
  const sessionSubjectLayer = Layer.unwrap(SessionSubjectInstallation.pipe(Effect.map(({ layer }) => layer))).pipe(
    Layer.provide(
      Layer.mergeAll(
        externalIdentityDeploymentLayer,
        issuerLayer,
        moduleCatalogLayer,
        externalIdentityWorkloadAuthorizationLive.pipe(Layer.provide(moduleCredentialEnrolmentLayer)),
      ),
    ),
  );
  // The one read runtime: the canonical access gate's decisions join the read's own transaction, and the Shell's
  // database identity enrollment stays available to owner reads.
  const readRuntimeLayer = ReadRuntimeLive.pipe(
    Layer.provide(Layer.mergeAll(sharedOperationLayers, accessEnforcementLive, sessionSubjectLayer)),
    Layer.provide(databaseIdentitiesLive),
  );
  // Agent-platform proposal preparation runs through the same canonical gate as every other protected surface.
  const proposalPreparationLayer = AgentProposalCommandPreparationLive.pipe(
    // The lifecycle question of a withdrawal is prepared by the bound Action gate and re-checked in its transaction.
    Layer.provide(AgentLifecycleAuthorityLive),
    Layer.provide(
      Layer.mergeAll(
        runtimeCorePersistenceLive,
        databaseIdentitiesLive,
        activeApplicationCompositionLive,
        contextAccessLayer,
        accessEnforcementLive,
        actionAuthorityLayer,
      ),
    ),
  );
  const proposalAuthorizationPreflightLayer = AgentProposalCommandAuthorizationPreflightLive.pipe(
    Layer.provide(proposalPreparationLayer),
  );
  const proposalModuleReviewLayer = Layer.unwrap(
    Effect.gen(function* proposalModuleReviewServices() {
      const composition = yield* ActiveApplicationCompositionService;
      const issuer = yield* GatewayIssuer;
      return AgentProposalQueueModuleReviewLive((program, transport) =>
        program.pipe(
          Effect.provideService(ActiveApplicationCompositionService, composition),
          Effect.provideService(GatewayIssuer, issuer),
          Effect.provideService(AgentReadRequestIdentity, transport),
        ),
      );
    }),
  ).pipe(Layer.provide(Layer.merge(activeApplicationCompositionLive, issuerLayer)));
  const identityDeniedAuditLayer = IdentityAdministrationDeniedAuditLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        runtimeCorePersistenceLive,
        databaseIdentitiesLive,
        operationalScopeResolverLayer,
        contextAccessLayer,
        accessEnforcementLive,
      ),
    ),
  );
  const staffAccountProviderLayer = BetterAuthStaffRoleTemplateAccountProviderLive.pipe(
    Layer.provide(StaffAccountDirectoryLive.pipe(Layer.provide(runtimeAuthPersistenceLive))),
  );
  const installedModuleCatalogServiceLayer = InstalledModuleCatalogServiceLive.pipe(
    Layer.provide(activeApplicationCompositionLive),
  );
  const actionRuntimeLayer = makeActionRuntimeLive(ultramodernDeliveryUnit).pipe(
    Layer.provide(
      Layer.mergeAll(
        sharedOperationLayers,
        installedModuleCatalogServiceLayer,
        ActionRepositoryLive,
        ActionPermissionLive,
        proposalAuthorizationPreflightLayer,
        BetterAuthPersonInvitationIdentityProviderLive,
      ).pipe(Layer.provideMerge(Layer.merge(activeApplicationCompositionLive, accessEnforcementLive))),
    ),
    Layer.provide(databaseIdentitiesLive),
  );
  const identityLifecycleLayer = IdentityLifecycleLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        actionRuntimeLayer,
        runtimeApiKeyServiceLive,
        runtimePrincipalResolverLive,
        ManagedApiKeyTargetEligibilityLive.pipe(Layer.provide(runtimeCorePersistenceLive)),
      ),
    ),
  );
  // OntOS Search reads the tenant's staff corpus in-process over the Shell's Core pool; an owner-checked
  // unit's owner visibility function runs inside Core's page statement, so no owner is called.
  const ontosSearchFactoryLayer = OntosSearchFactoryLive.pipe(
    Layer.provide(OntosSearchCorpusLive),
    Layer.provide(Layer.mergeAll(runtimeCorePersistenceLive, databaseIdentitiesLive)),
  );
  const shellGovernedReadsLayer = Layer.unwrap(
    GatewayIssuer.pipe(
      Effect.map((gatewayIssuer) => {
        const providerAssertionIssuer: ShellProviderAssertionIssuer = {
          issueAssertion: (input) =>
            issueShellSearchProviderAssertion(input).pipe(Effect.provideService(GatewayIssuer, gatewayIssuer)),
        };
        const definitionsLayer = createShellGovernedReadDefinitionsLayer(
          resourceGateways,
          providerAssertionIssuer,
          scopedModuleStateFactory,
        );
        return Layer.unwrap(
          Effect.gen(function* makeShellHostedReadRuntime() {
            const registrations = yield* ShellGovernedReadDefinitions;
            const authority = yield* ActiveApplicationCompositionService;
            const capturedAuthority = narrowToCapturedRelease(authority);
            return createShellGovernedReadsLayer(registrations).pipe(
              Layer.provide(
                makeReadRuntimeLive(ultramodernDeliveryUnit, { shellSystemReads: registrations }).pipe(
                  Layer.provide(Layer.succeed(ActiveApplicationCompositionService, capturedAuthority)),
                ),
              ),
            );
          }),
        ).pipe(Layer.provide(definitionsLayer));
      }),
    ),
  ).pipe(
    Layer.provide(issuerLayer),
    Layer.provide(
      Layer.mergeAll(
        sharedOperationLayers,
        databaseIdentitiesLive,
        ShellPeopleSystemSearchLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              readRuntimeLayer,
              accessEnforcementLive,
              PeopleSearchReadLive.pipe(
                Layer.provide(
                  CoreSearchProjectionStoreLive.pipe(
                    Layer.provide(Layer.mergeAll(runtimeCorePersistenceLive, databaseIdentitiesLive)),
                  ),
                ),
              ),
            ),
          ),
        ),
        readRuntimeLayer,
        shellReadAuthorityLayer,
        selectedModuleStateLayer,
        moduleCatalogLayer,
        contextAccessLayer,
        accessEnforcementLive,
        ShellCompositionFactoryLive,
        ontosSearchFactoryLayer,
        ShellResourceServicesFactoryLive,
      ),
    ),
  );
  const supportImpersonationServiceLive = SupportImpersonationServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        authenticationLayer,
        runtimeAuthPersistenceLive,
        actionRuntimeLayer,
        contextAccessLayer,
        runtimePrincipalResolverLive,
        runtimeSupportRecoveryPrincipalLive,
      ),
    ),
  );
  const outboxMatcherLayer = enableInstalledOutboxMatcher
    ? InstalledOutboxMatcherLive.pipe(
        Layer.provide(
          OutboxRuntimeLive.pipe(Layer.provide(OutboxRepositoryLive), Layer.provide(runtimeCorePersistenceLive)),
        ),
      )
    : Layer.empty;
  // These factories are installed with request services, but reach the database only after the email route has
  // authorized its work. Each operation owns a fresh scope; on the Node host it borrows the shared runtime pool.
  const emailDatabaseLive = EmailRequestDatabaseLive.pipe(
    Layer.provide(Layer.mergeAll(runtimeDatabaseConfigLive, Reactivity.layer)),
  );
  const emailDeliveryRequestsLive = Layer.succeed(EmailDeliveryRequests, {
    dispatch: Effect.scoped(
      Effect.gen(function* dispatchRequestEmailBatch() {
        const database = yield* Layer.build(emailDatabaseLive);
        return yield* dispatchEmailBatch.pipe(Effect.provideContext(database));
      }),
    ),
    list: (query: EmailDeliveryQuery) =>
      Effect.scoped(
        Effect.gen(function* listEmailDeliveries() {
          const database = yield* Layer.build(emailDatabaseLive);
          return yield* listDeliveries(query).pipe(Effect.provideContext(database));
        }),
      ).pipe(Effect.withSpan('Shell.emailDeliveries')),
  });
  const accessAdminStoresLive = Layer.mergeAll(
    AccessChangesStoreLive,
    AccessMembershipStoreLive,
    AccessPeopleDirectoryLive,
    AccessPeopleStoreLive,
    AccessTeamStoreLive,
    AccessWriteJournalStoreLive,
    TenantIntentLoaderLive,
  ).pipe(Layer.provide(Layer.mergeAll(runtimeCorePersistenceLive, databaseIdentitiesLive)));
  const accessAdminCompilerLive = Layer.effect(
    AccessProjectionCompiler,
    Effect.gen(function* accessAdminCompilerLayer() {
      const configuration = yield* loadSpiceDbConfig().pipe(Effect.orDie);
      const transport = yield* Effect.acquireRelease(
        Effect.sync(() => makeAccessProjectionTransport(configuration)),
        (opened) => Effect.sync(() => opened.close()),
      );
      return makeAccessProjectionCompiler(transport);
    }),
  );
  const accessAdminProjectionWriterLive = AccessProjectionWriterLive.pipe(
    Layer.provide(Layer.mergeAll(accessAdminStoresLive, accessAdminCompilerLive, ShellCryptoLive)),
  );
  const accessAdminCommandsLive = AccessChangesCommandsLive.pipe(
    Layer.provide(Layer.mergeAll(accessAdminStoresLive, accessAdminProjectionWriterLive)),
  );
  const accessAdminPeopleCommandsLive = AccessPeopleCommandsLive.pipe(
    Layer.provide(Layer.mergeAll(accessAdminStoresLive, accessAdminProjectionWriterLive)),
  );
  const approvalOwnerIdentityLive = Layer.effect(
    ApprovalOwnerIdentity,
    Effect.gen(function* approvalOwnerIdentityLayer() {
      const authentication = yield* AuthenticationService;
      const gate = yield* AccessDecisionGate;
      const legalEntityContext = yield* LegalEntityContext;
      return {
        resolve: Effect.fn('ShellApi.approvalOwnerIdentity')(function* resolveApprovalOwnerIdentity(
          headers: Headers,
          admitted: OperationalScope,
          legalEntityId?: string,
        ) {
          const session = yield* Effect.gen(function* resolveOriginalApprovalSession() {
            return legalEntityId === undefined
              ? yield* authentication.resolveTenantContext(headers)
              : yield* authentication.resolveShellContext(headers);
          }).pipe(
            Effect.provideService(AccessDecisionGate, gate),
            Effect.provideService(LegalEntityContext, legalEntityContext),
            Effect.mapError((error) =>
              Match.value(error).pipe(
                Match.tag('InvalidCredentialsError', 'OntosIdentityForbiddenError', approvalOwnerRefused),
                Match.tag('AuthenticationUnavailableError', 'AuthenticationInternalError', approvalOwnerUnavailable),
                Match.exhaustive,
              ),
            ),
          );
          const responseRequest = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
          if (Option.isSome(responseRequest)) {
            yield* forwardSetCookieHeaders(session.setCookieHeaders).pipe(
              Effect.provideService(HttpServerRequest.HttpServerRequest, responseRequest.value),
            );
          }
          if (session.state !== 'authenticated') {
            return yield* Effect.fail(approvalOwnerRefused());
          }
          return yield* requireApprovalOwnerIdentity(admitted, session.principal, legalEntityId).pipe(
            Effect.mapError(approvalOwnerRefused),
          );
        }),
      };
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(authenticationLayer, accessEnforcementLive, contextAccessLayer, runtimeLegalEntityContextLive),
    ),
  );
  const approvalOwnerTransportLive = ApprovalOwnerTransportLive.pipe(
    Layer.provide(
      Layer.mergeAll(approvalOwnerIdentityLive, issuerLayer, moduleCatalogLayer, ApprovalOwnerModuleTransportLive),
    ),
  );
  // The inbox keeps tenant-scoped storage and rejection/withdrawal services. Approval crosses the
  // published owner HTTP boundary; only that owner holds the original Action and governing Read.
  const accessAdminApprovalsLive = AccessApprovalsLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        accessApprovalActionsLayer([]),
        approvalOwnerTransportLive,
        AccessApprovalsInboxLive.pipe(
          Layer.provide(ApprovalStoreLive),
          Layer.provide(FrozenCommandsLive),
          Layer.provide(
            Layer.mergeAll(accessAdminStoresLive, runtimeCorePersistenceLive, databaseIdentitiesLive, ShellCryptoLive),
          ),
        ),
        accessAdminCommandsLive,
        accessAdminStoresLive,
      ),
    ),
  );
  const accessAdminRequestSessionLive = accessAdminSessionLive.pipe(
    Layer.provide(Layer.mergeAll(authenticationLayer, operationalScopeResolverLayer, accessEnforcementLive)),
  );
  const accessAdminClockLive = Layer.effect(
    AccessAdminClock,
    Clock.Clock.pipe(
      Effect.map((clock) => ({
        now: clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.toDateUtc(DateTime.makeUnsafe(millis)))),
      })),
    ),
  );
  const accessAdminBffsLive = Layer.mergeAll(
    AccessAdminRolesBffLive,
    AccessApprovalsBffLive,
    // Novinky decisions are proven by the real-gate suite; the people and team writes are not.
    AccessChangesBffLive.pipe(Layer.provide(AccessChangesWritesProvenLive)),
    AccessExplainBffWithMembershipsLive,
    AccessPagesBffLive,
    AccessPeopleBffLive,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        accessAdminStoresLive,
        accessAdminProjectionWriterLive,
        accessAdminCommandsLive,
        accessAdminPeopleCommandsLive,
        accessAdminApprovalsLive,
        AccessChangesWritesProvenLive,
        AccessPeopleWritesProvenLive,
        accessAdminRequestSessionLive,
        accessAdminClockLive,
        accessEnforcementLive,
      ),
    ),
  );
  const accessAdminHandlersLive = Layer.mergeAll(
    accessAdminRolesGroupLive,
    accessAdminPeopleGroupLive,
    accessAdminChangesGroupLive,
    accessAdminApprovalsGroupLive,
    accessAdminExplainGroupLive,
    accessAdminNavigationGroupLive,
  );
  const delegationLedgerLayer = GatewayDelegationExchangeLedgerLive.pipe(Layer.provide(runtimeAuthPersistenceLive));
  const originatorEvidenceLayer = GatewayOriginatorEvidenceLive.pipe(
    Layer.provide(Layer.mergeAll(runtimeCorePersistenceLive, runtimeAuthPersistenceLive)),
  );
  const nativeGatewayEvidenceLayer = GatewayNativeEvidenceLive.pipe(Layer.provide(runtimeCorePersistenceLive));
  const agentConnectionStoreLive = AgentConnectionStoreLive.pipe(
    Layer.provide(Layer.mergeAll(runtimeCorePersistenceLive, databaseIdentitiesLive)),
  );
  const platformWorkloadKeyAdmissionLayer = PlatformWorkloadKeyAdmissionLive.pipe(
    Layer.provide(Layer.mergeAll(runtimeCorePersistenceLive, runtimeAuthPersistenceLive, moduleCatalogLayer)),
  );
  // Use the shared, already-built AuthDatabase and tenant module state without exposing the hosted route's
  // redemption service or gates to other routes. The hosted read keeps its selected composition authority.
  const documentDownloadHandlersLive = coreMediaDocumentDownloadHandlersLive;
  const moduleIngestHandlersLive = coreMediaModuleIngestHandlersLive;
  // The Core operations this host serves to modules: the object store, the verifier of the Shell-audience assertion,
  // its single-use redemption in the Shell's own private store, and the approved release it is checked against.
  const coreHostedOperationsHandlersLive = coreHostedOperationsGroupLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        coreMediaObjectStorageLive,
        GatewayPrincipalVerifierLive,
        ShellGatewayAssertionRedemptionLive,
        shellReadAuthorityLayer,
        moduleCatalogLayer,
        moduleGatesLive,
      ),
    ),
  );
  /** The client's own binding, read from Registry as that client through the Registry release relay. */
  const storefrontClientRegistryBindingLive = Layer.effect(
    StorefrontClientRegistryBinding,
    Effect.gen(function* configureRegistryBinding() {
      const context = yield* Effect.context<PrincipalResolver | ShellInstalledModuleCatalog | GatewayIssuer>();
      return { read: (identity) => readRegistryBinding(identity).pipe(Effect.provide(context)) };
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        runtimePrincipalResolverLive,
        moduleCatalogLayer,
        issuerLayer,
        storefrontRegistryReleaseFetchLive.pipe(Layer.provide(shellReadAuthorityLayer)),
      ),
    ),
  );
  const storefrontClientAdmissionLive = StorefrontClientAdmissionLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        runtimeCorePersistenceLive,
        runtimeAuthPersistenceLive,
        runtimePrincipalResolverLive,
        runtimeLegalEntityContextLive,
        selectedModuleStateLayer,
        moduleCatalogLayer,
        storefrontClientRegistryBindingLive,
      ),
    ),
  );
  const handlerDependenciesLive = Layer.mergeAll(
    storefrontClientAdmissionLive,
    StorefrontClientTokenThrottleLive,
    agentConnectionStoreLive,
    platformWorkloadKeyAdmissionLayer,
    emailDeliveryRequestsLive,
    authenticationIsolateLive,
    BetterAuthPersonInvitationIdentityProviderLive,
    runtimeOAuthStoresLive,
    proposalPreparationLayer,
    proposalModuleReviewLayer,
    identityDeniedAuditLayer,
    staffAccountProviderLayer,
    runtimeCorePersistenceLive,
    operationalScopeResolverLayer,
    delegationLedgerLayer,
    originatorEvidenceLayer,
    nativeGatewayEvidenceLayer,
    Layer.succeed(GatewayNativeRoutePolicy, symmyNativeRoutePolicy),
    moduleCredentialEnrolmentLayer,
    // Verifies the Shell's own assertions with the signing configuration of the issuer this runtime was given.
    GatewayDelegationVerificationLive.pipe(Layer.provide(issuerLayer)),
    authenticationLayer,
    runtimeAuthPersistenceLive,
    actionRuntimeLayer,
    runtimeApiKeyServiceLive,
    identityLifecycleLayer,
    // `core.identity.change-system-workload-enrollment` checks the module's published system workloads.
    installedModuleCatalogServiceLayer,
    supportImpersonationServiceLive,
    runtimePrincipalResolverLive,
    runtimeLegalEntityContextLive,
    accessAdminBffsLive,
    accessAdminProjectionWriterLive,
    // The Agents page offers the tenant's v2 roles from the People page's own source.
    accessAdminPeopleCommandsLive,
    issuerLayer,
    selectedModuleStateLayer,
    moduleCatalogLayer,
    contextAccessLayer,
    actionAuthorityLayer,
    subjectInspectionLayer,
    shellGovernedReadsLayer,
    readRuntimeLayer,
    runtimeObservabilityLive,
    externalIdentityWorkloadAuthorizationLive.pipe(Layer.provide(moduleCredentialEnrolmentLayer)),
    externalIdentityDeploymentLayer,
    OAuthFlowLive.pipe(Layer.provide(runtimeAuthPersistenceLive)),
  ).pipe(Layer.provideMerge(Layer.mergeAll(ShellCryptoLive, accessEnforcementLive, activeApplicationCompositionLive)));
  // Built once with the API: the handlers and the Shell-owned transport routes build in one Layer and share these
  // memoized service instances. A service that cannot be built is logged, and the runtime dies with it.
  // The installed Outbox matcher (or no layer) is built from the same handler dependencies.
  // The live-changes route resolves each connection's scope with the handlers' own session and composition services.
  const liveScopeResolverLive = Layer.effect(
    LiveScopeResolver,
    Effect.map(
      Effect.context<
        Exclude<
          Effect.Services<ReturnType<typeof resolveLiveChangeScopeOrProblem>>,
          HttpServerRequest.HttpServerRequest
        >
      >(),
      (services) => ({
        resolve: (request: HttpServerRequest.HttpServerRequest) =>
          resolveLiveChangeScopeOrProblem({ headers: request.headers }).pipe(
            Effect.mapError(liveScopeFailure),
            Effect.flatMap(liveScopeOrRefusal),
            Effect.provideContext(services),
          ),
      }),
    ),
  );
  const liveChangesLive = Layer.mergeAll(
    liveScopeResolverLive,
    LiveChangeHubLive.pipe(Layer.provide(LiveChangeTailLive), Layer.provide(runtimeDatabaseConfigLive)),
  );
  const apiServicesLive = Layer.mergeAll(outboxMatcherLayer, liveChangesLive).pipe(
    Layer.provideMerge(handlerDependenciesLive),
    Layer.provideMerge(activeApplicationCompositionLive),
    Layer.provideMerge(compositionSourceLive),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(databaseIdentitiesLive),
    Layer.tapCause(logRequestServicesFailure),
    Layer.orDie,
  );

  // Shell-owned routes outside the HTTP API resolve their request services from the same memoized instances as the
  // handlers: the middleware captures them once when the API builds and provides them to each request.
  const shellTransportServicesLive = HttpRouter.middleware<{ provides: Layer.Success<typeof apiServicesLive> }>()(
    Effect.map(
      Effect.context<Layer.Success<typeof apiServicesLive>>(),
      (services) =>
        (
          route: Effect.Effect<
            HttpServerResponse.HttpServerResponse,
            Types.unhandled,
            Layer.Success<typeof apiServicesLive>
          >,
        ) =>
          Effect.provideContext(route, services),
    ),
  ).layer;
  // The MCP endpoint runs tools as the connection's principal, with the agent platform's services.
  const mcpEndpointRoutesLive = McpEndpointTransportLive.pipe(
    Layer.provide(mcpRequestIdentityMiddleware.layer),
    Layer.provide(shellTransportServicesLive),
  );
  // The governed handler Layer provides the route middleware as an immutable Layer value, not a constructor call.
  // NoServerTimingLive is global too: no response leaves the Shell with `server-timing`, whichever route or
  // in-process Action added it.
  const shellSearchNoStoreLayer = makeShellSearchNoStoreLayer();
  const symmyIngressLive = Layer.effect(
    SymmyIngress,
    Effect.gen(function* configureSymmyIngress() {
      const context =
        yield* Effect.context<
          Exclude<Effect.Services<ReturnType<typeof admitSymmyIngress>>, HttpServerRequest.HttpServerRequest>
        >();
      return {
        admit: (rawKey, request, route) => admitSymmyIngress(rawKey, request, route).pipe(Effect.provide(context)),
        dispatch: yield* SymmyGovernedDispatch,
      };
    }),
  ).pipe(
    Layer.provide(SymmyGovernedDispatchLive),
    Layer.provide(symmyOwnerReleaseFetchLive.pipe(Layer.provide(shellReadAuthorityLayer))),
  );
  const paymentGatewayRelayLive = Layer.effect(
    PaymentGatewayRelay,
    Effect.gen(function* configurePaymentGatewayRelay() {
      const context =
        yield* Effect.context<
          Exclude<Effect.Services<ReturnType<typeof authorizePaymentRoute>>, HttpServerRequest.HttpServerRequest>
        >();
      return {
        authorize: (input) =>
          HttpServerRequest.HttpServerRequest.pipe(
            Effect.flatMap((request) => authorizePaymentRoute(input, request)),
            Effect.provide(context),
          ),
      };
    }),
  ).pipe(Layer.provide(paymentOwnerReleaseFetchLive.pipe(Layer.provide(shellReadAuthorityLayer))));
  const paymentGatewayBoundariesLive = Layer.mergeAll(
    PaymentNotificationBoundaryLive,
    PaymentReconciliationBoundaryLive,
  );
  const paymentGatewayHandlersLive = Layer.mergeAll(PaymentNotificationHandlersLive, PaymentReconciliationHandlersLive);
  // The Core Read, Action and byte upload routes read their API-key callers' module bindings from this source.
  const coreOperationHandlersLive = Layer.mergeAll(
    // @ontos-codesmith-core-read-server-layers:start

    // @ontos-core-read legal-entity-detail
    coreReadLegalEntityDetailGroupLive,

    // @ontos-core-read asset-metadata
    coreReadAssetMetadataHeldGroupLive,

    // @ontos-core-read tenant-theme
    coreReadTenantThemeGroupLive,
    // @ontos-codesmith-core-read-server-layers:end

    // @ontos-codesmith-core-action-server-layers:start

    // @ontos-core-action rename-display-filename
    coreActionRenameDisplayFilenameHeldGroupLive,

    // @ontos-core-action confirm-asset
    coreActionConfirmAssetHandlersLive,

    // @ontos-core-action upload-asset
    coreActionUploadAssetHandlersLive,

    // @ontos-core-action save-tenant-theme
    coreActionSaveTenantThemeGroupLive,

    // @ontos-core-action attach-tenant-theme
    coreActionAttachTenantThemeGroupLive,

    // @ontos-core-action change-document-link
    coreActionChangeDocumentLinkHeldGroupLive,

    // @ontos-core-action grant-public-use
    coreActionGrantPublicUseGroupLive,

    // @ontos-core-action revoke-public-use
    coreActionRevokePublicUseGroupLive,
    // @ontos-codesmith-core-action-server-layers:end
    coreMediaUploadHandlersLive,
  );
  const apiHandlersLive = Layer.mergeAll(
    ShellEmailReceiptHandlersLive,
    authenticationGroupLive,
    identityGroupLive,
    tenantGroupLive,
    legalEntityGroupLive,
    compositionGroupLive,
    documentContextGroupLive,
    resourcesGroupLive,
    gatewayContextGroupLive.pipe(
      Layer.provide(symmyOwnerReleaseFetchLive.pipe(Layer.provide(shellReadAuthorityLayer))),
    ),
    apiKeyGatewayReadGroupLive,
    documentGatewayGroupLive,
    oauthConnectGroupLive,
    storefrontClientTokenHandlersLive,
    coreOperationHandlersLive,
    coreMediaDownloadHandlersLive,
    documentDownloadHandlersLive,
    moduleIngestHandlersLive,
    coreMediaDisposalHandlersLive,
    publicMediaHandlersLive,
    coreHostedOperationsHandlersLive,
    externalIdentityGroupLive,
    accessAdminHandlersLive,
    oauthConnectionsAdminGroupLive,
    peopleAdministrationGroupLive,
    agentPlatformGroupLive,
    SymmyIngressHandlersLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          SymmyIngressAuthenticationLive,
          SymmyIngressSchemaErrorLive,
          SymmyIngressDefectLive,
          symmyOwnerReleaseFetchLive.pipe(Layer.provide(shellReadAuthorityLayer)),
        ),
      ),
      Layer.provide(symmyIngressLive),
    ),
    paymentGatewayHandlersLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          paymentGatewayRelayLive,
          paymentGatewayBoundariesLive.pipe(Layer.provide(PaymentGatewayDefectSeamLive)),
          paymentOwnerReleaseFetchLive.pipe(Layer.provide(shellReadAuthorityLayer)),
        ),
      ),
    ),
  ).pipe(
    // The Symmy copy follows owner commits in the server scope, using the same LiveChangeHub as the Shell routes.
    Layer.provide(SymmyMerchandiseCopyLive),
    Layer.provide(apiServicesLive),
    Layer.provide(shellSearchNoStoreLayer),
    Layer.provide(NoServerTimingLive),
  );

  return assembleEffectBffRuntime({
    api: ShellAuthenticationApi,
    handlers: apiHandlersLive,
    transport: Layer.mergeAll(
      ShellTransportLive,
      LiveChangesRouteLive,
      SymmyIngressTransportLive.pipe(Layer.provide(SymmyHostMountLive)),
      PaymentGatewayRelayTransportLive.pipe(Layer.provide(PaymentGatewayHostMountLive)),
    ).pipe(
      // Building the MCP endpoint's route Layer registers it beside the other Shell routes.
      Layer.provide(mcpEndpointRoutesLive),
      // The Symmy documentation routes are registered the same way, beside the Symmy mount's own routes.
      Layer.provide(SymmyDocsLive),
      Layer.provide(shellTransportServicesLive),
      Layer.provide(apiServicesLive),
    ),
  });
};

export class ShellAuthenticationApiRuntime extends Context.Service<
  ShellAuthenticationApiRuntime,
  ShellAuthenticationApiRuntimeDefinition
>()('@app/shell-super-app/api/ShellAuthenticationApiRuntime') {}

export const ShellAuthenticationApiRuntimeLive = Layer.effect(
  ShellAuthenticationApiRuntime,
  ShellAuthenticationApiRuntimeConfiguration.pipe(
    Effect.map(
      ([
        authenticationLayer,
        issuerLayer,
        moduleStateLayer,
        loadInstalledModuleCatalog,
        enableInstalledOutboxMatcher,
        contextAccessLayer = defaultContextAccessLive,
        resourceGateways,
        scopedModuleStateFactory,
        externalIdentityDeploymentLayer = ExternalIdentityNotInstalledLive,
        accessDecisionLayer,
        shellReadAuthority,
        runtimeDatabase,
      ]) =>
        makeShellAuthenticationApiRuntime(
          authenticationLayer,
          issuerLayer,
          moduleStateLayer,
          loadInstalledModuleCatalog,
          enableInstalledOutboxMatcher,
          contextAccessLayer,
          resourceGateways,
          scopedModuleStateFactory,
          externalIdentityDeploymentLayer,
          accessDecisionLayer,
          shellReadAuthority,
          runtimeDatabase,
        ),
    ),
  ),
);

/**
 * The production Shell runtime arguments without the access gate. The default export appends the
 * live gate; a test bundle that must not reach a real engine appends its own scripted gate instead
 * (CUTOVER-PLAN §3.1 step 8).
 */
export const shellProductionRuntimeArguments = Object.freeze([
  authenticationServiceLive,
  approvedGatewayIssuerLive,
  tenantModuleStateServiceLive,
  undefined,
  true,
  ExternalIdentityProviderContextAccessLive.pipe(Layer.provide(approvedModuleCatalogLive)),
  // Search and record views reach each owner's approved release; owner timelines are not served yet.
  {
    resource: { detail: ownerRecordGateway.detail, timeline: unavailableResourceGateways.resource.timeline },
    search: moduleSearchProviderGateway,
  },
  defaultScopedModuleStateFactory,
  ExternalIdentityProviderDeploymentLive.pipe(Layer.provide(approvedModuleCatalogLive)),
] as const satisfies ShellAuthenticationApiRuntimeArguments);

const apiRuntime: ShellAuthenticationApiRuntimeDefinition = makeShellAuthenticationApiRuntime(
  ...shellProductionRuntimeArguments,
);

export default apiRuntime;

// The Cloudflare entry calls these optional BFF hooks before its normal prefix dispatch.

const rootRouteHandler = Ref.makeUnsafe<Option.Option<ReturnType<typeof apiRuntime.createHandler>>>(Option.none());

/**
 * Node: the root `/mcp` and `/.well-known/oauth-protected-resource[/mcp]` middleware serves the canonical BFF route
 * in-process (the request path is already rewritten to the BFF route without its prefix).
 */
export const handleRootRoute = Effect.fn('Shell.handleRootRoute')(
  function* serveRootRoute(request: Request) {
    const resolved = yield* Ref.modify(rootRouteHandler, (handler) => {
      const instance = Option.getOrElse(handler, () => apiRuntime.createHandler());
      return [instance, Option.some(instance)] as const;
    });
    // The BFF owns the request scope; the Node edge forwards cancellation and never retries a request.
    return yield* Effect.promise((signal): PromiseLike<Response> =>
      resolved.handler(new Request(request, { signal: AbortSignal.any([request.signal, signal]) })),
    );
  },
  Effect.timeout('30 seconds'),
  runEffectRequest,
);

/** The Node root aliases use the same scoped Better Auth service as the canonical BFF route. */
export const handleOAuthMetadata = Effect.fn('Shell.handleOAuthMetadata')(function* serveOAuthMetadata(
  request: Request,
) {
  return yield* Effect.scoped(
    Effect.gen(function* forwardOAuthMetadata() {
      const services = yield* Layer.build(authenticationServiceLive);
      const service = Context.get(services, AuthenticationService);
      return yield* service.oauth === undefined
        ? Effect.succeed(oauthNotFoundResponse())
        : forwardOAuthRequest(service.oauth)(request);
    }),
  );
}, runEffectRequest);
