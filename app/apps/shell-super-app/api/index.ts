import type { LinkedDocumentRefSchema } from '@app/core-runtime/media/linked-owner';
import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { relayMemoMap, withRelayParent } from './relay-parent.ts';
import { isTelemetryRequest } from '../server/telemetry-route.ts';
import { TelemetryTransportLive } from './telemetry.ts';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import { AuthenticationNamespaceRegistry } from '@app/core-runtime/auth/external-identity-admission';
import { authenticationRequestId, isValidRequestId } from './auth/observability.ts';
import { withShellGatewayReleaseDiagnostic } from './auth/gateway-release-diagnostic.ts';
import { GatewayDelegationVerificationLive } from './auth/gateway-delegation-verification.ts';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { GatewayDelegationExchangeLedgerLive } from './auth/gateway-delegation-exchanges.service.ts';
import { issueDelegatedGatewayContextAssertion } from './auth/gateway-delegation-issuer.ts';
import { admitIntegrationCredential, loadGatewayModuleCredentialBindings } from './auth/gateway-delegation-policy.ts';
import { delegationNamespaceRegistryEffect } from './auth/gateway-delegation-namespaces.ts';
import {
  acquireSymmyRouteScopeProof,
  issueSymmyRouteScopeAssertion,
  readSymmyRouteScope,
  requireSymmyRouteWorkload,
} from './auth/gateway-symmy-route-scope.ts';
import type { SymmyRouteScopeProof } from './auth/gateway-symmy-route-scope.ts';
import type { SymmyRouteContextRequestSchema } from '@app/symmy-integration/api/symmy-route-context';
import { GatewayOriginatorEvidenceLive } from './auth/gateway-originator-evidence.service.ts';
import { tenantActionAssertionPrincipal } from './auth/gateway-tenant-action.ts';
import {
  ActiveApplicationCompositionConfigLive,
  InstalledModuleCatalogServiceLive,
} from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import type {
  ActionCoreError,
  LegalEntityContext,
  ActionTransportMetadata,
  ActiveApplicationCompositionServiceContract,
  DatabaseConnectionPair,
  ContextAccess,
  PrincipalManagementError,
  PrincipalResolutionError,
  ReadCoreError,
  TenantModuleStateService,
} from '@app/core-runtime';
import {
  ReadCoreErrorSchema,
  makeActionRuntimeLive,
  ActiveApplicationCompositionService,
  makeReadRuntimeLive,
  ContextAccessLive,
  OperationalScopeResolver,
  CoreDatabasePool,
  CorePersistenceLive,
  DATABASE_POOLS,
  DatabaseConfigLive,
  DatabaseConfig,
  GatewayScopeGrantRegistrarLive,
  LegalEntityContextLive,
  legalEntityDetailRead,
  makeTenantModuleStateService,
  managedPrincipalsRead,
  OutboxRepositoryLive,
  OutboxRuntimeLive,
  PrincipalResolver,
  PrincipalResolverLive,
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
  uploadAssetAction,
  tenantThemeRead,
  saveTenantThemeAction,
  attachTenantThemeAction,
  changeDocumentLinkAction,
  grantPublicUseAction,
  revokePublicUseAction,
} from '@app/core-runtime';
import { TenantThemeKitLive } from '@app/core-runtime/themes/kit';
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
import { AccessDecisionGate, withAdmissionReads } from '@app/core-runtime/access/enforcement';
import type { GatewayContextProblem } from '@app/shared-contracts';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Cookies, HttpApiBuilder, HttpEffect, HttpServerResponse, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import {
  Cause,
  Clock,
  DateTime,
  Effect,
  Exit,
  ManagedRuntime,
  Match,
  Option,
  pipe,
  Predicate,
  Random,
  Redacted,
  References,
  Schema,
  Stream,
  Struct,
  Tracer,
  Logger,
} from 'effect';
import { sha256 } from '@noble/hashes/sha2.js';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { Reactivity } from 'effect/reactivity';
import { FetchHttpClient, HttpClient, HttpMiddleware, HttpServerRequest } from 'effect/http';
import { flow } from 'effect/Function';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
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
import { ApprovalPortUnavailableSchema } from './access-admin/approvals-contract.ts';
import {
  ApprovalExecutionRelayLive,
  forwardApprovalExecutionRelease,
} from './access-admin/approvals-execution-relay.ts';
import { ApprovedOwnerCalls } from './access-admin/approvals-owner-calls.ts';
import { AccessApprovalsLive, accessApprovalActionsLayer } from './access-admin/approvals-live.ts';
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
import { AccessPeopleBffLive, accessAdminPeopleGroupLive, accessPeopleDeclarations } from './access-admin/people.ts';
import { AccessPeopleWritesClosedLive } from './access-admin/people-write-gate.ts';
import { AccessAdminRolesBffLive, accessAdminRolesGroupLive, accessRolesDeclarations } from './access-admin/roles.ts';
import {
  AccessAdminSession,
  accessAdminAuthenticationRequiredProblem,
  accessAdminForbiddenProblem,
  accessAdminInternalProblem,
  accessAdminUnavailableProblem,
  accessAdminUnprocessableProblem,
} from './access-admin/session.ts';
import { ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
import { ModuleApiTransportLive } from '../src/module-api/transport.ts';
import { OwnerResourceGateway, OwnerResourceGatewayLive } from './modules/owner-resource-gateway.ts';
import {
  admitSymmyCaller,
  SymmyHostMount,
  SymmyHostMountLive,
  SymmyIngress,
  SymmyIngressHandlersLive,
  SymmyIngressSchemaErrorLive,
  SymmyIngressTransportLive,
} from './symmy/transport.ts';
import type { symmyUnavailableProblem } from './symmy/contract.ts';
import { failSymmyUnavailable } from './symmy/unavailable.ts';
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
import {
  SymmyGovernedDispatch,
  SymmyGovernedDispatchLive,
  forwardSymmyOwnerRelease,
} from './symmy/governed-dispatch.ts';

import { ShellAuthenticationApi } from '../shared/api.ts';
import {
  ApiKeyIssueResponseSchema,
  ApiKeyLifecycleResponseSchema,
  AvailableLegalEntitiesResponseSchema,
  AvailableTenantsResponseSchema,
  CurrentSessionSchema,
  ManagedApiKeyListResponseSchema,
  MediaAttachmentResponseSchema,
  PrincipalMutationResponseSchema,
  ResolvedModuleTargetSchema,
  SelfApiKeyListResponseSchema,
  ShellCompositionSchema,
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
  ShellResourceResponseSchema,
  SignInResponseSchema,
  SupportImpersonationResponseSchema,
  SwitchLegalEntityResponseSchema,
  SwitchTenantResponseSchema,
  SystemWorkloadEnrollmentResponseSchema,
} from '../shared/browser-api.ts';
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

// @ontos-core-action change-document-link
// changeDocumentLinkAction is imported once by the host root

// @ontos-core-action grant-public-use
// grantPublicUseAction is imported once by the host root

// @ontos-core-action revoke-public-use
// revokePublicUseAction is imported once by the host root
// @ontos-codesmith-core-action-server-imports:end
import type { ApiKeyProviderError } from './auth/api-key-service.ts';
import { StaffAuthenticationNamespaceRegistryLive } from './auth/authentication-namespace-registry.ts';
import { AuthConfig, AuthConfigLive } from './auth/config.ts';
import {
  CommerceExternalIdentityContextAccessLive,
  CommerceExternalIdentityDeploymentLive,
} from './auth/commerce-external-identity-deployment.ts';
import type { AuthenticationRuntimeError, StaffSignInThrottled, SwitchTenantRuntimeError } from './auth/errors.ts';
import {
  GatewayIssuer,
  GatewayIssuerLive,
  ShellCryptoLive,
  issueGatewayContextAssertion,
  issueSymmyGatewayContextAssertion,
} from './auth/gateway-issuer.ts';
import {
  externalIdentityGroupLive,
  externalIdentityWorkloadAuthorizationLive,
} from './auth/external-identity/index.ts';
import { ExternalIdentityNotInstalledLive, SessionSubjectInstallation } from './auth/external-identity-runtime.ts';
import type { ExternalIdentityDeploymentLayer } from './auth/external-identity-runtime.ts';
import type { GatewayIssuerError } from './auth/gateway-issuer.ts';
import { IdentityLifecycle, IdentityLifecycleLive } from './auth/identity-lifecycle.ts';
import type { IdentityLifecycleError } from './auth/identity-lifecycle.ts';
import {
  SupportImpersonationCorrelationId,
  SupportImpersonationService,
  SupportImpersonationServiceLive,
} from './auth/impersonation-service.ts';
import type { SupportImpersonationError } from './auth/impersonation-service.ts';
import type { LegalEntitySelectionForbiddenError } from './auth/legal-entity-selection.ts';
import { validateAuthorizedLegalEntity } from './auth/legal-entity-selection.ts';
import { AuthPersistenceFromConfigLive, AuthPersistenceLive } from './auth/runtime-infrastructure.ts';
import { AuthenticationService, AuthenticationServiceLive } from './auth/service.ts';
import type { ShellContextResult } from './auth/service.ts';
import { loadOwnerPage } from './modules/module-document.ts';
import { ShellInstalledModuleCatalog, ShellInstalledModuleCatalogLive } from './modules/installed-module-catalog.ts';
import type {
  ShellInstalledCatalog,
  InstalledModuleCatalogUnavailableError,
} from './modules/installed-module-catalog.ts';
import { InstalledOutboxMatcherLive } from './modules/installed-outbox-matcher.ts';
import { ShellCompositionFactoryLive } from './modules/shell-composition.ts';
import { OntosSearchRequestRejected } from './ontos-search/contracts.ts';
import { withRecordDestinations } from './modules/shell-record-pages.ts';
import { OntosSearchCorpusLive, OntosSearchFactoryLive } from './ontos-search/service.ts';
import { CapturedShellCompositionCatalog, narrowToCapturedRelease } from './modules/captured-shell-catalog.ts';
import { ShellGovernedReadDefinitions } from './modules/shell-governed-read-definitions.ts';
import { makeGovernedReadHttpHandler } from '@app/core-runtime/http/governed-read';
import { SHELL_HOST_APP_ID } from '@app/core-runtime/sdk/core';
import { GatewayPrincipalVerifierLive } from '@app/gateway-principal-verifier/server';
import { authenticateHostedOperation, hostedOperationProblems } from './core-hosted-operations.ts';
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
import {
  attachShellMedia,
  ShellProviderUnavailableError,
  ShellResourceServicesFactoryLive,
} from './modules/shell-resources.ts';
import type {
  ShellMediaAttachmentResolution,
  ShellResourceContext,
  ShellResourceGateways,
} from './modules/shell-resources.ts';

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
  response.pipe(
    HttpServerResponse.setHeader('www-authenticate', 'Bearer realm="ontos-gateway", error="invalid_token"'),
    Effect.succeed,
  ),
);
const apiKeyChallenge = HttpEffect.appendPreResponseHandler((_request, response) =>
  response.pipe(HttpServerResponse.setHeader('www-authenticate', 'ApiKey realm="ontos-gateway"'), Effect.succeed),
);
export const noStoreResponse = (response: Parameters<typeof HttpServerResponse.setHeader>[0]) =>
  HttpServerResponse.setHeader(response, 'cache-control', 'no-store');
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  response.pipe(noStoreResponse, Effect.succeed),
);

