export { withPostgresSessionAdvisoryLock } from './db/session-advisory-lock.ts';
export { readScopedCurrentActionInvocation } from './actions/current-invocation.ts';
export type { ScopedCurrentActionInvocationFact } from './actions/current-invocation.ts';
export {
  ACTION_PROVISIONING_INTENTS,
  ActionExecutionAuthorizationSchema,
  ActionProvisioningIntentSchema,
  AuthenticatedPrincipalAuthorizationSchema,
  CapabilityIssuanceAuthorizationSchema,
  ContextPermissionAuthorizationSchema,
  EntrypointAuthorizationSchema,
  IntentionalPublicAuthorizationSchema,
  OwnerLocalBackgroundAuthorizationSchema,
  decodeEntrypointAuthorization,
} from './authorization/entrypoint-classification.ts';
export {
  ACCESS_FIELD_GROUP_KINDS,
  ACCESS_KINDS,
  ACCESS_MODES,
  ACCESS_PLACEMENT_LEVELS,
  ACCESS_RISKS,
  ACCESS_SELECTORS,
  AGENT_POLICIES,
  AccessActorSchema,
  AccessDeclarationSchema,
  AccessFieldGroupSchema,
  AccessKeySchema,
  AccessWorkloadSchema,
  DANGEROUS_ACCESS_VERBS,
  SENSITIVE_FIELD_CLASSES,
  TERMINAL_ACCESS_VERBS,
  accessActorEntrypointIssue,
  accessCarrierIssue,
  accessFieldGroupEntrypointIssue,
  accessWorkloadEntrypointIssue,
  collectAccessCatalog,
  decodeAccessActor,
  decodeAccessDeclaration,
  decodeAccessDeclarationOrThrow,
  decodeAccessFieldGroups,
  decodeAccessWorkload,
  declaredAccessCarrier,
  declaredAccessDeclaration,
  deriveAgentPolicy,
  deriveCarrierAgentPolicy,
  hasDangerousAccessVerb,
  isProtectedAccessEntrypoint,
  missingAccessCarrierIssue,
} from './authorization/access-declaration.ts';
export type {
  AccessActor,
  AccessActorInput,
  AccessCarrierInput,
  AccessCatalog,
  AccessCatalogDescriptor,
  AccessCatalogEntry,
  AccessCatalogEntryDeclaration,
  AccessCatalogFinding,
  AccessCatalogModule,
  AccessDeclaration,
  AccessDeclarationInput,
  AccessDeclarationOwner,
  AccessFieldGroup,
  AccessFieldGroupCarrier,
  AccessFieldGroupInput,
  AccessKey,
  AccessWorkload,
  AccessWorkloadInput,
  AgentPolicy,
  DeclaredAccessCarrier,
} from './authorization/access-declaration.ts';
export { AccessEnforcementPortsLive, bindAccessGate, bindLiveAccessGate } from './operations/access-gate.ts';
export type { AccessEnforcementPorts, BoundAccessGate } from './operations/access-gate.ts';
export { ProtectedAuthorizationSchema } from './authorization/entrypoint-classification.ts';
export type {
  CapabilityIssuanceAuthorization,
  ContextPermissionAuthorization,
  OwnerLocalBackgroundAuthorization,
  ProtectedAuthorization,
} from './authorization/entrypoint-classification.ts';
export { AccessKeySyntaxSchema } from './authorization/access-declaration.ts';
export type { AccessAmount, AccessTarget } from './authorization/access-declaration.ts';
export type { EntrypointAuthorizationForRole } from './modules/module-entrypoint.ts';
export {
  getActionAccessAmountResolver,
  getActionAccessTargetResolver,
  getActionOwnerFactsResolver,
  getActionReducesAuthorityResolver,
} from './actions/definition.ts';
export type {
  ActionAccessAmountResolver,
  ActionAccessTargetResolver,
  ActionOwnerFactsResolver,
  ActionReducesAuthorityResolver,
} from './actions/definition.ts';
export { getReadAccessTargetResolver, getReadOwnerFactsResolver } from './reads/definition.ts';
export type { ReadAccessOwnerFactsResolver, ReadAccessTargetResolver } from './reads/definition.ts';
export { defineRouteMeta, RouteMetaSchema, routeMetaIssue } from './modules/route-meta.ts';
export type { RouteMeta, RouteMetaInput } from './modules/route-meta.ts';
export {
  AUTHORIZATION_WOULD_DENY_SCHEMA_VERSION,
  decideAuthorizationRollout,
} from './authorization/rollout-decision.ts';
export type {
  AuthorizationDenialReason,
  AuthorizationRolloutDecisionInput,
  AuthorizationRolloutDecisionOptions,
  AuthorizationRolloutMode,
  AuthorizationRolloutRuntimeContract,
  AuthorizationWouldDenyEvent,
} from './authorization/rollout-decision.ts';
export {
  GatewayAssertionRedemptionService,
  GatewayAssertionRedemptionUnavailableError,
  GatewayAssertionReplayError,
  gatewayAssertionUsableNow,
} from './auth/gateway-assertion-redemption.ts';
export { startGatewayAssertionRedemptionCleanup } from './auth/gateway-assertion-redemption-cleanup.ts';
export type {
  GatewayAssertionRedemption,
  GatewayAssertionRedemptionError,
  GatewayAssertionRedemptionInput,
} from './auth/gateway-assertion-redemption.ts';
export type {
  ActionExecutionAuthorization,
  ActionProvisioningIntent,
  EntrypointAuthorization,
} from './authorization/entrypoint-classification.ts';
export {
  PrincipalBindingAmbiguousError,
  PrincipalBindingInactiveError,
  PrincipalBindingMissingError,
  PrincipalInactiveError,
  PrincipalResolverUnavailableError,
  TenantInactiveError,
} from './auth/principal-resolver-errors.ts';
export type { PrincipalResolutionError } from './auth/principal-resolver-errors.ts';
export {
  PrincipalResolver,
  PrincipalResolverLive,
  ProviderSubjectSchema,
  classifyApiKeyPrincipal,
  classifyAvailableTenants,
  classifyDefaultPrincipal,
  classifySelectedPrincipal,
  makePrincipalResolver,
} from './auth/principal-resolver.ts';
export type {
  ApiKeyBindingAdministration,
  AvailableTenant,
  PrincipalResolutionRecord,
  PrincipalResolverConfiguration,
  PrincipalResolverService,
  ProviderSubject,
  ResolvedPrincipalIdentity,
  ServicePrincipalApiKey,
} from './auth/principal-resolver.ts';
export {
  SystemPrincipalContextDeniedError,
  SystemPrincipalContextInvalidError,
  SystemPrincipalContextResolver,
  SystemPrincipalContextResolverLive,
  SystemPrincipalContextUnavailableError,
  makeSystemPrincipalContextResolver,
  registeredAdmissionAuthContextRef,
} from './auth/system-principal-context.ts';
export { registerSystemWorkload } from './auth/system-workload-registration.ts';
export type { SystemWorkloadRegistration } from './auth/system-workload-registration.ts';
export {
  SupportRecoveryPrincipalContextDeniedError,
  SupportRecoveryPrincipalContextResolver,
  SupportRecoveryPrincipalContextResolverLive,
  SupportRecoveryPrincipalContextUnavailableError,
  makeSupportRecoveryPrincipalContextResolver,
} from './auth/support-recovery-principal-context.ts';
export type {
  SupportRecoveryPrincipalContextError,
  SupportRecoveryPrincipalContextResolverConfiguration,
  SupportRecoveryPrincipalContextResolverService,
} from './auth/support-recovery-principal-context.ts';
export type { SystemPrincipalContextError } from './auth/system-principal-context.ts';
export {
  IdentityLifecycleConflictError,
  IdentityPersistenceUnavailableError,
  IdentityTargetInvalidError,
  PrincipalManagementErrorSchema,
} from './auth/principal-management-errors.ts';
export type { PrincipalManagementError } from './auth/principal-management-errors.ts';
export {
  companyManagedPrincipalsRead,
  managedPrincipalsRead,
  selfApiKeyBindingsRead,
} from './auth/principal-administration-reads.ts';
export {
  PeopleDirectoryInputSchema,
  PeopleDirectoryResultSchema,
  peopleDirectoryRead,
} from './auth/people-directory-read.ts';
export { acceptPersonInvitationFromTransaction } from './auth/person-invitation-acceptance.ts';
export { PersonInvitationIdentityProvider } from './auth/person-invitation-identity-provider.ts';
export type {
  PersonInvitationIdentityInput,
  PersonInvitationIdentityWriter,
} from './auth/person-invitation-identity-provider.ts';
export { InvitePersonPayloadSchema, InvitePersonResultSchema } from './auth/person-invitation.ts';
export type { InvitePersonPayload, InvitePersonResult } from './auth/person-invitation.ts';
export { invitePersonAction } from './modules/actions/invite-person.action.ts';
export { identityAdministrationAuditRead } from './auth/identity-administration-audit-read.ts';
export { IdentityAdministrationAuditResultSchema } from './auth/identity-administration-audit-contract.ts';
export {
  IdentityAdministrationDeniedAudit,
  IdentityAdministrationDeniedAuditLive,
} from './auth/identity-administration-audit-denied.ts';
export {
  StaffRoleTemplateAccountProvider,
  StaffRoleTemplateEmailsSchema,
  StaffRoleTemplateAccountsSchema,
} from './auth/staff-role-template-account-provider.ts';
export { staffRoleTemplateBindingsRead } from './auth/staff-role-template-bindings-read.ts';
export { mutateAgentProposalsAction } from './modules/actions/mutate-agent-proposals.action.ts';
export {
  AgentProposalCommandPayloadSchema,
  AgentProposalCommandResultSchema,
} from './auth/agent-proposal-command-contract.ts';
export type {
  AgentProposalCommandPayload,
  AgentProposalCommandResult,
} from './auth/agent-proposal-command-contract.ts';
export { AgentProposalCommandError } from './auth/agent-proposal-command-error.ts';
export { AgentLifecycleAuthority, AgentLifecycleAuthorityLive } from './auth/agent-lifecycle-authority.ts';
export type { AgentLifecycleAuthorityService } from './auth/agent-lifecycle-authority.ts';
export {
  AgentProposalCommandPreparation,
  AgentProposalCommandPreparationLive,
  AgentProposalCommandAuthorizationPreflightLive,
  proposalLifecycleAdministrator,
} from './auth/agent-proposal-command-preparation.ts';
export { agentProposalQueueRead } from './auth/agent-proposal-queue-read.ts';
export {
  AGENT_PROPOSAL_QUEUE_CANDIDATE_LIMIT,
  AGENT_PROPOSAL_WITHDRAWAL_BATCH_LIMIT,
  AgentProposalCommandRecoverySchema,
  AgentProposalReservationSchema,
  AgentProposalQueueInputSchema,
  AgentProposalQueueModuleReview,
  AgentProposalQueueRequestSchema,
  AgentProposalQueueResultSchema,
  AgentProposalQueueRiskSchema,
  AgentProposalQueueRowSchema,
  AgentProposalQueueStatusSchema,
  AgentProposalQueueVisibilitySchema,
} from './auth/agent-proposal-queue-contract.ts';
export type {
  AgentProposalCommandRecovery,
  AgentProposalReservation,
  AgentProposalQueueInput,
  AgentProposalQueueModuleReviewService,
  AgentProposalQueueRow,
} from './auth/agent-proposal-queue-contract.ts';
export { isConnectionReadAllowed, isConnectionWriteAllowed } from './auth/oauth-connection-scope.ts';
export { OAuthAuthenticationAudit, OAuthAuthenticationAuditLive } from './auth/oauth-authentication-audit.ts';
export { OAuthAuthenticationAuditUnavailable } from './auth/oauth-authentication-audit-unavailable.ts';
export { OAuthConnectionCompanies, OAuthConnectionCompaniesLive } from './auth/oauth-connection-companies.ts';
export { OAuthGrantOwners } from './auth/oauth-grant-owners.ts';
export { OAuthGrantRegistry } from './auth/oauth-grant-registry-service.ts';
export { endOAuthGrantsForPasswordChange } from './auth/oauth-grant-password-ending.ts';
export { OAuthGrantRegistryLive } from './auth/oauth-grant-registry-live.ts';
export { OAuthGrantRegistryUnavailable } from './auth/oauth-grant-registry-unavailable.ts';
export { OAuthGrantModulesSchema } from './auth/oauth-grant-registry-contract.ts';
export type { OAuthGrantPrincipal, OAuthGrantRecord } from './auth/oauth-grant-registry-contract.ts';
export {
  OAuthConnectionRevocationNotesInputSchema,
  OAuthConnectionRevocationNotesResultSchema,
  oauthConnectionRevocationNotesRead,
} from './auth/oauth-connection-revocation-notes-read.ts';
export {
  OAuthConnectionAdministrationInputSchema,
  OAuthConnectionAdministrationResultSchema,
  administersOAuthConnections,
  oauthConnectionAdministrationRead,
} from './auth/oauth-connection-administration-read.ts';
// @ontos-codesmith-core-read-exports:start

