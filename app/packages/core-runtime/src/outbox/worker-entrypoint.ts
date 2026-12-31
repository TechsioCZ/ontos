export {
  SystemPrincipalContextDeniedError,
  SystemPrincipalContextResolver,
  SystemPrincipalContextResolverLive,
  registeredAdmissionAuthContextRef,
} from '../auth/system-principal-context.ts';
export { registerSystemWorkload } from '../auth/system-workload-registration.ts';
/** Focused server-only entrypoint used to bundle the combined Outbox Worker host and its MicroVertical entries. */
export { SHARED_RUNTIME_IDENTITY } from '../db/database-identity-manifest.ts';
export { databaseRuntime } from '#database-runtime';
export { defineAction, defineActionOwnerPermissions, defineActionResourcePermission } from '../actions/definition.ts';
// `ActionPermissionDenied` is a refusal an Action itself raises when its own preflight denies the caller, so a worker
// that runs Actions needs it exactly as it needs `ActionPermissionCheckError`.
export {
  ActionInvocationPersistenceError,
  ActionPermissionCheckError,
  ActionPermissionDenied,
  ActionResultValidationError,
} from '../actions/errors.ts';
export { commitActionThenReject, TrustedPrincipalContextSchema } from '../actions/context.ts';
// An owner whose worker runs its Actions here prepares them before the Tenant lock, as it does behind an API.
export { preparedFactsChanged } from '../actions/prepared-facts-changed.ts';
export { AccessKeySchema } from '../authorization/access-declaration.ts';
// An owner whose scheduler acts through its own registered system Actions runs Core's Action runtime in the host.
export { ActionRuntime, makeActionRuntimeLive } from '../actions/runtime.ts';
export { ModuleStateDeniedError } from '../modules/module-state-gate-errors.ts';
export { tenantStatesAllowingAccess } from '../modules/module-state-gate.ts';
export { TenantModuleStateService, TenantModuleStateServiceLive } from '../modules/tenant-module-state-service.ts';
// An owner whose worker builds the module of its public routes loads their service, which reads the Tenant status.
export { TenantServingStatus } from '../modules/tenant-serving-status.ts';
export { TenantWorkloadBindingStatus } from '../modules/tenant-workload-binding-status.ts';
export { DatabaseConnectionError } from '../db/client.ts';
export { actionChangeCommitReadServices, readActionChangeCommit } from '../actions/commit-lookup.ts';
export { defineMicroverticalPolicy, denyPolicy } from '../actions/policy.ts';
export { decodeAccessDeclarationOrThrow } from '../authorization/access-declaration.ts';
export {
  assertCurrentExternalIdentityBinding,
  CurrentExternalIdentityBindingSchema,
} from '../auth/external-identity/repository.ts';
export {
  isTrustedSystemPrincipalContext,
  isVerifiedGatewayPrincipalContext,
  readVerifiedGatewayActor,
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayOrganizationGovernanceRead,
  readVerifiedGatewayScopeAssertion,
} from '../auth/system-principal-context-provenance.ts';
export {
  defineRead,
  defineReadConditionalPermission,
  defineReadOwnerPermission,
  defineReadResourcePermission,
} from '../reads/definition.ts';
export { OperationContextUnavailable } from '../operations/operation-context-unavailable.ts';
// Owner code that runs in the host asks the database for the time, as it does behind an API.
export {
  TrustedClock,
  trustedNow,
  trustedNowAtEarliest,
  trustedNowAtLatest,
  withTrustedClock,
} from '../operations/transaction-time.ts';
// Owner Actions run in the worker host's own marked transactions, so their declared evidence calls (DEPLOYMENT.md,
// demo divergence) need the same guard module the worker's ActionRuntime marks with.
export { declaredEvidenceCallInsideTransaction } from '../db/transaction-io-guard.ts';
export type { DeclaredEvidenceCall } from '../db/transaction-io-guard.ts';
export { OperationContextDenied } from '../operations/operation-context-denied.ts';
export { defineVerticalRuntimeRegistration } from '../modules/runtime-registration.ts';
export {
  ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY,
  OntosRequiredOperationContractSchema,
} from '../modules/module-dependency-contracts.ts';
export {
  ShellNavigationContributionSchema,
  ShellPageContributionSchema,
  ShellPublicComponentContributionSchema,
  ShellReportContributionSchema,
  ShellResourceDetailContributionSchema,
  ShellSearchContributionSchema,
  shellRecordViewContribution,
} from '../modules/shell-contribution.ts';
export { readModuleOperationRequirement, requireModuleOperation } from '../modules/module-operation-requirement.ts';
export {
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
  loadCheckedActiveApplicationComposition,
  requireLiveActiveApplicationCompositionLease,
  validateActiveApplicationCompositionSnapshot,
} from '../modules/active-application-composition.ts';
export {
  ApplicationCompositionModuleSchema,
  ApplicationCompositionSchema,
} from '../modules/application-composition.ts';
export { defineOntosModuleManifest, OntosModuleIdSchema } from '../modules/manifest.ts';
export { defineOntosMcpContribution, OntosMcpHidden } from '../modules/mcp-contribution.ts';
export { defineTenantModuleEntrypoint } from '../modules/module-entrypoint.ts';
export {
  defineScopedRoutine,
  ScopedRoutineInvocationError,
  scopedRoutineInvokerFromTransaction,
} from '../db/scoped-routine.ts';
export {
  ActionAuthorizationPreflightDatabase,
  ActionAuthorizationPreflightDatabaseLive,
} from '../actions/owner-proof-preflight.ts';
export { findPostgresFailure, isPostgresUniqueViolation } from '../database/postgres-failure.ts';
export { DatabaseTransactionFailure, decodeDatabaseDriverFailure } from '../database/driver-failure.ts';
export {
  BusinessPermissionCodeSchema,
  defineBusinessPermission,
  defineBusinessPermissionCatalog,
} from '../permissions/business-permission.ts';
export {
  ContextAccess,
  ContextAccessLive,
  createOwnerPermissionAccessTarget,
  isOwnerPermissionAccessTargetMetadataValid,
  isOwnerPermissionAccessTargetValid,
} from '../permissions/context-access.ts';
export { PrincipalEligibility, PrincipalRefSchema } from '../permissions/principal-ref.ts';
export { humanPrincipalCandidatesForTransaction } from '../permissions/human-principal-candidates.ts';
export {
  ReadHandlerExecutionError,
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
  ReadInputValidationError,
  ReadPermissionDenied,
  ReadPermissionUnavailable,
  ReadPolicyDenied,
} from '../reads/errors.ts';
export {
  gatewayScopedTenantLegalEntityRlsPolicies,
  gatewayScopedTenantRlsPolicies,
  sessionScopedTenantLegalEntityReadRlsPolicy,
  sessionScopedTenantReadRlsPolicy,
  tenantLegalEntityRlsPolicies,
  tenantRlsPolicies,
} from '../db/scoped-transaction.ts';
export { openDatabaseClient } from '../db/database-client.ts';
export { DatabaseConfig, DatabaseConfigLive, makeDatabaseConfigLive } from '../db/config.ts';
export { DatabaseIdentityEnrollmentContext, makeDatabaseIdentityEnrollmentLive } from '../db/database-identities.ts';
// Worker hosts enrol their database identities through this entrypoint, never a Core `db/` subpath.
export { defineDatabaseIdentityEnrollment } from '../db/database-identity-manifest.ts';
export {
  CoreDatabasePool,
  DATABASE_POOLS,
  configureDatabasePool,
  observeDatabasePool,
  openDatabasePool,
} from '../db/pool-configuration.ts';
export { OwnerDatabasePool } from '../db/owner-database-pool.ts';
export type { DatabasePoolDeadlines, DatabasePoolSettings } from '../db/pool-configuration.ts';
export { CorePersistenceLive } from '../runtime-infrastructure.ts';
export { CoreSearchIngestion, CoreSearchIngestionLive } from '../search/ingestion.ts';
export {
  coreSearchIngestionRegistryLayer,
  defineCoreSearchIngestionRegistrations,
} from '../search/ingestion-registry.ts';
// Commerce Search's projection worker builds and checkpoints generations through Core's projection store.
export { CoreSearchProjectionStoreLive, makeCoreSearchProjectionStoreLive } from '../search/persistence.ts';
export {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  coreSearchGenerationDigest,
  coreSearchGenerationPageFingerprint,
  CoreSearchApplyChangeSchema,
  CoreSearchGenerationProgressSchema,
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionHitSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionMutationSchema,
  CoreSearchProjectionReplacementSchema,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  CoreSearchProjectionUnitSchema,
  CoreSearchResourceRefSchema,
  resolveCoreSearchStructuredProfile,
  validateCoreSearchStructuredDocument,
} from '../search/projection.ts';
export { CoreSearchWorkerSnapshot, CoreSearchWorkerSnapshotLive } from '../search/worker-snapshot.ts';
// A worker that builds an owner's OntOS Search staff unit loads the owner manifest, whose search provider reads use it.
export { CoreSearchQueryRuntime } from '../search/query-runtime.ts';
export {
  defineOutboxWorker,
  extractOutboxWorkerSubscriptions,
  isVerifiedOutboxWorkerHandlerContext,
} from './definition.ts';
export { defineOutboxWorkerCompletion, OutboxWorkerCompletionPublicationError } from './completion-publication.ts';
export { OutboxWorkerDeferred } from './outbox-worker-deferred.ts';
export { defineOutboxWorkerEntry, OutboxWorkerInfrastructureLive, startOutboxWorkerHost } from './process.ts';
export { OutboxRepositoryLive, OutboxWakeLive } from './repository.ts';
export { OutboxWake } from './wake.ts';
export type { OutboxWakeRequest, OutboxWakeService } from './wake.ts';
export {
  makeOutboxWorkerLegalEntityScopeFanout,
  OutboxWorkerLegalEntityScopeError,
  OutboxWorkerLegalEntityScopeFanout,
  OutboxWorkerLegalEntityScopeFanoutLive,
} from './legal-entity-scope-fanout.ts';
export {
  makeOutboxWorkerTenantScope,
  OutboxWorkerTenantScope,
  OutboxWorkerTenantScopeError,
  OutboxWorkerTenantScopeLive,
} from './tenant-scope.ts';
export type { AnyOutboxWorkerRegistration, OutboxWorkerHandlerContext } from './definition.ts';
export type { OutboxWorkerEntry } from './process.ts';
export type {
  OutboxWorkerCompletionDefinition,
  OutboxWorkerCompletionInput,
  OutboxWorkerCompletionPublicationResult,
  OutboxWorkerCompletionPublisher,
} from './completion-publication.ts';
export type {
  OutboxWorkerLegalEntityScope,
  OutboxWorkerLegalEntityScopeBackend,
  OutboxWorkerLegalEntityScopeFanoutService,
  OutboxWorkerLegalEntityScopeRecord,
} from './legal-entity-scope-fanout.ts';
export type {
  OutboxWorkerTenantScopeBackend,
  OutboxWorkerTenantScopeService,
  OutboxWorkerTenantScopeView,
} from './tenant-scope.ts';
export type { CoreSearchIngestionService } from '../search/ingestion.ts';
export type {
  CoreSearchProjectionDocument,
  CoreSearchProjectionMutation,
  CoreSearchProjectionStoreService,
} from '../search/projection.ts';
export type {
  CoreSearchSnapshotReadExecutor,
  CoreSearchWorkerSnapshotService,
  CoreSearchWorkerSnapshotView,
} from '../search/worker-snapshot.ts';