const failGatewayProblem = <Failure extends GatewayContextProblem>(gatewayProblem: Failure) =>
  (Predicate.isTagged(gatewayProblem, 'GatewayAuthenticationRequiredProblem') ? bearerChallenge : Effect.void).pipe(
    Effect.andThen(Effect.fail(gatewayProblem)),
  );
const failApiKeyGatewayProblem = <Failure extends GatewayContextProblem>(gatewayProblem: Failure) =>
  (Predicate.isTagged(gatewayProblem, 'GatewayAuthenticationRequiredProblem') ? apiKeyChallenge : Effect.void).pipe(
    Effect.andThen(Effect.fail(gatewayProblem)),
  );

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
    : extendedProblemDetails(
        'GatewayUnavailableProblem',
        'Gateway assertion issuance is temporarily unavailable. Please retry.',
        503,
        'Gateway unavailable',
        'https://ontos.dev/problems/gateway-unavailable',
        { retryable: true as const },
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
  operation: 'composition' | 'module_target' | 'resource' | 'search',
  request: RequestWithHeaders,
  error: ReadCoreError,
) =>
  Effect.annotateLogs(
    Effect.logError('Shell governed read failed'),
    requestLogAnnotations(request, {
      failureReason: error.reason,
      failureTag: error._tag,
      operation,
    }),
  );