// @ontos-core-read legal-entity-detail
export { legalEntityDetailRead } from './generated-reads/legal-entity-detail.ts';

// @ontos-core-read asset-metadata
export { assetMetadataRead } from './generated-reads/asset-metadata.ts';

// @ontos-core-read asset-download
export { assetDownloadRead } from './generated-reads/asset-download.ts';

// @ontos-core-read asset-current
export { assetCurrentRead } from './generated-reads/asset-current.ts';
export { assetPublicUseRead } from './generated-reads/asset-public-use.ts';

// @ontos-core-read asset-byte-source
export { assetByteSourceRead } from './generated-reads/asset-byte-source.ts';

// @ontos-core-read tenant-theme
export { tenantThemeRead } from './generated-reads/tenant-theme.ts';

// @ontos-core-read legal-entity-registration-country
export { legalEntityRegistrationCountryRead } from './generated-reads/legal-entity-registration-country.ts';
// @ontos-codesmith-core-read-exports:end
/** The UI kit as the theme operations need it; the host binds it with `@app/core-runtime/themes/kit`. */
export { TenantThemeKit } from './themes/definition.ts';
export type { TenantThemeKitService } from './themes/definition.ts';
export {
  LegalEntityContext,
  LegalEntityContextAmbiguousError,
  LegalEntityContextInactiveError,
  LegalEntityContextInvalidError,
  LegalEntityContextLive,
  LegalEntityContextMissingError,
  LegalEntityContextUnavailableError,
  classifyActiveLegalEntities,
  classifySelectedLegalEntity,
  makeLegalEntityContext,
} from './auth/legal-entity-context.ts';
export type {
  LegalEntityContextError,
  LegalEntityContextRecord,
  LegalEntityContextService,
  SafeLegalEntity,
} from './auth/legal-entity-context.ts';
export { DatabaseConnectionError } from './db/client.ts';
export {
  CoreDatabasePool,
  DATABASE_POOLS,
  DEFAULT_DATABASE_POOL_DEADLINES,
  configureDatabasePool,
  observeDatabasePool,
  openDatabasePool,
} from './db/pool-configuration.ts';
export { OwnerDatabasePool } from './db/owner-database-pool.ts';
export { openDatabaseClient } from './db/database-client.ts';
// Owner-local agent history pages are built through Core's public entry, never a Core `db/` subpath.
export { agentHistoryPageSql } from './db/agent-history-page.ts';
export type { AgentHistoryPageRequest } from './db/agent-history-page.ts';
export { verifySessionRoleOnFirstUse } from './db/session-identity.ts';
export { databaseRuntime } from '#database-runtime';
export type { DatabaseConnectionPair } from './db/config.ts';
export type { DatabaseRuntime } from './db/database-runtime.ts';
export type { DatabaseIdentityConnections, RuntimeDatabaseConfigValue } from './db/config.ts';
export {
  ACCESS_DECISION_REQUEST_GRANTS,
  BEARER_ASSERTION_ROLE_SETTINGS,
  ASSORTMENT_REQUEST_IDENTITY,
  defineDatabaseIdentityEnrollment,
  DatabaseIdentityEnrollmentError,
  trustRoutinesForIdentities,
  ASSORTMENT_WORKER_IDENTITY,
  SHARED_RUNTIME_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  STRUCTURED_SEARCH_STAFF_ROUTINES,
} from './db/database-identity-manifest.ts';
export type {
  CloudflareHyperdriveBinding,
  DatabaseAcceptedFinding,
  DatabaseIdentity,
  DatabaseIdentityId,
  DatabaseIdentityEnrollment,
  DatabaseOwnerIdentityDescriptor,
  DatabaseRoleGrants,
  DatabaseScopeAuthority,
  DatabaseSequenceGrant,
  DatabaseTableGrant,
  DatabaseTablePrivilege,
  DatabaseUrlKey,
} from './db/database-identity-manifest.ts';
export {
  DatabaseIdentityEnrollmentContext,
  makeDatabaseIdentityEnrollmentLive,
  databaseIdentityForRole,
  gatewayScopeGrantRoleForAudience,
} from './db/database-identities.ts';
export type { DatabasePoolDeadlines, DatabasePoolSettings } from './db/pool-configuration.ts';
export { CorePersistenceLive } from './runtime-infrastructure.ts';
export { parseSpiceDbConfig } from './permissions/config.ts';
export {
  DatabaseConfig,
  DatabaseConfigError,
  DatabaseConfigLive,
  ROOT_ENV_PATH,
  loadDatabaseConnectionPair,
  loadDatabaseConfig,
  loadDatabaseIdentityConnections,
  makeDatabaseConfigLive,
  parseDatabaseConnectionPair,
  parseDatabaseConfig,
  targetsSameDatabase,
} from './db/config.ts';
export {
  ACTION_AUTH_METHODS,
  ACTION_INVOCATION_STATUSES,
  BINDING_STATUSES,
  BINDING_SUBJECT_TYPES,
  CORE_SCHEMA_NAME,
  CORE_TABLE_INVENTORY,
  PRINCIPAL_KINDS,
  PRINCIPAL_STATUSES,
} from './db/schema.ts';
export type { BindingStatus, BindingSubjectType, PrincipalKind, PrincipalStatus } from './db/schema.ts';
export {
  gatewayScopedTenantLegalEntityRlsPolicies,
  gatewayScopedTenantRlsPolicies,
  sessionScopedTenantLegalEntityReadRlsPolicy,
  sessionScopedTenantReadRlsPolicy,
  tenantLegalEntityRlsPolicies,
  tenantRlsPolicies,
} from './db/scoped-transaction.ts';
export type { ScopedTransactionExecutor } from './db/scoped-transaction.ts';
export { IoInsideDatabaseTransaction, declaredEvidenceCallInsideTransaction } from './db/transaction-io-guard.ts';
export type { DeclaredEvidenceCall, TransactionIo } from './db/transaction-io-guard.ts';
export {
  SCOPED_ROUTINE_INVOCATION_ERROR_CODES,
  SCOPED_ROUTINE_PARAMETER_TYPES,
  ScopedRoutineInvocationError,
  defineScopedRoutine,
  scopedRoutineInvokerFromTransaction,
} from './db/scoped-routine.ts';
export type {
  ScopedRoutineContextParameter,
  ScopedRoutineDefinition,
  ScopedRoutineDefinitionInput,
  ScopedRoutineInputParameter,
  ScopedRoutineInputValues,
  ScopedRoutineInvocationErrorCode,
  ScopedRoutineInvoker,
  ScopedRoutineParameter,
  ScopedRoutineParameterType,
} from './db/scoped-routine.ts';
export {
  DatabaseCommitAcknowledgementAmbiguous,
  DatabaseDriverFailureKindSchema,
  DatabaseDriverFailureSchema,
  DatabaseDriverFailureInputSchema,
  DatabaseDriverUnavailableFailure,
  DatabaseTransactionFailure,
  decodeDatabaseDriverFailure,
  isDatabaseCommitAcknowledgementAmbiguous,
  isDatabaseGuardRefusal,
  isDatabaseIntegrityRefusal,
  isDatabaseUnavailableFailure,
} from './database/driver-failure.ts';
export type {
  DatabaseDriverFailure,
  DatabaseDriverFailureInput,
  DatabaseDriverFailureKind,
} from './database/driver-failure.ts';
export { PersistenceFailure } from './database/persistence-failure.ts';
export { findPostgresFailure, isPostgresUniqueViolation } from './database/postgres-failure.ts';
export type { PostgresFailureMetadata } from './database/postgres-failure.ts';
export {
  ContextAccess,
  ContextAccessLive,
  makeContextAccess,
  createOwnerPermissionAccessTarget,
  isOwnerPermissionAccessTargetValid,
  makeContextAccessLive,
  toContextPermissionAccessKey,
  toContextPermissionAccessObjectId,
  toLegalEntityAccessObjectId,
  toModuleAccessObjectId,
  toResourceAccessObjectId,
} from './permissions/context-access.ts';
export { toSpiceDbActionObjectId } from './permissions/service.ts';
export { LEGAL_ENTITY_PERMISSION_KEYS, TENANT_PERMISSION_KEYS } from './permissions/context-permissions.ts';
export type {
  OwnerPermissionAccessTarget,
  OwnerPermissionContract,
  OwnerPermissionScope,
  ContextAccessClientFactory,
  ContextAccessDecision,
  ContextAccessResult,
  ContextAccessService,
  ContextPermissionAccessTarget,
  ResourceAccessTarget,
} from './permissions/context-access.ts';
export type { LegalEntityPermissionKey, TenantPermissionKey } from './permissions/context-permissions.ts';
export {
  OWNER_RULE_DENIED_REASON,
  OwnerAuthorizationDecisionSchema,
  OwnerAuthorizationOverlay,
  OwnerAuthorizationOverlayAllowLive,
  allowOwnerAuthorizationOverlay,
  failClosedOwnerAuthorizationDecision,
  failClosedOwnerAuthorizationOverlay,
  decodeOwnerAuthorizationOutcome,
  ownerAuthorizationFromExit,
  ownerAuthorizationDenial,
} from './access/enforcement/owner-overlay.ts';
export type {
  OwnerAccessFacts,
  OwnerAuthorizationDecision,
  DecodedOwnerAuthorization,
  OwnerAuthorizationDenial,
  OwnerAuthorizationOutcome,
  OwnerAuthorizationInput,
  OwnerAuthorizationOverlayService,
  OwnerAuthorizationTarget,
} from './access/enforcement/owner-overlay.ts';
export {
  ActionAuthorizationPreflight,
  ActionAuthorizationPreflightDatabase,
  ActionAuthorizationPreflightDatabaseLive,
  makeActionAuthorizationPreflightPermit,
  unavailableActionAuthorizationPreflight,
} from './actions/owner-proof-preflight.ts';
export type {
  ActionAuthorizationPreflightDecision,
  ActionAuthorizationPreflightDatabaseService,
  ActionAuthorizationPreflightInput,
  ActionAuthorizationPreflightPermit,
  ActionAuthorizationPreflightService,
  ActionAuthorizationPreflightTransaction,
} from './actions/owner-proof-preflight.ts';
export {
  BusinessPermissionAuditSensitivitySchema,
  BusinessPermissionCodeSchema,
  BusinessPermissionDescriptorSchema,
  BusinessPermissionScopeKindSchema,
  defineBusinessPermission,
  defineBusinessPermissionCatalog,
  isBusinessPermissionDescriptor,
} from './permissions/business-permission.ts';
export type {
  BusinessPermissionAuditSensitivity,
  BusinessPermissionCatalog,
  BusinessPermissionCode,
  BusinessPermissionDescriptor,
  BusinessPermissionScopeKind,
} from './permissions/business-permission.ts';
export {
  PrincipalEligibility,
  PrincipalEligibilityDecisionSchema,
  PrincipalRefSchema,
  unavailablePrincipalEligibility,
} from './permissions/principal-ref.ts';
export type {
  PrincipalEligibilityDecision,
  PrincipalEligibilityResult,
  PrincipalEligibilityService,
  PrincipalRef,
} from './permissions/principal-ref.ts';
export { PrincipalEligibilityLive, principalEligibilityForTransaction } from './permissions/principal-eligibility.ts';
export {
  activeAssignmentMember,
  AssigneeIneligible,
  AssignablePrincipals,
  AssignablePrincipalsUnavailable,
  loadAssignablePrincipalDirectory,
  loadAssignmentPreflightSnapshot,
  makeAssignablePrincipals,
  readAssignablePrincipals,
  resolveAssignee,
} from './auth/assignable-principals.ts';
export type {
  AssignablePrincipal,
  AssignablePrincipalDirectory,
  AssignmentCompanyScope,
  AssignmentDirectoryMember,
} from './auth/assignable-principals.ts';
export {
  ContextPermissionMutationUnavailable,
  ContextPermissionRelationshipMutation,
  ContextPermissionRelationshipMutationLive,
  createContextPermissionRelationshipMutationClient,
  makeContextPermissionRelationshipMutation,
  makeContextPermissionRelationshipMutationLive,
} from './permissions/context-permission-mutation.ts';
export type {
  ContextPermissionRelationshipMutationClient,
  ContextPermissionRelationshipMutationInput,
  ContextPermissionRelationshipMutationService,
} from './permissions/context-permission-mutation.ts';
export {
  defineAction,
  defineActionAccessTargets,
  defineActionOwnerPermissions,
  defineActionResourcePermission,
  isActionRegistration,
} from './actions/definition.ts';
export type {
  ActionAccessTargetsDeclaration,
  ActionAccessTargetsResolver,
  ActionTargetSetAdmission,
  ActionOwnerPermissionDeclaration,
  ActionOwnerPermissionTarget,
  ActionOwnerPermissionTargetResolver,
  ActionAuditProfile,
  ActionDescriptor,
  ActionDeniedAuditEvidenceDeclaration,
  ActionDeniedAuditEvidenceJsonValue,
  ActionDeniedAuditEvidenceResolver,
  ActionDeniedAuditEvidenceValue,
  ActionHandler,
  ActionIdempotencyRule,
  ActionLegalEntityPermission,
  ActionRegistration,
  ActionResourcePermission,
  ActionResourcePermissionDeclaration,
  ActionResourcePermissionTarget,
  ActionResourcePermissionTargetResolver,
  ActionRequirements,
  ActionServiceFactory,
  ActionServicePreflight,
  ActionServicePreparation,
  ActionTenantLockPreparation,
  ActionTenantPermission,
  AnyActionRegistration,
} from './actions/definition.ts';
export { preparedFactsChanged } from './actions/prepared-facts-changed.ts';
export { defineActionGoverningRead } from './actions/governing-read.ts';
export type { ActionGoverningReadDeclaration, ActionGoverningReadRegistration } from './actions/governing-read.ts';
export {
  PolicyDenied,
  defineGlobalPolicy,
  defineMicroverticalPolicy,
  defineMicroverticalPreparationPolicy,
  denyPolicy,
} from './actions/policy.ts';
export type {
  ActionPolicy,
  ActionPolicyEvaluator,
  ActionPolicyEvaluatorInput,
  ActionPreparationPolicyEvaluator,
  ActionPolicyIdentity,
  ActionPolicyTarget,
  DefineGlobalPolicyInput,
  DefineMicroverticalPolicyInput,
  GlobalActionPolicy,
  MicroverticalActionPolicy,
} from './actions/policy.ts';
export { recoverSqlTransactionError } from './actions/repository.ts';
export {
  ActionExecutionResolutionSchema,
  ActionRuntime,
  makeActionRuntimeLive,
  resolveActionCommit,
  runAction,
} from './actions/runtime.ts';
export {
  ActionCommitLookup,
  ActionCommitLookupLive,
  actionChangeCommitReadServices,
  readActionChangeCommit,
} from './actions/commit-lookup.ts';
export type {
  ActionChangeCommit,
  ActionChangeCommitReadServices,
  ActionCommitLookupService,
  ResolveActionCommitByKeyInput,
} from './actions/commit-lookup.ts';
export type {
  ActionCommitOpen,
  ActionExecutionResolution,
  ActionRuntimeService,
  ResolveActionCommitInput,
  ResolveActionExecutionInput,
  RunActionInput,
} from './actions/runtime.ts';
export { TrustedCompanyPrincipalContextSchema } from './actions/principal-context.ts';
export { OAuthAgentConnectionSchema } from './actions/principal-context.ts';
export type { OAuthAgentConnection } from './actions/principal-context.ts';
export {
  ActionTransportMetadataSchema,
  TrustedPrincipalContextSchema,
  commitActionThenReject,
} from './actions/context.ts';
export type {
  ActionCollectorMethods,
  ActionHandlerContext,
  ActionOwnerTransaction,
  ActionServicePreparationContext,
  ActionTransportMetadata,
  CommittedActionDomainRejection,
  TrustedPrincipalContext,
} from './actions/context.ts';
export {
  TrustedClock,
  trustedNow,
  trustedNowAtEarliest,
  trustedNowAtLatest,
  withTrustedClock,
} from './operations/transaction-time.ts';
export {
  isTrustedSystemPrincipalContext,
  isVerifiedGatewayPrincipalContext,
  readVerifiedGatewayActor,
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayScopeAssertion,
  trustResolvedSystemPrincipalContext,
  trustVerifiedGatewayPrincipalContext,
} from './auth/system-principal-context-provenance.ts';
export type { GatewayScopeAssertion, VerifiedGatewayActor } from './auth/system-principal-context-provenance.ts';
export {
  GatewayScopeGrantRegistrar,
  GatewayScopeGrantRegistrarLive,
  GatewayScopeGrantUnavailableError,
} from './auth/gateway-scope-grant.ts';
export type { GatewayScopeGrantInput } from './auth/gateway-scope-grant.ts';
export {
  OperationalScopeRepositoryLive,
  OperationalScopeResolver,
  OperationalScopeResolverFromRepositoryLive,
  makeOperationalScopeRepository,
  makeOperationalScopeResolver,
} from './operations/context.ts';
export { LEGAL_ENTITY_SCOPES } from './operations/legal-entity-scope.ts';
export type { LegalEntityScope } from './operations/legal-entity-scope.ts';
export { OperationalScopeRepositoryContext } from './operations/repository-context.ts';
export type {
  OperationalScope,
  OperationalScopeRepository,
  OperationalScopeRequest,
  OperationalScopeResolverService,
  ResolveOperationalScopeInput,
} from './operations/context.ts';
export {
  OperationAuthenticationRequired,
  OperationContextDenied,
  OperationContextInvalid,
  OperationContextUnavailable,
} from './operations/errors.ts';
export type { OperationContextError } from './operations/errors.ts';
export {
  READ_ACCESS_KINDS,
  READ_CONDITIONAL_PERMISSION_REQUIREMENTS,
  READ_EVIDENCE_CAPTURE_MODES,
  READ_PERMISSION_TARGETS,
  defineRead,
  defineReadOwnerPermission,
  defineReadConditionalPermission,
  defineReadResourcePermission,
  isReadRegistration,
} from './reads/definition.ts';
export type {
  AnyReadRegistration,
  AlternativeResolvedReadPermissionTarget,
  AtomicResolvedReadPermissionTarget,
  ReadConditionalPermissionBranch,
  ReadConditionalPermissionBranches,
  ReadConditionalPermissionDeclaration,
  ReadConditionalPermissionRequirement,
  ReadAlternativeTenantPermission,
  ReadAccessKind,
  ReadDescriptor,
  ReadEvidenceCaptureMode,
  ReadFinish,
  ReadFinishPipeline,
  ReadLoad,
  ReadLoadPipeline,
  ReadOwnerStages,
  ReadPrepare,
  ReadPermissionDenialStatus,
  ReadPermissionTarget,
  ReadPermissionTargetResolver,
  ReadOwnerPermissionDeclaration,
  ReadPolicyDescriptor,
  ReadResultPermissionTargetResolver,
  ReadRegistration,
  ReadResourcePermissionDeclaration,
  ReadResourcePermissionTarget,
  ReadResourcePermissionTargetResolver,
  ReadHandler,
  ReadServiceFactory,
  ResolvedReadPermissionTarget,
  ResolvedReadConditionalPermissionRequirement,
  ShellSystemReadAccess,
} from './reads/definition.ts';
export type {
  ReadEvidenceMetadata,
  ReadFinishContext,
  ReadHandlerContext,
  ReadHandlerResult,
  ReadLoadContext,
  ReadOwnerTransaction,
  ReadPrepareContext,
} from './reads/context.ts';
export { CoreReadReceiverBindings, makeCoreReadReceiverBindings } from './reads/receiver-bindings.ts';
export type { CoreReadReceiverBinding, CoreReadReceiverBindingRegistry } from './reads/receiver-bindings.ts';
export { READ_RUNTIME_STAGES, ReadRuntime, ReadRuntimeLive, makeReadRuntimeLive } from './reads/runtime.ts';
export type { ReadRequest, ReadRuntimeOptions, ReadRuntimeService, ReadRuntimeStage } from './reads/runtime.ts';
export {
  ReadEvidencePersistenceError,
  ReadEvidenceValidationError,
  ReadHandlerExecutionError,
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
  ReadInputValidationError,
  ReadPermissionDenied,
  ReadPermissionUnavailable,
  ReadPolicyDenied,
  ReadPolicyEvaluationError,
  ReadResultValidationError,
  ReadCoreErrorSchema,
  isReadCoreError,
} from './reads/errors.ts';
export type { ReadCoreError } from './reads/errors.ts';
export {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  coreSearchGenerationDigest,
  coreSearchGenerationPageFingerprint,
  CoreSearchApplyChangeSchema,
  CoreSearchCheckpointSchema,
  CoreSearchFacetSchema,
  CoreSearchGenerationCommandSchema,
  CoreSearchGenerationProgressSchema,
  CoreSearchMetadataFieldSchema,
  CoreSearchPageRequestSchema,
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionHitSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionMutationSchema,
  CoreSearchProjectionReplacementSchema,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  CoreSearchProjectionUnitSchema,
  CoreSearchQueryRuntime,
  CoreSearchQuerySchema,
  CoreSearchResourceRefSchema,
  CoreSearchTemporalFacetSchema,
  decodeCoreSearchProjectionMutation,
  decodeCoreSearchProjectionReplacement,
  createCoreSearchQueryRuntime,
  makeInMemoryCoreSearchProjectionStore,
  coreSearchStructuredSliceReadable,
  resolveCoreSearchStructuredProfile,
  validateCoreSearchStructuredDocument,
  validateCoreSearchStructuredPin,
} from './search/projection.ts';
export type {
  CoreSearchAuthorization,
  CoreSearchCheckpoint,
  CoreSearchCoverageValidation,
  CoreSearchFacet,
  CoreSearchGenerationCommand,
  CoreSearchGenerationProgress,
  CoreSearchGenerationState,
  CoreSearchMetadataField,
  CoreSearchPage,
  CoreSearchPageRequest,
  CoreSearchProjectionDocument,
  CoreSearchProjectionHit,
  CoreSearchProjectionStoreService,
  CoreSearchProjectionRegistration,
  CoreSearchProjectionUnit,
  CoreSearchQuery,
  CoreSearchQueryRuntimeService,
  CoreSearchStructuredBinding,
  CoreSearchResourceRef,
  CoreSearchTemporalFacet,
  CoreSearchTextField,
  CoreSearchProjectionMutation,
  CoreSearchProjectionReplacement,
} from './search/projection.ts';
export {
  CORE_SEARCH_MAX_RESOURCE_TYPES,
  CORE_SEARCH_RELEVANCE_MAX_SCORE,
  CORE_SEARCH_RELEVANCE_VERSION,
  CoreSearchQueryTextSchema,
  CoreSearchRelevanceSchema,
  coreSearchResourceTypes,
  coreSearchTokens,
  escapeCoreSearchLike,
  matchesCoreSearchValues,
  normalizeCoreSearchText,
  parseCoreSearchQuery,
} from './search/search-contract.ts';
export type { CoreSearchRelevance } from './search/search-contract.ts';
export { coreSearchRelevance } from './search/search-ranking.ts';
export {
  CORE_SEARCH_LEXICAL_TIER_MECHANISMS,
  CORE_SEARCH_TIER_MECHANISMS,
  CORE_SEARCH_WEIGHT_CLASSES,
  CoreSearchDecimalSchema,
  CoreSearchRankAdjustmentSchema,
  CoreSearchStructuredCountRequestSchema,
  CoreSearchStructuredCursorKeySchema,
  CoreSearchStructuredCursorSchema,
  CoreSearchStructuredDocumentSchema,
  CoreSearchStructuredFacetValueSchema,
  CoreSearchStructuredFilterSchema,
  CoreSearchStructuredOrderSchema,
  CoreSearchStructuredPageBasisSchema,
  CoreSearchStructuredPageRequestSchema,
  CoreSearchStructuredProfileSchema,
  CoreSearchStructuredScopeIdSchema,
  CoreSearchStructuredStore,
  canonicalCoreSearchDecimal,
  compareCoreSearchDecimal,
  compareCoreSearchText,
  coreSearchStructuredCursorAfter,
  coreSearchStructuredDocumentViolation,
  coreSearchStructuredProfileFingerprint,
} from './search/structured/contracts.ts';
export type {
  CoreSearchDecimal,
  CoreSearchRankAdjustment,
  CoreSearchStructuredCodeCompatibility,
  CoreSearchStructuredCodeMatch,
  CoreSearchStructuredCodeState,
  CoreSearchStructuredCount,
  CoreSearchStructuredCountBucket,
  CoreSearchStructuredCountRequest,
  CoreSearchStructuredCursor,
  CoreSearchStructuredCursorInput,
  CoreSearchStructuredCursorKey,
  CoreSearchStructuredCursorKeyInput,
  CoreSearchStructuredDocument,
  CoreSearchStructuredDocumentInput,
  CoreSearchStructuredFacetValue,
  CoreSearchStructuredFilter,
  CoreSearchStructuredHit,
  CoreSearchStructuredMetricMembers,
  CoreSearchStructuredOrder,
  CoreSearchStructuredOrderDirection,
  CoreSearchStructuredOrderInput,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageBasis,
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredPageRequestInput,
  CoreSearchStructuredProfile,
  CoreSearchStructuredProfileInput,
  CoreSearchStructuredRetireInput,
  CoreSearchStructuredRetireResult,
  CoreSearchStructuredSlotEvidence,
  CoreSearchStructuredStoreService,
  CoreSearchTierMechanism,
  CoreSearchWeightClass,
  LexicalTierMechanism,
} from './search/structured/contracts.ts';
export {
  CoreSearchProjectionStoreLive,
  CoreSearchQueryRuntimeLive,
  makeCoreSearchProjectionStoreLive,
  makePostgresCoreSearchProjectionStore,
} from './search/persistence.ts';
export {
  CoreSearchIngestion,
  CoreSearchIngestionLive,
  CoreSearchIngestionObservationSchema,
  makeCoreSearchIngestion,
} from './search/ingestion.ts';
export type { CoreSearchIngestionObservation, CoreSearchIngestionService } from './search/ingestion.ts';
export {
  CoreSearchIngestionRegistry,
  coreSearchIngestionRegistryLayer,
  defineCoreSearchIngestionRegistrations,
} from './search/ingestion-registry.ts';
export type { CoreSearchIngestionRegistration } from './search/ingestion-registry.ts';
export { CoreSearchWorkerSnapshot, CoreSearchWorkerSnapshotLive } from './search/worker-snapshot.ts';
export type {
  CoreSearchSnapshotReadExecutor,
  CoreSearchWorkerSnapshotService,
  CoreSearchWorkerSnapshotView,
} from './search/worker-snapshot.ts';
export { DataAccessEventSchema, DomainEventSchema, OutboxMessageSchema } from './actions/events.ts';
export type {
  ActionAccessEvidencePolicy,
  DataAccessEvent,
  DataAccessEventInput,
  DeclaredDomainEvent,
  DomainEvent,
  DomainEventContractMap,
  DomainEventReference,
  OutboxMessage,
} from './actions/events.ts';
export {
  ACTION_CORE_ERROR_TAGS,
  ActionAlreadyCommitted,
  ActionCollectorError,
  ActionCommitIndeterminate,
  ActionHandlerExecutionError,
  ActionIdempotencyKeyRequired,
  ActionInvocationNotFound,
  ActionInvocationPersistenceError,
  ActionInvocationStateError,
  ActionPermissionCheckError,
  ActionPermissionDenied,
  ActionPayloadValidationError,
  ActionPolicyDenied,
  ActionPolicyEvaluationError,
  ActionRequestHashConflict,
  ActionResultValidationError,
  ActionTransactionError,
  ActionTrustedContextValidationError,
} from './actions/errors.ts';
export type { ActionCoreError } from './actions/errors.ts';
export { ActionCoreErrorSchema } from './actions/core-error-schema.ts';
export {
  TenantModuleStateConcurrentChangeError,
  TenantModuleStatePersistenceUnavailableError,
  TenantModuleStateReadUnavailableError,
  TenantModuleStateTenantMissingError,
  TenantModuleStateUnchangedError,
  TenantModuleStateUnsupportedChangeSourceError,
  TenantModuleStateUnknownModuleError,
  TenantModuleStateUnsupportedStateError,
  TenantModuleStateUnsatisfiedDependencyError,
  TenantModuleStateValidationUnavailableError,
} from './modules/tenant-module-state-errors.ts';
export type { TenantModuleStateTransitionError } from './modules/tenant-module-state-errors.ts';
export {
  ActiveTenantModuleSchema,
  TENANT_MODULE_STATES,
  TenantModuleStateSchema,
  TenantModuleStateRecordSchema,
  TenantModuleStateService,
  TenantModuleStateServiceLive,
  makeTenantModuleStateService,
  validateTenantModuleStateTransition,
} from './modules/tenant-module-state-service.ts';
export {
  TenantServingStatus,
  TenantServingStatusLive,
  makeTenantServingStatus,
} from './modules/tenant-serving-status.ts';
export type { TenantServingStatusContract } from './modules/tenant-serving-status.ts';
export {
  TenantWorkloadBindingStatus,
  TenantWorkloadBindingStatusLive,
  makeTenantWorkloadBindingStatus,
} from './modules/tenant-workload-binding-status.ts';
export type { TenantWorkloadBindingStatusContract } from './modules/tenant-workload-binding-status.ts';
export {
  ONTOS_APPLICATION_COMPOSITION_SCHEMA_VERSION,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  ONTOS_SHELL_RUNTIME_CONTRACT_PATH,
  ApplicationCompositionArtifactReferenceSchema,
  ApplicationCompositionBackendSchema,
  ApplicationCompositionBrowserFederationSchema,
  ApplicationCompositionCloudflareWorkerBackendSchema,
  ApplicationCompositionModuleSchema,
  ApplicationCompositionSchema,
  ApplicationCompositionServerOnlyFederationSchema,
  ApplicationCompositionSingletonSchema,
  ApplicationCompositionValidationError,
  OntosShellRuntimeContractSchema,
  ApplicationCompositionVersionedIdentitySchema,
  canonicalizeApplicationComposition,
  validateApplicationCompositionCandidate,
} from './modules/application-composition.ts';
export type {
  ApplicationComposition,
  ApplicationCompositionBackend,
  ApplicationCompositionBrowserFederation,
  ApplicationCompositionCandidateEvidence,
  ApplicationCompositionModule,
  ApplicationCompositionVersionedIdentity,
  ObservedApplicationCompositionContract,
  ObservedModuleFederationManifest,
  OntosShellRuntimeContract,
} from './modules/application-composition.ts';
export {
  ActiveApplicationCompositionConfigLive,
  InstalledModuleCatalogServiceLive,
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionSnapshotSchema,
  loadActiveApplicationComposition,
  loadCheckedActiveApplicationComposition,
  makeActiveApplicationCompositionLayer,
  makeActiveApplicationCompositionService,
  narrowActiveApplicationComposition,
  requireLiveActiveApplicationCompositionLease,
  validateActiveApplicationCompositionSnapshot,
} from './modules/active-application-composition.ts';
export {
  applicationCompositionContentRevision,
  buildApplicationCompositionCatalog,
} from './modules/application-composition-catalog.ts';
export { ActiveApplicationCompositionUnavailableError } from './modules/active-application-composition-errors.ts';
export {
  ApplicationCompositionAuthorityError,
  closeApplicationCompositionDurableAdmission,
  drainApplicationCompositionAuthority,
  isApplicationCompositionWorkDrained,
  isApplicationCompositionDurableWorkDrained,
  lockApplicationCompositionAuthority,
  lockApplicationCompositionPublication,
  markApplicationCompositionMigrationComplete,
  publishApplicationCompositionAuthority,
  resumeApplicationCompositionDurableAdmission,
  revisionActivatedAtMicros,
  sealApplicationCompositionAuthority,
} from './modules/application-composition-authority.ts';
export type { ApplicationCompositionHold } from './modules/application-composition-authority.ts';
export {
  ACTIVE_APPLICATION_COMPOSITION_EDGE_BINDING,
  ACTIVE_APPLICATION_COMPOSITION_EDGE_KEY,
} from './modules/active-application-composition-edge.ts';
export type {
  ActiveApplicationCompositionLoad,
  ActiveApplicationCompositionServiceContract,
  ActiveApplicationCompositionSnapshot,
} from './modules/active-application-composition.ts';
export {
  MODULE_ENTRYPOINT_ACCESSES,
  MODULE_ENTRYPOINT_ROLES,
  MODULE_ENTRYPOINT_SCOPES,
  ModuleEntrypointAccessSchema,
  ModuleEntrypointRoleSchema,
  ModuleEntrypointSchema,
  ModuleEntrypointScopeSchema,
  defineSystemModuleEntrypoint,
  defineTenantModuleEntrypoint,
} from './modules/module-entrypoint.ts';
export type {
  EntrypointAccessForRole,
  ModuleEntrypointAccess,
  ModuleEntrypointDescriptor,
  ModuleEntrypointRole,
  ModuleEntrypointScope,
  SystemModuleEntrypoint,
  TenantModuleEntrypoint,
} from './modules/module-entrypoint.ts';
export { ModuleStateCheckUnavailableError, ModuleStateDeniedError } from './modules/module-state-gate-errors.ts';
export type { ModuleStateGateError } from './modules/module-state-gate-errors.ts';
export {
  ModuleStateGate,
  ModuleStateGateLive,
  decideModuleStateAccess,
  tenantStatesAllowingAccess,
} from './modules/module-state-gate.ts';
export type { ModuleStateGateService, ModuleStateSnapshot } from './modules/module-state-gate.ts';
export { ModuleEntrypointGateway, ModuleEntrypointGatewayLive } from './modules/module-entrypoint-gateway.ts';
export type {
  ModuleEntrypointGatewayService,
  RunGatedModuleEntrypointInput,
} from './modules/module-entrypoint-gateway.ts';
export type {
  ActiveTenantModule,
  TenantModuleState,
  TenantModuleStateRecord,
  TenantModuleStateServiceContract,
} from './modules/tenant-module-state-service.ts';
export {
  ONTOS_MODULE_CONTRACT_MAX_BYTES,
  ONTOS_MODULE_CONTRACT_PATH,
  ONTOS_MODULE_CONTRACT_SCHEMA_VERSION,
  ONTOS_MODULE_CONTRACT_TIMEOUT_MS,
  OntosActionContractSchema,
  OntosApiContractSchema,
  OntosComponentContractSchema,
  OntosDeploymentAppIdSchema,
  OntosDeploymentIdentitySchema,
  OntosModuleActivationSchema,
  OntosModuleActivationStateSchema,
  OntosModuleDeploymentContractSchema,
  OntosModuleIdSchema,
  OntosModuleIdentitySchema,
  OntosModuleKindSchema,
  OntosModuleRequirementsSchema,
  OntosCoreCapabilityRequirementSchema,
  OntosIntrinsicModuleRequirementSchema,
  OntosOperationContractSchema,
  OntosOperationRequirementSchema,
  OntosRequiredOperationContractSchema,
  OntosOutboxSubscriptionContractSchema,
  OntosPublicEventContractSchema,
  OntosReportDescriptorSchema,
  OntosResourceTypeSchema,
  OntosSearchDescriptorSchema,
  OntosSerializedModuleManifestSchema,
  OntosSerializedPublicSurfaceSchema,
  decodeOntosModuleDeploymentContract,
  defineOntosModuleManifest,
  canonicalOntosPublicApiKey,
  projectOntosModuleOperationContracts,
} from './modules/manifest.ts';
export {
  ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY,
  isShellHostedCoreProvider,
} from './modules/module-dependency-contracts.ts';
export {
  OntosRegisteredWorkloadCallSchema,
  OntosRegisteredWorkloadCallsSchema,
  registeredWorkloadCallReceiverIssue,
} from './modules/registered-workload-calls.ts';
export type {
  OntosRegisteredWorkloadCall,
  OntosRegisteredWorkloadCallInput,
  RegisteredWorkloadCallReceiver,
} from './modules/registered-workload-calls.ts';
export {
  ONTOS_MODULE_MCP_TOOL_CATALOG_PATH,
  OntosMcpCommandActionsSchema,
  OntosMcpContributionSchema,
  OntosMcpHidden,
  OntosMcpRevisionSchema,
  OntosMcpTextSchema,
  OntosMcpToolCatalogJsonSchema,
  OntosMcpToolCatalogReferenceSchema,
  OntosMcpToolCatalogSchema,
  OntosMcpToolSchema,
  commandActionSlugOf,
  commandActionSlugsOf,
  defineOntosMcpContribution,
  isCommandUnionAction,
  isNamedActionPayload,
  isProposableModuleCommand,
} from './modules/mcp-contribution.ts';
export type {
  OntosMcpCommandActions,
  OntosMcpCommandInput,
  OntosMcpContribution,
  OntosMcpContributionInput,
  OntosMcpRevision,
  OntosMcpText,
  OntosMcpTool,
  OntosMcpToolTextInput,
  OntosMcpWriteInput,
} from './modules/mcp-contribution.ts';
export {
  OntosShellContributionsSchema,
  ShellMediaAttachmentContributionSchema,
  ShellNavigationContributionSchema,
  ShellPageContributionSchema,
  ShellPublicComponentContributionSchema,
  ShellRecordPageSchema,
  ShellRecordViewSchema,
  ShellReportContributionSchema,
  ShellResourceDetailContributionSchema,
  ShellSearchContributionSchema,
  ShellTimelineContributionSchema,
  isReservedShellRouteRoot,
  shellPageRoutes,
  shellRecordPageIssue,
  shellRecordPageLocation,
  recordViewRequest,
  shellRecordViewContribution,
  validateShellContributions,
} from './modules/shell-contribution.ts';
export type {
  OntosShellContributions,
  ShellContributionReferenceSets,
  ShellRecordPage,
  ShellRecordView,
  ShellRecordViewInput,
  ShellRecordViewTarget,
} from './modules/shell-contribution.ts';
export type {
  OntosActionContract,
  OntosApiContract,
  OntosAuthoredPublicEvent,
  OntosAuthoredOperationContract,
  OntosAuthoredPublicSurface,
  OntosComponentContract,
  OntosDeploymentAppId,
  OntosModuleActivation,
  OntosModuleActivationState,
  OntosModuleDeploymentContract,
  OntosModuleId,
  OntosModuleIdentity,
  OntosModuleKind,
  OntosManifestActionValue,
  OntosManifestComponentValue,
  OntosModuleManifest,
  OntosModuleManifestInput,
  OntosModuleRequirements,
  OntosCoreCapabilityRequirement,
  OntosIntrinsicModuleRequirement,
  OntosOperationContract,
  OntosOperationRequirement,
  OntosRequiredOperationContract,
  OntosOutboxSubscriptionContract,
  OntosPublicEventContract,
  OntosReportDescriptor,
  OntosResourceType,
  OntosSearchDescriptor,
  OntosSerializedModuleManifest,
} from './modules/manifest.ts';
export {
  OntosModuleCatalogValidationError,
  InstalledModuleCatalogService,
  buildInstalledModuleCatalog,
  resolveInstalledModuleCatalog,
} from './modules/catalog.ts';
export type {
  InstalledDeploymentContractInput,
  InstalledDeploymentFailureReason,
  InstalledDeploymentResolutionInput,
  InstalledDeploymentStatus,
  InstalledModuleCatalog,
  InstalledModuleCatalogServiceContract,
} from './modules/catalog.ts';
export {
  defineVerticalRuntimeRegistration,
  extractVerticalRuntimeSafeDescriptors,
  getVerticalRuntimeActions,
  getVerticalRuntimeEntrypoints,
  getVerticalRuntimeOutboxWorkers,
} from './modules/runtime-registration.ts';
export type {
  VerticalRuntimeRegistration,
  VerticalRuntimeEntrypointBindings,
  VerticalRuntimeEntrypointThunk,
  VerticalRuntimeRegistrationInput,
  VerticalRuntimeSafeDescriptors,
} from './modules/runtime-registration.ts';