export type { OwnerPermissionAccessTarget, OwnerPermissionContract } from '../permissions/context-access.ts';

export { readWorkerModuleOperationRequirement } from '../modules/module-operation-requirement.ts';
export type { WorkerModuleOperationRequirementFact } from '../modules/module-operation-requirement.ts';

export { readWorkerExecutionContext } from '../modules/module-operation-execution.ts';
export type { WorkerExecutionContextFact } from '../modules/module-operation-execution.ts';

export { readScopedCurrentActionInvocation } from '../actions/current-invocation.ts';
export type { ScopedCurrentActionInvocationFact } from '../actions/current-invocation.ts';
// Symmy route enrollment runs in the worker's Action graph: it reads the route's company, the tenant's module state,
// principal eligibility and the registered receivers of the workloads it binds.
export { makeLegalEntityContext } from '../auth/legal-entity-context.ts';
export { makeTenantModuleStateService } from '../modules/tenant-module-state-service.ts';
export { principalEligibilityForTransaction } from '../permissions/principal-eligibility.ts';
export {
  OntosRegisteredWorkloadCallSchema,
  registeredWorkloadCallReceiverIssue,
} from '../modules/registered-workload-calls.ts';

/** An owner read in a worker bundle may take the owner overlay from its read runtime (OntOS Search visibility). */
export { OwnerAuthorizationOverlay } from '../access/enforcement/owner-overlay.ts';