type ShellProblem =
  | ShellReloadRequiredProblem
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
    .handle('switchLegalEntity', ({ payload, request }) =>
      Effect.gen(function* switchLegalEntityHandler() {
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
      Effect.map((context) => context.principal),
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

const compositionGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'composition', (handlers) =>
  handlers
    .handle('shellComposition', ({ query, request }) =>
      Effect.gen(function* shellCompositionHandler() {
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
      Effect.gen(function* resolveModuleTargetHandler() {
        const session = yield* requireAuthenticatedShellContext(request.headers);
        const catalog = yield* captureShellRelease(payload.compositionRevision);
        const governedReads = yield* ShellGovernedReads;
        const correlationId = correlationFromRequest(request);
        const response = yield* governedReads
          .moduleTarget({
            ...payload,
            correlationId,
            principal: session.principal,
          })
          .pipe(
            Effect.provideService(CapturedShellCompositionCatalog, catalog),
            Effect.tapError((error) => logShellReadFailure('module_target', request, error)),
            Effect.catch((error) => pipe(error, shellReadProblem, failShellProblem)),
          );
        if (payload.documentLanguage === undefined) {
          return response;
        }
        const initialPage = yield* loadOwnerPage(catalog, response, payload.documentLanguage).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { credentials: 'omit', redirect: 'error' }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.catch((error) =>
            Effect.logWarning('Owner document unavailable', error._tag).pipe(
              Effect.andThen(failShellProblem(shellCapabilityUnavailableProblem())),
            ),
          ),
        );
        return yield* decodeResponse(ResolvedModuleTargetSchema, { ...response, initialPage }, shellInternalProblem);
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected module target defect', () =>
          failShellProblem(shellInternalProblem()),
        ),
      ),
    ),
).pipe(Layer.provide(FetchHttpClient.layer));

export type { ShellResourceGateways } from './modules/shell-resources.ts';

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

const keyIssuanceResponse = <Value extends object, Requirements>(
  effect: Effect.Effect<Value, IdentityLifecycleError, Requirements>,
) =>
  effect.pipe(
    Effect.tap(() => noStore),
    Effect.matchEffect({
      onFailure: (error) => pipe(error, identityProblem, failIdentityProblem),
      onSuccess: (response) => decodeResponse(ApiKeyIssueResponseSchema, response, shellInternalProblem),
    }),
  );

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
  const mutationContext = Effect.fn('shell.identity.mutationContext')(function* mutationContext(
    request: RequestWithHeaders,
    headers: RequestHeaders,
  ) {
    const resolved = yield* authenticated(request);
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
          const { context, service } = yield* mutationContext(request, headers);
          return yield* service
            .issue(
              withOptionalProperty(
                {
                  ...context,
                  managedPrincipalId: payload.principalId,
                },
                payload.name !== undefined,
                'name',
                payload.name,
                {
                  requestHeaders: requestHeaders(request.headers),
                },
              ),
            )
            .pipe(keyIssuanceResponse);
        }),
      ),
    )
    .handle('listManagedApiKeys', ({ payload, request }) =>
      safeIdentity(
        request,
        Effect.gen(function* listManagedApiKeysHandler() {
          const resolved = yield* authenticated(request);
          const runtime = yield* ReadRuntime;
          const keys = yield* ApiKeyService;
          const resolver = yield* PrincipalResolver;
          const result = yield* runtime
            .runRead({
              input: payload,
              principal: resolved.principal,
              registration: managedPrincipalsRead,
              transport: { correlationId: correlationFromRequest(request) },
            })
            .pipe(Effect.catch((error) => pipe(error, identityProblem, failIdentityProblem)));
          const items = yield* Effect.forEach(
            result.items,
            Effect.fn(function* loadManagedApiKey(item) {
              const authBindingId = item.authBindingId === undefined ? null : Option.getOrNull(item.authBindingId);
              if (authBindingId === null) {
                return withOptionalProperty(
                  { key: null, kind: item.kind, principalId: item.principalId, principalStatus: item.principalStatus },
                  item.displayName !== undefined,
                  'displayName',
                  item.displayName,
                  {},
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
                    withOptionalProperty(
                      {
                        key: withOptionalProperty(
                          withOptionalProperty(
                            {
                              authBindingId,
                              expiresAt: metadata.expiresAt,
                              name: metadata.name,
                              start: metadata.start,
                            },
                            item.bindingCreatedAt !== undefined,
                            'createdAt',
                            metadata.createdAt,
                            {},
                          ),
                          item.bindingStatus !== undefined,
                          'enabled',
                          metadata.enabled,
                          item.bindingStatus === undefined
                            ? {}
                            : { cleanupPending: metadata.enabled !== (bindingState.status === 'active') },
                        ),
                        kind: item.kind,
                        principalId: item.principalId,
                        principalStatus: item.principalStatus,
                      },
                      item.displayName !== undefined,
                      'displayName',
                      item.displayName,
                      {},
                    ),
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
          const { context, service } = yield* mutationContext(request, headers);
          const { principalId, ...statusPayload } = payload;
          const response = yield* service
            .setStatus({
              ...statusPayload,
              ...context,
              managedPrincipalId: principalId,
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
          const { context, service } = yield* mutationContext(request, headers);
          return yield* service
            .rotate(
              withOptionalProperty(
                {
                  ...context,
                  managedPrincipalId: payload.principalId,
                },
                payload.name !== undefined,
                'name',
                payload.name,
                {
                  oldAuthBindingId: payload.oldAuthBindingId,
                  reason: payload.reason,
                  requestHeaders: requestHeaders(request.headers),
                },
              ),
            )
            .pipe(keyIssuanceResponse);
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

/** Whether the active composition admits this running Shell release. */
const admitsThisShell = (composition: {
  readonly shell: { readonly deployment: { readonly appId: string; readonly buildMarker: string } };
}): boolean =>
  composition.shell.deployment.appId === ultramodernDeliveryUnit.appId &&
  composition.shell.deployment.buildMarker === ultramodernDeliveryUnit.buildMarker;

const requireGatewayRelease = Effect.fn('ShellGateway.requireRelease')(function* requireGatewayReleaseEffect(
  compositionRevision?: string,
) {
  const authority = yield* ShellInstalledModuleCatalog;
  const catalog = yield* authority.load.pipe(
    Effect.catchTags({
      InstalledModuleCatalogUnavailableError: () =>
        withShellGatewayReleaseDiagnostic(
          'catalog_unavailable',
          failGatewayProblem(gatewayAuthenticationUnavailableProblem()),
        ),
    }),
  );
  if (
    (compositionRevision !== undefined && compositionRevision !== catalog.composition.revision) ||
    !admitsThisShell(catalog.composition)
  ) {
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
          { reloadRequired: true as const },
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

const resolveApiKeyGatewayPrincipal = Effect.fn('ShellGateway.resolveApiKeyPrincipal')(function* resolveApiKeyPrincipal(
  rawKey: string | undefined,
  requestedLegalEntityId: string | undefined,
  request: RequestWithHeaders,
) {
  const keys = yield* ApiKeyService;
  const resolver = yield* PrincipalResolver;
  if (rawKey === undefined || rawKey.trim().length === 0) {
    return yield* failApiKeyGatewayProblem(gatewayAuthenticationRequiredProblem());
  }
  const verified = yield* keys
    .verify(rawKey)
    .pipe(Effect.catch((error) => failApiKeyGatewayProblem(apiKeyProviderGatewayProblem(error))));
  // A module credential acts only through the delegated endpoint, which names the subject it acts for.
  yield* admitIntegrationCredential(verified.providerKeyId).pipe(
    Effect.catchTag('GatewayDelegationError', (error) =>
      failApiKeyGatewayProblem(
        error.code === 'forbidden' ? gatewayForbiddenProblem() : gatewayAuthenticationUnavailableProblem(),
      ),
    ),
  );
  const identity = yield* resolver
    .resolveBetterAuthApiKey(verified.providerKeyId)
    .pipe(Effect.catch((error) => pipe(error, principalResolutionGatewayProblem, failApiKeyGatewayProblem)));
  yield* refuseStorefrontClientKey(identity);
  let legalEntityId: string | undefined;
  const apiKeyContextRef = `better-auth-api-key:${verified.providerKeyId}`;
  if (requestedLegalEntityId !== undefined) {
    const selected = yield* validateAuthorizedLegalEntity({
      legalEntityId: requestedLegalEntityId,
      scope: {
        authBindingId: identity.authBindingId,
        authContextRef: apiKeyContextRef,
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
        correlationId: correlationFromRequest(request),
        principalId: identity.principalId,
        tenantId: identity.tenantId,
      },
    }).pipe(
      Effect.catch((error) =>
        failApiKeyGatewayProblem(
          Predicate.isTagged(error, 'LegalEntitySelectionUnavailableError')
            ? gatewayAuthorizationUnavailableProblem()
            : gatewayForbiddenProblem(),
        ),
      ),
    );
    ({ legalEntityId } = selected);
  }
  const principal = withOptionalProperty(
    {
      authBindingId: identity.authBindingId,
      authContextRef: apiKeyContextRef,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key' as const,
      principalId: identity.principalId,
      tenantId: identity.tenantId,
    },
    legalEntityId !== undefined,
    'legalEntityId',
    legalEntityId,
    {},
  );
  return { principal, principalKind: identity.principalKind };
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
      request,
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

/** A refused delegation stays a refusal; a delegation that could not be asked is an unavailable dependency. */
const failSymmyDelegation = ({
  code,
}: {
  readonly code: string;
}): Effect.Effect<never, ReturnType<typeof gatewayForbiddenProblem> | typeof symmyUnavailableProblem> =>
  code === 'forbidden' ? Effect.fail(gatewayForbiddenProblem()) : failSymmyUnavailable('dependency_unavailable');

const acquireSymmyOwnerAssertion = Effect.fn('ShellGateway.acquireSymmyOwnerAssertion')(function* acquireSymmyOwner(
  rawKey: string,
  request: HttpServerRequest.HttpServerRequest,
  /** `route` names the Symmy endpoint being admitted, whose tenant-local workload is checked before decoding. */
  input: { readonly audience: string; readonly legalEntityId?: string; readonly route?: string },
  compositionRevision?: string,
  routeProof?: SymmyRouteScopeProof,
) {
  const identity = yield* resolveApiKeyGatewayPrincipal(
    rawKey,
    routeProof === undefined ? input.legalEntityId : undefined,
    request,
  );
  const { principalKind } = identity;
  if (principalKind !== 'integration') {
    return yield* Effect.fail(gatewayForbiddenProblem());
  }
  if (input.route !== undefined) {
    yield* requireSymmyRouteWorkload(identity.principal, input.route).pipe(
      Effect.catchTag('GatewayDelegationError', failSymmyDelegation),
    );
  }
  const revision = yield* requireGatewayRelease(compositionRevision).pipe(
    Effect.catchTags({
      GatewayReloadRequiredProblem: () => failSymmyUnavailable('release_unavailable'),
      GatewayUnavailableProblem: () => failSymmyUnavailable('release_unavailable'),
    }),
  );
  let assertion: Effect.Success<ReturnType<typeof issueGatewayContextAssertion>>;
  if (routeProof === undefined) {
    const issue =
      input.audience === 'symmy-integration'
        ? issueSymmyGatewayContextAssertion({
            compositionRevision: revision,
            principal: identity.principal,
            principalKind,
          })
        : issueGatewayContextAssertion({
            audience: input.audience,
            compositionRevision: revision,
            principal: identity.principal,
          });
    assertion = yield* issue.pipe(
      Effect.catchTag('GatewayIssuerError', ({ code, stage }) =>
        // The issuer's `audience` stage is its admission against the active release.
        failSymmyUnavailable(
          code === 'gateway_issuer_unavailable' && stage !== 'audience'
            ? 'dependency_unavailable'
            : 'release_unavailable',
        ),
      ),
    );
  } else {
    assertion = yield* issueSymmyRouteScopeAssertion(
      routeProof,
      withOptionalProperty(
        { audience: input.audience, principal: identity.principal },
        input.legalEntityId !== undefined,
        'legalEntityId',
        input.legalEntityId,
        {},
      ),
    ).pipe(Effect.catchTag('GatewayDelegationError', failSymmyDelegation));
  }
  return {
    apiBaseUrl: assertion.apiBaseUrl,
    assertion: Redacted.make(assertion.token),
    compositionRevision: assertion.compositionRevision,
  };
});

const acquireSymmyIngressRouteProof = Effect.fn('ShellGateway.acquireSymmyIngressRouteProof')(function* routeProof(
  rawKey: string,
  request: HttpServerRequest.HttpServerRequest,
  compositionRevision: string,
  routeRequest: typeof SymmyRouteContextRequestSchema.Encoded,
) {
  const { principal, principalKind } = yield* resolveApiKeyGatewayPrincipal(rawKey, undefined, request);
  if (principalKind !== 'integration') {
    return yield* Effect.fail(gatewayForbiddenProblem());
  }
  yield* requireGatewayRelease(compositionRevision).pipe(
    Effect.catchTags({
      GatewayReloadRequiredProblem: () => failSymmyUnavailable('release_unavailable'),
      GatewayUnavailableProblem: () => failSymmyUnavailable('release_unavailable'),
    }),
  );
  return yield* acquireSymmyRouteScopeProof({
    compositionRevision,
    principal,
    requestCorrelation: (yield* symmyCorrelationId(request, 'owner')) ?? 'missing',
    routeRequest,
  }).pipe(Effect.catchTag('GatewayDelegationError', failSymmyDelegation));
});

export const admitSymmyIngress = Effect.fn('ShellGateway.admitSymmyIngress')(function* admitSymmyIngressEffect(
  rawKey: string,
  request: HttpServerRequest.HttpServerRequest,
  endpoint: string,
) {
  const admission = yield* acquireSymmyOwnerAssertion(rawKey, request, {
    audience: 'symmy-integration',
    route: endpoint,
  });
  const context =
    yield* Effect.context<
      Effect.Services<ReturnType<typeof acquireSymmyOwnerAssertion> | ReturnType<typeof acquireSymmyIngressRouteProof>>
    >();
  let selectedRoute: typeof SymmyRouteContextRequestSchema.Encoded | undefined;
  const acquireRoute = Effect.fn('ShellGateway.acquireSymmyRouteAssertion')(function* acquireRouteAssertion(
    input: typeof SymmyRouteContextRequestSchema.Encoded,
  ) {
    const proof = yield* acquireSymmyIngressRouteProof(rawKey, request, admission.compositionRevision, input);
    const route = yield* readSymmyRouteScope(proof).pipe(
      Effect.catchTag('GatewayDelegationError', () => failSymmyUnavailable('dependency_unavailable')),
    );
    const target = withOptionalProperty(
      { audience: 'symmy-integration' },
      route.legalEntityId !== undefined,
      'legalEntityId',
      route.legalEntityId,
      {},
    );
    const assertion = yield* acquireSymmyOwnerAssertion(rawKey, request, target, admission.compositionRevision, proof);
    selectedRoute = { ...input };
    return { ...assertion, route };
  });
  const acquireOwner = Effect.fn('ShellGateway.acquireSymmyReadAssertion')(function* acquireOwnerAssertion(input: {
    readonly audience: string;
    readonly legalEntityId?: string;
  }) {
    if (input.audience === 'inventory' && selectedRoute?.routeKey !== 'inventoryStockBatch') {
      return yield* Effect.fail(gatewayForbiddenProblem());
    }
    if (input.legalEntityId === undefined && input.audience !== 'inventory') {
      return yield* acquireSymmyOwnerAssertion(rawKey, request, input, admission.compositionRevision);
    }
    if (selectedRoute === undefined) {
      return yield* Effect.fail(gatewayForbiddenProblem());
    }
    const proof = yield* acquireSymmyIngressRouteProof(rawKey, request, admission.compositionRevision, selectedRoute);
    return yield* acquireSymmyOwnerAssertion(rawKey, request, input, admission.compositionRevision, proof);
  });
  return {
    ...admission,
    acquireOwnerAssertion: (input: { readonly audience: string; readonly legalEntityId?: string }) =>
      acquireOwner(input).pipe(Effect.provide(context)),
    acquireRouteAssertion: (input: typeof SymmyRouteContextRequestSchema.Encoded) =>
      acquireRoute(input).pipe(Effect.provide(context)),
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
  const { principal, principalKind } = yield* resolveApiKeyGatewayPrincipal(
    Redacted.value(input.apiKey),
    undefined,
    request,
  ).pipe(Effect.catch((error) => paymentRouteRefused(paymentRouteRefusalOfGatewayProblem(error))));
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

/** The caller as a tenant-wide principal, for a company-free operation (a tenant's theme, a reserved upload's row). */
const withoutSelectedLegalEntity = ({ legalEntityId: _selected, ...tenantWide }: TrustedPrincipalContext) => tenantWide;

/** The session person as the assertion carries them by default: with the company they have selected. */
const selectedCompanyPrincipal = Effect.fn('ShellGateway.selectedCompanyPrincipal')(function* selectedCompany(
  authentication: AuthenticationService['Service'],
  legalEntityId: string | undefined,
  request: HttpServerRequest.HttpServerRequest,
) {
  const session = yield* authentication
    .resolveShellContext(requestHeaders(request.headers))
    .pipe(Effect.catch((error) => pipe(error, gatewayAuthenticationProblem, failGatewayProblem)));
  yield* forwardSetCookieHeaders(session.setCookieHeaders);
  if (session.state !== 'authenticated') {
    return yield* failGatewayProblem(gatewayAuthenticationRequiredProblem());
  }
  if (legalEntityId !== undefined && legalEntityId !== session.principal.legalEntityId) {
    return yield* failGatewayProblem(gatewayForbiddenProblem());
  }
  return session.principal;
});

/**
 * The session person in the Tenant context, for an Action the audience's own release declares company-free. The
 * declared scope decides, never the caller: any other Action is refused here, and the receiving Core runs only the
 * named Action under the resulting assertion (`tenantActionKey`), never another company-free operation. Who may run
 * the Action stays the owner's decision. The session is resolved in the Tenant context like every other Tenant-wide
 * Shell route: the company selection states belong to company assertions, so a person who has not selected a
 * company, or has none, still confirms. A support impersonation session is refused.
 */
const tenantActionPrincipal = Effect.fn('ShellGateway.tenantActionPrincipal')(function* tenantAction(
  authentication: AuthenticationService['Service'],
  payload: {
    readonly audience: string;
    readonly legalEntityId?: string | undefined;
    readonly tenantActionKey?: string | undefined;
  },
  request: HttpServerRequest.HttpServerRequest,
) {
  const session = yield* authentication
    .resolveTenantContext(requestHeaders(request.headers))
    .pipe(Effect.catch((error) => pipe(error, gatewayAuthenticationProblem, failGatewayProblem)));
  yield* forwardSetCookieHeaders(session.setCookieHeaders);
  if (session.state !== 'authenticated') {
    return yield* failGatewayProblem(gatewayAuthenticationRequiredProblem());
  }
  const catalog = yield* (yield* ShellInstalledModuleCatalog).load.pipe(
    Effect.catchTag('InstalledModuleCatalogUnavailableError', () =>
      failGatewayProblem(gatewayAuthenticationUnavailableProblem()),
    ),
  );
  const declared = catalog.contracts
    .find((contract) => contract.deployment.appId === payload.audience)
    ?.manifest.publicSurface.actions.find((action) => action.actionKey === payload.tenantActionKey);
  const principal =
    payload.tenantActionKey === undefined
      ? undefined
      : tenantActionAssertionPrincipal(session.principal, {
          declaredLegalEntityScope: declared?.legalEntityScope,
          legalEntityId: payload.legalEntityId,
          tenantActionKey: payload.tenantActionKey,
        });
  if (principal === undefined) {
    return yield* failGatewayProblem(gatewayForbiddenProblem());
  }
  return principal;
});

const gatewayContextGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'gatewayContext', (handlers) =>
  handlers
    .handle('issueGatewayContext', ({ payload, request }) =>
      Effect.gen(function* issueGatewayContextHandler() {
        yield* requireGatewayRelease(payload.compositionRevision);
        const authentication = yield* AuthenticationService;
        const principal =
          payload.tenantActionKey === undefined
            ? yield* selectedCompanyPrincipal(authentication, payload.legalEntityId, request)
            : yield* tenantActionPrincipal(authentication, payload, request);

        return yield* issueGatewayContextAssertion({
          audience: payload.audience,
          compositionRevision: payload.compositionRevision,
          principal,
        }).pipe(
          Effect.tapError((error) => logGatewayIssuerFailure('session', request, error)),
          Effect.catch((error) => pipe(error, gatewayIssuerProblem, failGatewayProblem)),
        );
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected Shell gateway assertion defect', () =>
          failGatewayProblem(gatewayInternalProblem()),
        ),
      ),
    )
    .handle('issueApiKeyGatewayContext', ({ headers, payload, request }) =>
      Effect.gen(function* issueApiKeyGatewayContextHandler() {
        yield* requireGatewayRelease(payload.compositionRevision);
        const { principal } = yield* resolveApiKeyGatewayPrincipal(
          headers['x-api-key'],
          payload.legalEntityId,
          request,
        );
        return yield* issueGatewayContextAssertion({
          audience: payload.audience,
          compositionRevision: payload.compositionRevision,
          principal,
        }).pipe(
          Effect.tapError((error) => logGatewayIssuerFailure('api_key', request, error)),
          Effect.catch((error) => pipe(error, gatewayIssuerProblem, failGatewayProblem)),
        );
      }).pipe(
        recoverUnexpectedDefect(request, 'Unexpected API-key gateway assertion defect', () =>
          failGatewayProblem(gatewayInternalProblem()),
        ),
      ),
    )
    .handle('issueDelegatedGatewayContext', ({ headers, payload, request }) =>
      // One mint resolves each key and asks each identity question once (`withAdmissionReads`).
      withAdmissionReads(
        Effect.gen(function* issueDelegatedGatewayContextHandler() {
          yield* requireGatewayRelease(payload.compositionRevision);
          const keys = yield* ApiKeyService;
          const rawKey = headers['x-api-key'];
          if (rawKey === undefined || rawKey.trim().length === 0) {
            return yield* failApiKeyGatewayProblem(gatewayAuthenticationRequiredProblem());
          }
          const verified = yield* keys
            .verify(rawKey)
            .pipe(Effect.catch((error) => failApiKeyGatewayProblem(apiKeyProviderGatewayProblem(error))));
          yield* refuseStorefrontClientCaller(verified.providerKeyId);
          const delegationNamespaceRegistry = yield* delegationNamespaceRegistryEffect.pipe(
            Effect.catchTag('GatewayDelegationError', () =>
              failApiKeyGatewayProblem(gatewayAuthenticationUnavailableProblem()),
            ),
          );
          const requestCorrelation = correlationFromRequest(request);
          const storefrontSearchRead = storefrontSearchReadOf(request);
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
                Match.value(error.code).pipe(
                  Match.when('authentication_required', () =>
                    failApiKeyGatewayProblem(gatewayAuthenticationRequiredProblem()),
                  ),
                  Match.when('forbidden', () => failApiKeyGatewayProblem(gatewayForbiddenProblem())),
                  Match.when('unavailable', () => failApiKeyGatewayProblem(gatewayAuthenticationUnavailableProblem())),
                  Match.when('reload_required', () =>
                    failApiKeyGatewayProblem(
                      extendedProblemDetails(
                        'GatewayReloadRequiredProblem',
                        'The document release is no longer admitted. Reload to continue.',
                        409,
                        'Reload required',
                        'https://ontos.dev/problems/gateway-reload-required',
                        { reloadRequired: true as const },
                      ),
                    ),
                  ),
                  Match.exhaustive,
                ),
              GatewayIssuerError: (error) => pipe(error, gatewayIssuerProblem, failApiKeyGatewayProblem),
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
 * The five enforcement ports this composition reads its authority through (CUTOVER-PLAN §3.1).
 * They stay in the output on purpose: the Action and Read runtimes bind the same gate through
 * `bindLiveAccessGate`, so one composition builds them once and shares them.
 */
const accessEnforcementPortsLive = AccessEnforcementPortsLive.pipe(
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(shellCorePersistenceLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(ShellCryptoLive),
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
const principalResolverLive = PrincipalResolverLive({
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
}).pipe(Layer.provide(corePersistenceLive));
const legalEntityContextLive = LegalEntityContextLive.pipe(Layer.provide(corePersistenceLive));
const tenantModuleStateServiceLive = TenantModuleStateServiceLive.pipe(Layer.provide(corePersistenceLive));
const authenticationDependenciesLive = Layer.mergeAll(
  authPersistenceLive,
  defaultContextAccessLive,
  legalEntityContextLive,
  principalResolverLive,
);
const authenticationServiceLive = AuthenticationServiceLive.pipe(Layer.provide(authenticationDependenciesLive));
const apiKeyServiceLive = ApiKeyServiceLive.pipe(Layer.provide(authPersistenceLive));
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
  // Session HEAD checks availability and size. Only the document approval must also prove object identity.
  if (input.statOnly === true || input.request.method === 'HEAD') {
    yield* checkConfirmedBytes(offered.value, input.statOnly === true ? 'document' : 'session').pipe(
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
    const bindings = yield* loadGatewayModuleCredentialBindings.pipe(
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
    const binding = bindings.find((candidate) => candidate.providerKeyId === verified.providerKeyId);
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
  response.pipe(HttpServerResponse.setHeaders(uploadResponseHeaders), Effect.succeed),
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
const coreHostedOperationsGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'coreHostedOperations', (handlers) =>
  handlers.handle(
    'assetCurrent',
    makeGovernedReadHttpHandler({
      audience: SHELL_HOST_APP_ID,
      authenticatePrincipal: authenticateHostedOperation(assetCurrentRead),
      problems: hostedOperationProblems,
      registration: assetCurrentRead,
    }),
  ),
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
 * The per-tenant restore hold (`CORE_MEDIA_RESTORE_HOLD`, #1792): a held tenant's bytes are withheld at the download,
 * the byte hop and Current. It cannot fail to boot: a key that cannot be read exactly holds every tenant.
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
 * routes digesting bytes (download, byte PUT, confirm) read, and the restore hold.
 */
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
 * field. Both a prior commit and an unresolved attempt leave the download aborted. Check the invocation and audit
 * before retrying. Only a fresh authorized read that proves corruption again can retry an unresolved finding.
 */
const coreMediaIntegrityRecorderLive = Layer.effect(
  MediaIntegrityRecorder,
  Effect.gen(function* makeCoreMediaIntegrityRecorder() {
    const actions = yield* ActionRuntime;
    const resolver = yield* SystemPrincipalContextResolver;
    return {
      record: (finding, mediaAssetRef) => {
        const request = integrityRecordRequest(finding, mediaAssetRef);
        const ref = mediaRecoveryRef(finding.storageKey);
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
            Effect.catchTag('ActionAlreadyCommitted', () =>
              logMediaRecovery({ category: 'already_committed', operation: 'integrity', ref }),
            ),
            Effect.matchEffect({
              onFailure: (error) =>
                logMediaRecovery({ category: 'unresolved', operation: 'integrity', ref }).pipe(
                  Effect.andThen(Effect.logWarning('core.media.integrity.unrecorded')),
                  Effect.annotateLogs({ failure: error._tag, ref }),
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
/** Adds nothing: the byte route reads its caller from the process configuration. */
const processConfigurationLive = Layer.effectDiscard(Effect.void);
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

const localObservabilityLive = Layer.mergeAll(
  Layer.succeed(HttpMiddleware.TracerDisabledWhen, isTelemetryRequest),
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernDeliveryUnit.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);

/** A scoped Fetch edge for generated owner clients that uses the normal owner release transport. */
/** The in-process Fetch program that relays generated owner clients through one owner release forwarder. */
const ownerReleaseFetch = Effect.fn('ShellGateway.ownerReleaseFetch')(function* ownerReleaseFetch<Failure>(
  forward: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Effect.Effect<Response, Failure, ActiveApplicationCompositionService>,
) {
  const authority = yield* ActiveApplicationCompositionService;
  const nativeFetch = yield* FetchHttpClient.Fetch;
  const memoMap = yield* relayMemoMap;
  const relayRuntime = yield* Effect.acquireRelease(
    Effect.sync(() =>
      ManagedRuntime.make(
        Layer.mergeAll(
          Layer.succeed(ActiveApplicationCompositionService, authority),
          Layer.succeed(FetchHttpClient.Fetch, nativeFetch),
          runtimeObservabilityLive,
        ),
        { memoMap },
      ),
    ),
    (runtime) => runtime.disposeEffect,
  );
  return flow(withRelayParent(forward), relayRuntime.runPromise);
});
/** The scoped Fetch edge for generated Symmy clients. */
const symmyOwnerReleaseFetchLive = Layer.effect(FetchHttpClient.Fetch, ownerReleaseFetch(forwardSymmyOwnerRelease));
/** The scoped Fetch edge for the generated Storefront Registry clients: the client's binding. */
const storefrontRegistryReleaseFetchLive = Layer.effect(
  FetchHttpClient.Fetch,
  ownerReleaseFetch(forwardStorefrontRegistryRelease),
);
/** The scoped Fetch edge for the generated Payment route Read, capture and recovery clients. */
const paymentOwnerReleaseFetchLive = Layer.effect(FetchHttpClient.Fetch, ownerReleaseFetch(forwardPaymentOwnerRelease));

/** The scoped Fetch edge of the relay that runs an approved command at its owner. */
const approvalExecutionReleaseFetchLive = Layer.effect(
  FetchHttpClient.Fetch,
  ownerReleaseFetch(forwardApprovalExecutionRelease),
);
const approverUnavailable = (reason: string) => ApprovalPortUnavailableSchema.make({ reason });

/**
 * The approving person's own session, turned into the assertion their approved command runs under, and the
 * release transport that carries it. It is asserted in the tenant context: the one Action the relay runs
 * refuses a selected company.
 */
const approvedOwnerCallsLive = Layer.effect(
  ApprovedOwnerCalls,
  Effect.gen(function* configureApprovedOwnerCalls() {
    const context = yield* Effect.context<
      AccessDecisionGate | AuthenticationService | GatewayIssuer | ShellInstalledModuleCatalog
    >();
    const relayFetch = yield* FetchHttpClient.Fetch;
    const assertionFor = Effect.fn('ApprovedOwnerCalls.issue')(function* issueApproverAssertion(input: {
      readonly audience: string;
      readonly headers: Headers;
    }) {
      const authentication = yield* AuthenticationService;
      const session = yield* authentication.resolveTenantContext(input.headers);
      if (session.state !== 'authenticated') {
        return yield* Effect.fail(approverUnavailable('the approving person has no authenticated session'));
      }
      const catalog = yield* (yield* ShellInstalledModuleCatalog).load;
      if (!admitsThisShell(catalog.composition)) {
        return yield* Effect.fail(approverUnavailable('this Shell release is no longer admitted'));
      }
      const { legalEntityId: _selectedCompany, ...principal } = session.principal;
      const issued = yield* issueGatewayContextAssertion({
        audience: input.audience,
        compositionRevision: catalog.composition.revision,
        principal,
      });
      return {
        apiBaseUrl: issued.apiBaseUrl,
        assertion: Redacted.make(issued.token),
        compositionRevision: issued.compositionRevision,
      };
    });
    return {
      issue: (input) =>
        assertionFor(input).pipe(
          Effect.tapError((failure) => Effect.logWarning('No assertion for an approved execution', failure)),
          Effect.mapError((failure) =>
            approverUnavailable(`the approving person cannot be asserted to the owner: ${failure._tag}`),
          ),
          Effect.provide(context),
        ),
      send: (call) => call.pipe(Effect.provideService(FetchHttpClient.Fetch, relayFetch)),
    };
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
);
type ShellGatewayIssuerLayer = Layer.Layer<GatewayIssuer, Layer.Error<typeof approvedGatewayIssuerLive>>;

const defaultScopedModuleStateFactory: ShellScopedModuleStateFactory = (transaction) =>
  makeTenantModuleStateService({ executor: transaction });

type ShellAuthenticationApiRuntimeArguments = readonly [
  authenticationLayer: ShellAuthenticationLayer,
  issuerLayer: ShellGatewayIssuerLayer,
  moduleStateLayer?: ShellModuleStateLayer,
  loadInstalledModuleCatalog?: Effect.Effect<ShellInstalledCatalog, InstalledModuleCatalogUnavailableError>,
  enableInstalledOutboxMatcher?: boolean,
  contextAccessLayer?: Layer.Layer<ContextAccess, Layer.Error<typeof defaultContextAccessLive>>,
  resourceGateways?: ShellResourceGateways,
  scopedModuleStateFactory?: ShellScopedModuleStateFactory,
  externalIdentityDeploymentLayer?: ExternalIdentityDeploymentLayer,
  /** The access gate this composition asks; a suite supplies a scripted one (never a production default). */
  accessDecisionLayer?: ShellAccessDecisionLayer,
  shellReadAuthority?: ActiveApplicationCompositionServiceContract,
  runtimeDatabase?: DatabaseConnectionPair,
  /** What the byte route reads its callers' credential bindings from; a suite supplies its own configuration. */
  moduleCredentialLayer?: Layer.Layer<never>,
];

export const makeShellAuthenticationApiRuntime = (
  ...args: ShellAuthenticationApiRuntimeArguments
): EffectBffDefinition<typeof ShellAuthenticationApi> & EffectBffRuntime<typeof ShellAuthenticationApi> => {
  const [
    authenticationLayer,
    issuerLayer,
    moduleStateLayer,
    loadInstalledModuleCatalog,
    enableInstalledOutboxMatcher,
    contextAccessLayer = defaultContextAccessLive,
    resourceGateways,
    scopedModuleStateFactory = defaultScopedModuleStateFactory,
    externalIdentityDeploymentLayer = ExternalIdentityNotInstalledLive,
    accessDecisionLayer,
    shellReadAuthority,
    runtimeDatabase,
    moduleCredentialLayer = processConfigurationLive,
  ] = args;
  const runtimeCorePersistenceLive =
    runtimeDatabase === undefined
      ? corePersistenceLive
      : shellCorePersistenceLive.pipe(Layer.provide(Layer.succeed(DatabaseConfig, runtimeDatabase.runtime)));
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
        );
  const accessEnforcementLive = Layer.mergeAll(
    accessDecisionLayer ??
      (runtimeDatabase === undefined
        ? defaultAccessDecisionLive
        : AccessDecisionLive.pipe(Layer.provide(accessEnforcementPortsForRuntimeLive))),
    accessEnforcementPortsForRuntimeLive,
  );
  const shellReadAuthorityLayer = shellReadAuthorityLayerFor(shellReadAuthority);
  const moduleCatalogLayer =
    loadInstalledModuleCatalog === undefined
      ? approvedModuleCatalogLive
      : Layer.succeed(ShellInstalledModuleCatalog, {
          load: loadInstalledModuleCatalog,
        });
  const moduleStateGateLayer = ModuleStateGateLive.pipe(Layer.provide(selectedModuleStateLayer));
  const moduleEntrypointGatewayLayer = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLayer));
  const operationalScopeResolverLayer = OperationalScopeResolverLive.pipe(
    Layer.provide(Layer.mergeAll(runtimeCorePersistenceLive, contextAccessLayer, accessEnforcementLive)),
  );
  const sharedOperationLayers = Layer.mergeAll(
    runtimeCorePersistenceLive,
    contextAccessLayer,
    moduleStateGateLayer,
    moduleEntrypointGatewayLayer,
    operationalScopeResolverLayer,
  );
  const sessionSubjectLayer = Layer.unwrap(SessionSubjectInstallation.pipe(Effect.map(({ layer }) => layer))).pipe(
    Layer.provide(
      Layer.mergeAll(
        externalIdentityDeploymentLayer,
        issuerLayer,
        moduleCatalogLayer,
        externalIdentityWorkloadAuthorizationLive,
      ),
    ),
  );
  const readRuntimeLayer = ReadRuntimeLive.pipe(
    Layer.provide(Layer.mergeAll(sharedOperationLayers, accessEnforcementLive, sessionSubjectLayer)),
  );
  const installedModuleCatalogServiceLayer = InstalledModuleCatalogServiceLive.pipe(
    Layer.provide(activeApplicationCompositionLive),
  );
  const actionRuntimeLayer = makeActionRuntimeLive(ultramodernDeliveryUnit).pipe(
    Layer.provide(
      Layer.mergeAll(
        sharedOperationLayers,
        activeApplicationCompositionLive,
        installedModuleCatalogServiceLayer,
        ActionRepositoryLive,
        ActionPermissionLive,
        accessEnforcementLive,
      ),
    ),
  );
  const identityLifecycleLayer = IdentityLifecycleLive.pipe(
    Layer.provide(Layer.mergeAll(actionRuntimeLayer, runtimeApiKeyServiceLive, runtimePrincipalResolverLive)),
  );
  // OntOS Search reads the tenant's staff corpus in-process over the Shell's Core pool; an owner-checked
  // unit's owner visibility function runs inside Core's page statement, so no owner is called.
  const ontosSearchFactoryLayer = OntosSearchFactoryLive.pipe(
    Layer.provide(OntosSearchCorpusLive),
    Layer.provide(runtimeCorePersistenceLive),
  );
  const shellGovernedReadsLayer = Layer.unwrap(
    Effect.gen(function* composeShellGovernedReads() {
      const gatewayIssuer = yield* GatewayIssuer;
      const gateways = resourceGateways ?? { resource: yield* OwnerResourceGateway };
      const issueProviderAssertion = ({
        appId,
        compositionRevision,
        context,
      }: {
        readonly appId: string;
        readonly compositionRevision: string;
        readonly context: ShellResourceContext;
      }) =>
        gatewayIssuer
          .issue({
            audience: appId,
            compositionRevision,
            principal: Struct.pick(context, [
              'authBindingId',
              'authContextRef',
              'authenticationNamespaceId',
              'authMethod',
              'impersonatedByPrincipalId',
              'legalEntityId',
              'principalId',
              'tenantId',
              'trustedStorefrontId',
              'trustedStorefrontResourceId',
            ]),
          })
          .pipe(Effect.catchTag('GatewayIssuerError', () => Effect.fail(new ShellProviderUnavailableError())));
      const providerAssertionIssuer = {
        issueAssertion: (input: Parameters<typeof issueProviderAssertion>[0]) =>
          issueProviderAssertion(input).pipe(
            Effect.map(({ apiBaseUrl, token }) => ({ apiBaseUrl, authorization: Redacted.make(`Bearer ${token}`) })),
          ),
      };
      const definitionsLayer = createShellGovernedReadDefinitionsLayer(
        gateways,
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
  ).pipe(
    Layer.provide(Layer.mergeAll(issuerLayer, OwnerResourceGatewayLive.pipe(Layer.provide(shellReadAuthorityLayer)))),
    Layer.provide(
      Layer.mergeAll(
        sharedOperationLayers,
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
  const outboxMatcherLayer =
    enableInstalledOutboxMatcher === true
      ? InstalledOutboxMatcherLive.pipe(
          Layer.provide(
            OutboxRuntimeLive.pipe(Layer.provide(OutboxRepositoryLive), Layer.provide(runtimeCorePersistenceLive)),
          ),
        )
      : Layer.empty;
  const accessAdminStoresLive = Layer.mergeAll(
    AccessChangesStoreLive,
    AccessMembershipStoreLive,
    AccessPeopleDirectoryLive,
    AccessPeopleStoreLive,
    AccessTeamStoreLive,
    AccessWriteJournalStoreLive,
    TenantIntentLoaderLive,
  ).pipe(Layer.provide(runtimeCorePersistenceLive));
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
  // Approve, reject and withdraw run over Core's live inbox. Execution never does: the closed relay asks
  // the owner to run the command Core froze, under the approver's own assertion. This process registers no
  // owner Action that governs an amount, so a command whose published declaration names one answers
  // "unavailable".
  const accessAdminApprovalsLive = AccessApprovalsLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        accessApprovalActionsLayer([]),
        AccessApprovalsInboxLive.pipe(
          Layer.provide(ApprovalStoreLive),
          Layer.provide(FrozenCommandsLive),
          Layer.provide(Layer.mergeAll(accessAdminStoresLive, runtimeCorePersistenceLive, ShellCryptoLive)),
        ),
        accessAdminCommandsLive,
        accessAdminStoresLive,
      ),
    ),
  );
  const approvalExecutionLive = ApprovalExecutionRelayLive.pipe(
    Layer.provide(
      approvedOwnerCallsLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            accessEnforcementLive,
            authenticationLayer,
            issuerLayer,
            moduleCatalogLayer,
            approvalExecutionReleaseFetchLive.pipe(Layer.provide(shellReadAuthorityLayer)),
          ),
        ),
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
    AccessPeopleBffLive,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        accessAdminStoresLive,
        accessAdminProjectionWriterLive,
        accessAdminCommandsLive,
        accessAdminPeopleCommandsLive,
        accessAdminApprovalsLive,
        approvalExecutionLive,
        AccessChangesWritesProvenLive,
        AccessPeopleWritesClosedLive,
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
  ).pipe(Layer.provide(accessAdminBffsLive));
  const delegationScopeResolverLayer = OperationalScopeResolverLive.pipe(
    Layer.provide(Layer.mergeAll(runtimeCorePersistenceLive, contextAccessLayer, accessEnforcementLive)),
  );
  const delegationLedgerLayer = GatewayDelegationExchangeLedgerLive.pipe(Layer.provide(runtimeAuthPersistenceLive));
  const originatorEvidenceLayer = GatewayOriginatorEvidenceLive.pipe(
    Layer.provide(Layer.mergeAll(runtimeCorePersistenceLive, runtimeAuthPersistenceLive)),
  );
  const documentDownloadHandlersLive = coreMediaDocumentDownloadHandlersLive.pipe(Layer.provide(moduleCredentialLayer));
  const moduleIngestHandlersLive = coreMediaModuleIngestHandlersLive.pipe(Layer.provide(moduleCredentialLayer));
  // The Core operations this host serves to modules: the object store, the verifier of the Shell-audience assertion,
  // its single-use redemption in the Shell's own private store, and the approved release it is checked against.
  const coreHostedOperationsHandlersLive = coreHostedOperationsGroupLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        coreMediaObjectStorageLive,
        GatewayPrincipalVerifierLive,
        ShellGatewayAssertionRedemptionLive.pipe(Layer.provide(runtimeAuthPersistenceLive)),
        shellReadAuthorityLayer,
        moduleCatalogLayer,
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
    runtimeCorePersistenceLive,
    delegationScopeResolverLayer,
    delegationLedgerLayer,
    originatorEvidenceLayer,
    GatewayDelegationVerificationLive,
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
    issuerLayer,
    selectedModuleStateLayer,
    moduleCatalogLayer,
    contextAccessLayer,
    accessEnforcementLive,
    shellGovernedReadsLayer,
    readRuntimeLayer,
    externalIdentityWorkloadAuthorizationLive,
    externalIdentityDeploymentLayer,
  ).pipe(Layer.provideMerge(ShellCryptoLive));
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
  ).pipe(Layer.provide(moduleCredentialLayer));
  const apiHandlersLive = Layer.mergeAll(
    authenticationGroupLive,
    identityGroupLive,
    tenantGroupLive,
    legalEntityGroupLive,
    compositionGroupLive,
    resourcesGroupLive,
    gatewayContextGroupLive,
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
    Layer.provide(TelemetryTransportLive),
    Layer.provide(outboxMatcherLayer),
    Layer.provide(handlerDependenciesLive),
    Layer.provide(compositionSourceLive),
    Layer.orDie,
    Layer.provide(runtimeObservabilityLive),
  );

  return assembleEffectBffRuntime({
    api: ShellAuthenticationApi,
    handlers: apiHandlersLive,
    transport: Layer.mergeAll(
      ModuleApiTransportLive.pipe(Layer.provide(activeApplicationCompositionLive)),
      SymmyIngressTransportLive.pipe(Layer.provide(SymmyHostMountLive)),
      PaymentGatewayRelayTransportLive.pipe(Layer.provide(PaymentGatewayHostMountLive)),
    ).pipe(Layer.provide(requestTelemetryMiddleware), Layer.provideMerge(runtimeObservabilityLive)),
  });
};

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
  CommerceExternalIdentityContextAccessLive,
  undefined,
  defaultScopedModuleStateFactory,
  CommerceExternalIdentityDeploymentLive,
] as const);

const apiRuntime = makeShellAuthenticationApiRuntime(...shellProductionRuntimeArguments);

export default apiRuntime;