export { coreActionCatalog, coreActionMcpCatalog } from './modules/actions/catalog.ts';
export type { CoreActionDescriptor } from './modules/actions/catalog.ts';
export { ONTOS_SPICEDB_SCHEMA } from './permissions/schema.ts';

export { resolveSessionSubjectRead, SessionSubjectVerifier } from './auth/external-identity/session-subject.ts';
export type {
  SessionSubjectVerification,
  SessionSubjectVerifierService,
} from './auth/external-identity/session-subject.ts';
export { bindingSubjectRead, readPrincipalBinding, resolveExternalSubjectRead } from './auth/external-identity/read.ts';
export { GrantedProvisioningNamespaces } from './auth/external-identity/namespace-authority.ts';
export type { GrantedProvisioningNamespacesService } from './auth/external-identity/namespace-authority.ts';
export { ExternalIdentityAdmission, resolveExternalSubject } from './auth/external-identity/resolve.ts';
export type { ResolveExternalSubjectInput, ResolveExternalSubjectResult } from './auth/external-identity/resolve.ts';
export type {
  CurrentExternalIdentityBinding,
  ExternalIdentityAdmissionContext,
} from './auth/external-identity/repository.ts';
export {
  assertCurrentExternalIdentityBinding,
  CurrentExternalIdentityBindingSchema,
  ExternalIdentityBindingCurrentnessError,
  externalIdentitySubjectForBinding,
} from './auth/external-identity/repository.ts';

export {
  ManageDemoAccountAuditEvidenceSchema,
  ManageDemoAccountPayloadSchema,
} from './modules/actions/manage-demo-account.action.ts';
export type {
  ManageDemoAccountPayload,
  ManageDemoAccountResult,
} from './modules/actions/manage-demo-account.action.ts';
export { demoAccountObjectIdParts, openDemoAccountGrants } from './install/demo-account-administration.ts';
export type { DemoAccountGrants } from './install/demo-account-administration.ts';
export type { DemoAccountRelationship } from './install/demo-account-administration.ts';
export {
  agentGrantRelationships,
  agentModuleAccessOf,
  isReadPermission,
  relationshipModuleAccess,
} from './install/agent-entity-grants.ts';
export type { AgentGrantAccess, AgentGrantModule, AgentGrantWritePolicy } from './install/agent-entity-grants.ts';

// <generated-core-action-exports>
export { activatePrincipalBindingAction } from './modules/actions/activate-principal-binding.action.ts';
export { attachTenantThemeAction } from './modules/actions/attach-tenant-theme.action.ts';
export { bindManagedApiKeyAction } from './modules/actions/bind-managed-api-key.action.ts';
export { bindSelfApiKeyAction } from './modules/actions/bind-self-api-key.action.ts';
export { changePrincipalBindingStatusAction } from './modules/actions/change-principal-binding-status.action.ts';
export { changePrincipalStatusAction } from './modules/actions/change-principal-status.action.ts';
export { changeSystemWorkloadEnrollmentAction } from './modules/actions/change-system-workload-enrollment.action.ts';
export { changeTenantModuleStateAction } from './modules/actions/change-tenant-module-state.action.ts';
export { configureDemoCompaniesAction } from './modules/actions/configure-demo-companies.action.ts';
export { confirmAssetAction } from './modules/actions/confirm-asset.action.ts';
export { createNonHumanPrincipalAction } from './modules/actions/create-non-human-principal.action.ts';
export { grantPublicUseAction } from './modules/actions/grant-public-use.action.ts';
export { recordAssetDisposalOutcomeAction } from './modules/actions/record-asset-disposal-outcome.action.ts';
export { recordAssetIntegrityFailureAction } from './modules/actions/record-asset-integrity-failure.action.ts';
export { recordSupportImpersonationAction } from './modules/actions/record-support-impersonation.action.ts';
export { registerIntegrationWorkloadsAction } from './modules/actions/register-integration-workloads.action.ts';
export { renameDisplayFilenameAction } from './modules/actions/rename-display-filename.action.ts';
export { replaceAgentOperatorsAction } from './modules/actions/replace-agent-operators.action.ts';
export { changeDocumentLinkAction } from './modules/actions/change-document-link.action.ts';
export { requestAssetDisposalAction } from './modules/actions/request-asset-disposal.action.ts';
export { reservePrincipalBindingAction } from './modules/actions/reserve-principal-binding.action.ts';
export { revokePublicUseAction } from './modules/actions/revoke-public-use.action.ts';
export { saveTenantThemeAction } from './modules/actions/save-tenant-theme.action.ts';
export { setCompanyMembershipAction } from './modules/actions/set-company-membership.action.ts';
export { setManagedApiKeyBindingStatusAction } from './modules/actions/set-managed-api-key-binding-status.action.ts';
export { setSelfApiKeyBindingStatusAction } from './modules/actions/set-self-api-key-binding-status.action.ts';
export { uploadAssetAction } from './modules/actions/upload-asset.action.ts';
// </generated-core-action-exports>

export {
  AgentProfileProjectionSchema,
  DEFAULT_AGENT_PROFILE,
  foldAgentProfiles,
} from './auth/agent-profile-projection.ts';
export type { AgentProfile, AgentProfileAuditRow } from './auth/agent-profile-projection.ts';
export { AgentProfilesInputSchema, AgentProfilesResultSchema, agentProfilesRead } from './auth/agent-profiles-read.ts';
export { agentActivityRead } from './auth/agent-activity-read.ts';
export { agentActivityActorsRead } from './auth/agent-activity-actors-read.ts';
export {
  AgentOperatorCommandSchema,
  CompanyAgentDirectoryInputSchema,
  CompanyAgentDirectoryResultSchema,
  companyAgentDirectoryRead,
} from './auth/company-agent-directory-read.ts';
export {
  ReplaceAgentOperatorsAuditEvidenceSchema,
  ReplaceAgentOperatorsPayloadSchema,
  ReplaceAgentOperatorsResultSchema,
} from './modules/actions/agent-operator-command.ts';
export type {
  AgentOperatorCommand,
  ReplaceAgentOperatorsPayload,
  ReplaceAgentOperatorsResult,
} from './modules/actions/agent-operator-command.ts';

export {
  defineOutboxWorker,
  extractOutboxWorkerSubscriptions,
  isVerifiedOutboxWorkerHandlerContext,
} from './outbox/definition.ts';
export type {
  AnyOutboxWorkerRegistration,
  OutboxWorkerDescriptor,
  OutboxWorkerHandler,
  OutboxWorkerHandlerContext,
  OutboxWorkerRegistration,
  OutboxWorkerRequirements,
  OutboxWorkerRetryPolicy,
  OutboxWorkerSubscription,
} from './outbox/definition.ts';
export {
  defineOutboxWorkerCompletion,
  OutboxWorkerCompletionPublicationError,
} from './outbox/completion-publication.ts';
export type {
  OutboxWorkerCompletionDefinition,
  OutboxWorkerCompletionInput,
  OutboxWorkerCompletionPublicationResult,
  OutboxWorkerCompletionPublisher,
} from './outbox/completion-publication.ts';
export {
  OutboxClaimLostError,
  OutboxHandlerExecutionError,
  OutboxPayloadDecodeError,
  OutboxPollerConfigError,
  OutboxWorkerDescriptorError,
} from './outbox/errors.ts';
export type { OutboxWorkerHealth, OutboxWorkerHealthServer, OutboxWorkerReadiness } from './outbox/health.ts';
export { parseOutboxPollingConfig, repeatWithIdleBackoff, runOutboxPollingLoop } from './outbox/poller.ts';
export type {
  OutboxCycleRunner,
  OutboxPollingConfig,
  ParseOutboxPollingConfigInput,
  RunOutboxPollingLoopInput,
} from './outbox/poller.ts';
export { OutboxRepositoryLive } from './outbox/repository.ts';
export {
  makeOutboxWorkerLegalEntityScopeFanout,
  OutboxWorkerLegalEntityScopeError,
  OutboxWorkerLegalEntityScopeFanout,
  OutboxWorkerLegalEntityScopeFanoutLive,
} from './outbox/legal-entity-scope-fanout.ts';
export type {
  OutboxWorkerLegalEntityScope,
  OutboxWorkerLegalEntityScopeBackend,
  OutboxWorkerLegalEntityScopeFanoutService,
  OutboxWorkerLegalEntityScopeRecord,
} from './outbox/legal-entity-scope-fanout.ts';
export type {
  DefineOutboxWorkerEntryInput,
  OutboxWorkerEntry,
  OutboxWorkerLoopInput,
  RunOutboxWorkerHostInput,
} from './outbox/process.ts';
export { OutboxRuntime, OutboxRuntimeLive, matchOutboxMessages, runOutboxCycle } from './outbox/runtime.ts';
export type {
  MatchOutboxMessagesInput,
  OutboxCycleError,
  OutboxCycleResult,
  OutboxMatchResult,
  OutboxRuntimeService,
  RunOutboxCycleInput,
} from './outbox/runtime.ts';

// <generated-global-policy-exports>
// </generated-global-policy-exports>

export {
  configureAgentAction,
  ConfigureAgentOperationSchema,
  ConfigureAgentPayloadSchema,
  ConfigureAgentResultSchema,
  ConfigureAgentAuditEvidenceSchema,
  AgentProfileSchema,
} from './modules/actions/configure-agent.action.ts';
export type { ConfigureAgentPayload } from './modules/actions/configure-agent.action.ts';
export {
  manageAgentStatusAction,
  ManageAgentStatusPayloadSchema,
  ManageAgentStatusResultSchema,
  ManageAgentStatusAuditEvidenceSchema,
} from './modules/actions/manage-agent-status.action.ts';
export type { ManageAgentStatusPayload } from './modules/actions/manage-agent-status.action.ts';
export {
  humanPrincipalCandidatesForTransaction,
  PrincipalCandidatesUnavailable,
} from './permissions/human-principal-candidates.ts';
export { toTenantResourceAccessObjectId } from './permissions/context-access.ts';

export {
  RETAINED_OWNER_HISTORY_CAPABILITY,
  RetainedOwnerHistoryEnvelopeSchema,
  RetainedOwnerHistoryEventSchema,
  RetainedOwnerHistoryRequestSchema,
  RetainedOwnerHistoryResourceRefSchema,
  RetainedOwnerHistorySelectorSchema,
} from './actions/retained-owner-history.ts';
export type {
  RetainedOwnerHistoryEnvelope,
  RetainedOwnerHistoryRequest,
  RetainedOwnerHistorySelector,
} from './actions/retained-owner-history.ts';
export {
  MEDIA_IMAGE_LIMITS,
  MEDIA_IMAGE_MIME_TYPES,
  MediaImageUploadSchema,
  MediaRenditionSchema,
  detectImageMimeType,
} from './media/media-image-contract.ts';
export type { MediaImageMimeType, MediaImageUpload, MediaRendition } from './media/media-image-contract.ts';
export {
  MEDIA_DOCUMENT_MAX_BYTES,
  MEDIA_DOCUMENT_MIME_TYPES,
  MediaDocumentUploadSchema,
  detectDocumentMimeType,
} from './media/media-document-contract.ts';
export type { MediaDocumentMimeType, MediaDocumentUpload } from './media/media-document-contract.ts';
export {
  readLinkedMediaDocument,
  linkedImageDimensions,
  finishLinkedMediaRendition,
  inspectLinkedMediaImage,
  prepareLinkedMediaImage,
  selectLinkedMediaRendition,
  relinkMediaToResource,
  storeLinkedMediaDocument,
  storeLinkedMediaImage,
  unlinkMediaFromResource,
} from './media/media-image-store.ts';
export type {
  ImageReceipt,
  LinkedMediaSelection,
  MediaDocumentContent,
  MediaLinkTarget,
  MediaRenditionContent,
  PreparedLinkedMediaImage,
  SelectedLinkedMediaRendition,
  StoredMediaDocument,
  StoredMediaImage,
} from './media/media-image-store.ts';
export { MediaStoreUnavailable } from './media/media-store-unavailable.ts';
export { MediaUploadRejected } from './media/media-upload-rejected.ts';

export { ModuleOperationRequirementError } from './modules/module-operation-requirement-error.ts';
export { requireModuleOperation, readModuleOperationRequirement } from './modules/module-operation-requirement.ts';
export type { ModuleOperationRequirementFact } from './modules/module-operation-requirement.ts';

export type { ActionPostAttemptHook, ActionPostAttemptOutcome, ActionPostAttemptResult } from './actions/definition.ts';

export { readWorkerModuleOperationRequirement } from './modules/module-operation-requirement.ts';
export type { WorkerModuleOperationRequirementFact } from './modules/module-operation-requirement.ts';

export {
  RegisteredGatewayPrivacyDispatchSchema,
  PrivacyDispatchOperationSchema,
  readVerifiedGatewayPrivacyDispatch,
} from './auth/system-principal-context-provenance.ts';
export type {
  RegisteredGatewayPrivacyDispatch,
  PrivacyDispatchOperation,
} from './auth/system-principal-context-provenance.ts';

export { readWorkerExecutionContext } from './modules/module-operation-execution.ts';
export type { WorkerExecutionContextFact } from './modules/module-operation-execution.ts';

export {
  RegisteredGatewayOrganizationGovernanceReadSchema,
  readVerifiedGatewayOrganizationGovernanceRead,
} from './auth/system-principal-context-provenance.ts';
export type { RegisteredGatewayOrganizationGovernanceRead } from './auth/system-principal-context-provenance.ts';

export {
  RegisteredGatewayOrganizationProcessingReadSchema,
  readVerifiedGatewayOrganizationProcessingRead,
} from './auth/system-principal-context-provenance.ts';
export type { RegisteredGatewayOrganizationProcessingRead } from './auth/system-principal-context-provenance.ts';
