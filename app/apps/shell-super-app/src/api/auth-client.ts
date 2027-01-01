import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import type {
  HttpApi,
  HttpApiClient,
  HttpApiGroup,
  HttpClientError,
  Schema,
} from '@modern-js/bff-effect/effect-client';
import type {
  MediaDisposalRequestBodySchema,
  RequestAssetDisposalResult,
} from '@app/core-runtime/media/disposal-contract';
import { Context } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { ShellAuthenticationApi, shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { moduleTargetSourceHeader, moduleTargetSourcePathHeader } from '../../shared/module-target-diagnostics.ts';
import type { ModuleTargetSource } from '../../shared/module-target-diagnostics.ts';
import type { DocumentGatewayContextsRequest } from '../../shared/document-gateway-api.ts';
import { AccessAdministrationApi } from '../../shared/access-admin-api.ts';
import { announceTenantThemeChange } from './tenant-theme-events.ts';
import type {
  AccessAdminProblem,
  AccessApproval,
  AccessPeopleMutationResponse,
  CreateAccessRolePayload,
  DecideAccessApprovalPayload,
  DecideAccessChangesPayload,
  DecideAccessChangesResponse,
  ExecuteAccessApprovalPayload,
  ExplainAccessPayload,
  ExplainAccessResponse,
  GetAccessRolePayload,
  GetAccessRoleResponse,
  ListAccessApprovalsPayload,
  ListAccessApprovalsResponse,
  ListAccessAssignmentsPayload,
  ListAccessAssignmentsResponse,
  ListAccessChangesPayload,
  ListAccessChangesResponse,
  ListAccessPagesResponse,
  ListAccessPeoplePayload,
  ListAccessPeopleOptionsResponse,
  ListAccessPeopleResponse,
  ListAccessRolesPayload,
  ListAccessRolesResponse,
  ListAccessRoleTemplatesPayload,
  ListAccessRoleTemplatesResponse,
  PreviewAccessChangesPayload,
  PreviewAccessChangesResponse,
  AccessRoleEditPayload,
  PreviewAccessRoleEditResponse,
  SaveAccessRoleEditPayload,
  SaveAccessRoleEditResponse,
  AssignAccessRolePayload,
  RevokeAccessAssignmentPayload,
  CreateAccessDelegationPayload,
  RevokeAccessDelegationPayload,
  SetAccessTeamMembershipPayload,
  TransferAccessOwnershipPayload,
  AdmitAccessMemberPayload,
  EndAccessMembershipPayload,
} from '../../shared/access-admin-api.ts';
// @ontos-codesmith-core-read-client-imports:start

// @ontos-core-read legal-entity-detail
import type {
  LegalEntityDetailRequest,
  LegalEntityDetailResponse,
} from '../../shared/core-reads/legal-entity-detail.ts';

// @ontos-core-read asset-metadata
import type { AssetMetadataRequest, AssetMetadataResponse } from '../../shared/core-reads/asset-metadata.ts';

// @ontos-core-read tenant-theme
import type { TenantThemeRequest, TenantThemeResponse } from '../../shared/core-reads/tenant-theme.ts';
// @ontos-codesmith-core-read-client-imports:end

// @ontos-codesmith-core-action-client-imports:start

// @ontos-core-action rename-display-filename
import { encodeRenameDisplayFilenamePayload } from '../../shared/core-actions/rename-display-filename.ts';
import type {
  RenameDisplayFilenamePayload,
  RenameDisplayFilenameResult,
} from '../../shared/core-actions/rename-display-filename.ts';

// @ontos-core-action confirm-asset
import { encodeConfirmAssetPayload } from '../../shared/core-actions/confirm-asset.ts';
import type { ConfirmAssetPayload, ConfirmAssetResult } from '../../shared/core-actions/confirm-asset.ts';

// @ontos-core-action upload-asset
import { encodeUploadAssetPayload } from '../../shared/core-actions/upload-asset.ts';
import type { UploadAssetPayload, UploadAssetResult } from '../../shared/core-actions/upload-asset.ts';

// @ontos-core-action save-tenant-theme
import { encodeSaveTenantThemePayload } from '../../shared/core-actions/save-tenant-theme.ts';
import type { SaveTenantThemePayload, SaveTenantThemeResult } from '../../shared/core-actions/save-tenant-theme.ts';

// @ontos-core-action attach-tenant-theme
import { encodeAttachTenantThemePayload } from '../../shared/core-actions/attach-tenant-theme.ts';
import type { AttachTenantThemePayload } from '../../shared/core-actions/attach-tenant-theme.ts';

// @ontos-core-action change-document-link
import { encodeChangeDocumentLinkPayload } from '../../shared/core-actions/change-document-link.ts';
import type {
  ChangeDocumentLinkPayload,
  ChangeDocumentLinkResult,
} from '../../shared/core-actions/change-document-link.ts';

// @ontos-core-action grant-public-use
import { encodeGrantPublicUsePayload } from '../../shared/core-actions/grant-public-use.ts';
import type { GrantPublicUsePayload, GrantPublicUseResult } from '../../shared/core-actions/grant-public-use.ts';

// @ontos-core-action revoke-public-use
import { encodeRevokePublicUsePayload } from '../../shared/core-actions/revoke-public-use.ts';
import type { RevokePublicUsePayload, RevokePublicUseResult } from '../../shared/core-actions/revoke-public-use.ts';
// @ontos-codesmith-core-action-client-imports:end
import type {
  AvailableLegalEntitiesResponse,
  AvailableTenantsResponse,
  LegalEntityAccessForbiddenProblem,
  MediaAttachmentResponse,
  SwitchLegalEntityPayload,
  SwitchLegalEntityResponse,
  SwitchTenantPayload,
  SwitchTenantResponse,
  SwitchToTenantContextResponse,
  TenantAccessForbiddenProblem,
  TenantAuthenticationRequiredProblem,
  TenantCapabilityUnavailableProblem,
  TenantInternalProblem,
  CurrentSession,
  AuthenticationInternalProblem,
  AuthenticationUnavailableProblem,
  InvalidCredentialsProblem,
  OntosIdentityForbiddenProblem,
  SignInPayload,
  SignInResponse,
  SignOutResponse,
  ResolveModuleTargetPayload,
  ResolveModuleTargetsPayload,
  ResolvedModuleTarget,
  ResolvedModuleTargets,
  ShellAuthenticationRequiredProblem,
  ShellCapabilityUnavailableProblem,
  ShellComposition,
  ShellCompositionRequest,
  ShellDocumentContext,
  ShellDocumentContextRequest,
  ShellReloadRequiredProblem,
  ShellInternalProblem,
  ShellRateLimitedProblem,
  IdentityProblem,
  ShellContentErasedProblem,
  ApiKeyIssueResponse,
  ManagedApiKeyIssueResponse,
  ApiKeyLifecycleResponse,
  ChangePrincipalStatusPayload,
  CreateNonHumanPrincipalPayload,
  IdentityListPayload,
  IssueApiKeyPayload,
  IssueManagedApiKeyPayload,
  RegisterIntegrationWorkloadsPayload,
  RegisterIntegrationWorkloadsResponse,
  ChangeSystemWorkloadEnrollmentPayload,
  SystemWorkloadEnrollmentResponse,
  ManagedApiKeyListPayload,
  ManagedApiKeyListResponse,
  PrincipalMutationResponse,
  RotateApiKeyPayload,
  RotateManagedApiKeyPayload,
  SelfApiKeyListResponse,
  SetApiKeyStatusPayload,
  SetManagedApiKeyStatusPayload,
  StartSupportImpersonationPayload,
  SupportImpersonationResponse,
  ShellPolicyConflictProblem,
  ShellPolicyUnprocessableProblem,
  ShellSearchRestartRequiredProblem,
  ShellSelectionRequiredProblem,
  ShellTargetForbiddenProblem,
  ShellTargetNotFoundProblem,
  ShellResourceRequest,
  ShellResourceResponse,
  OntosSearchReadInput,
  OntosSearchResponse,
  OntosSearchSuggestionsReadInput,
  OntosSearchSuggestionsResponse,
} from '../../shared/browser-api.ts';
import type { PeopleList, PeopleListRequest } from '../../shared/people-api.ts';

export { issueGatewayContext } from '@app/shared-contracts';
export type {
  GatewayContextClientError,
  GatewayContextClientOptions,
  GatewayContextRequest,
  GatewayContextResponse,
} from '@app/shared-contracts';

type ShellAuthenticationApiGroups =
  typeof ShellAuthenticationApi extends HttpApi.HttpApi<infer _ApiId, infer Groups> ? Groups : never;

export type ShellAuthenticationClient = HttpApiClient.Client<
  Extract<ShellAuthenticationApiGroups, HttpApiGroup.Constraint>
>;

export interface ShellAuthenticationClientOptions {
  readonly baseUrl?: string | URL;
  /** Server rendering only: the headers that describe the visitor's client, for the audit rows of these reads. */
  readonly clientHeaders?: Readonly<Record<string, string>>;
  readonly cookie?: string;
  readonly locale?: string;
  readonly targetSource?: ModuleTargetSource;
  readonly targetSourcePath?: string | undefined;
}

export type ShellAuthenticationClientError =
  | InvalidCredentialsProblem
  | OntosIdentityForbiddenProblem
  | AuthenticationUnavailableProblem
  | AuthenticationInternalProblem
  | HttpClientError.HttpClientError
  | Schema.SchemaError;

export type ShellAuthenticationClientEffect<Success> = Effect.Effect<Success, ShellAuthenticationClientError>;
export type SignInClientError = ShellAuthenticationClientError | ShellRateLimitedProblem;

export type AvailableTenantsClientError =
  | TenantAuthenticationRequiredProblem
  | TenantCapabilityUnavailableProblem
  | TenantInternalProblem
  | HttpClientError.HttpClientError
  | Schema.SchemaError;

export type SwitchTenantClientError = AvailableTenantsClientError | TenantAccessForbiddenProblem;

export type AvailableTenantsClientEffect = Effect.Effect<AvailableTenantsResponse, AvailableTenantsClientError>;

export type SwitchTenantClientEffect = Effect.Effect<SwitchTenantResponse, SwitchTenantClientError>;

export type AvailableLegalEntitiesClientEffect = Effect.Effect<
  AvailableLegalEntitiesResponse,
  AvailableTenantsClientError
>;

export type SwitchLegalEntityClientError = AvailableTenantsClientError | LegalEntityAccessForbiddenProblem;

export type SwitchLegalEntityClientEffect = Effect.Effect<SwitchLegalEntityResponse, SwitchLegalEntityClientError>;

export type ShellCompositionClientError =
  | ShellReloadRequiredProblem
  | HttpClientError.HttpClientError
  | Schema.SchemaError
  | IdentityProblem
  | ShellAuthenticationRequiredProblem
  | ShellCapabilityUnavailableProblem
  | ShellInternalProblem;

export type ShellTargetClientError =
  | ShellCompositionClientError
  | ShellSelectionRequiredProblem
  | ShellTargetForbiddenProblem
  | ShellTargetNotFoundProblem;

export type ShellSearchClientError =
  | ShellCompositionClientError
  | ShellPolicyConflictProblem
  | ShellPolicyUnprocessableProblem
  | ShellSearchRestartRequiredProblem
  | ShellSelectionRequiredProblem
  | ShellTargetForbiddenProblem;
export type ShellSearchSuggestionsClientError = Exclude<ShellSearchClientError, ShellSearchRestartRequiredProblem>;
export type ShellResourceClientError = ShellTargetClientError;

export type IdentityClientError = IdentityProblem | HttpClientError.HttpClientError | Schema.SchemaError;
/** An Action that writes against a Media Asset may also answer that its content was disposed of. */
export type MediaActionClientError = IdentityClientError | ShellContentErasedProblem;

export interface IdentityClientOptions extends ShellAuthenticationClientOptions {
  readonly idempotencyKey: string;
}

const identityHeaders = (options: IdentityClientOptions) => ({
  'idempotency-key': options.idempotencyKey,
});

const ShellAuthenticationRequestOptions = Context.Reference<ShellAuthenticationClientOptions>(
  'ShellAuthenticationRequestOptions',
  { defaultValue: () => ({}) },
);

const shellAuthenticationClientOptions = {
  transformClient: HttpClient.mapRequestEffect((request) =>
    ShellAuthenticationRequestOptions.pipe(
      Effect.map((options) => {
        let nextRequest = HttpClientRequest.prependUrl(
          request,
          (options.baseUrl ?? shellAuthenticationApiContract.apiPrefix).toString(),
        );
        if (options.locale !== undefined && nextRequest.headers['accept-language'] === undefined) {
          nextRequest = HttpClientRequest.setHeader(nextRequest, 'accept-language', options.locale);
        }
        // What the client or the locale above already set is kept.
        nextRequest = HttpClientRequest.setHeaders(nextRequest, { ...options.clientHeaders, ...nextRequest.headers });
        if (options.cookie !== undefined) {
          nextRequest = HttpClientRequest.setHeader(nextRequest, 'cookie', options.cookie);
        }
        if (options.targetSource !== undefined) {
          nextRequest = HttpClientRequest.setHeader(nextRequest, moduleTargetSourceHeader, options.targetSource);
          if (options.targetSourcePath !== undefined) {
            nextRequest = HttpClientRequest.setHeader(
              nextRequest,
              moduleTargetSourcePathHeader,
              options.targetSourcePath.slice(0, 2048),
            );
          }
        }
        return nextRequest;
      }),
    ),
  ),
};

const shellAuthenticationClient = makeEffectHttpApiClient(ShellAuthenticationApi, shellAuthenticationClientOptions);
const accessAdministrationClient = makeEffectHttpApiClient(AccessAdministrationApi, shellAuthenticationClientOptions);
type AccessAdministrationClient = HttpApiClient.Client<
  Extract<
    typeof AccessAdministrationApi extends HttpApi.HttpApi<infer _Id, infer Groups> ? Groups : never,
    HttpApiGroup.Constraint
  >
>;
export type AccessAdministrationClientError = AccessAdminProblem | HttpClientError.HttpClientError | Schema.SchemaError;
export interface AccessAdministrationWriteOptions extends ShellAuthenticationClientOptions {
  readonly idempotencyKey: string;
}
const accessWriteHeaders = (options: AccessAdministrationWriteOptions) => ({
  'idempotency-key': options.idempotencyKey,
});

/** Secure, retry-stable command identity is created once at the UI boundary, then reused on retry. */
const browserCrypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));
export const createAccessAdministrationIdempotencyKey = (): Effect.Effect<string> => browserCrypto.uuidV4();
const invokeAccessAdministrationClient = <Success, Failure>(
  options: ShellAuthenticationClientOptions,
  operation: (client: AccessAdministrationClient) => Effect.Effect<Success, Failure>,
): Effect.Effect<Success, Failure> =>
  accessAdministrationClient.pipe(
    Effect.flatMap(operation),
    Effect.provideService(ShellAuthenticationRequestOptions, options),
  );

const invokeShellAuthenticationClient = <Success, Failure>(
  options: ShellAuthenticationClientOptions,
  operation: (client: ShellAuthenticationClient) => Effect.Effect<Success, Failure>,
): Effect.Effect<Success, Failure> =>
  shellAuthenticationClient.pipe(
    Effect.flatMap(operation),
    Effect.provideService(ShellAuthenticationRequestOptions, options),
  );

export const signIn = (
  payload: SignInPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<SignInResponse, SignInClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.authentication.signIn({ payload }));

export const currentSession = (
  options: ShellAuthenticationClientOptions = {},
): ShellAuthenticationClientEffect<CurrentSession> =>
  invokeShellAuthenticationClient(options, (client) => client.authentication.currentSession({}));

export const availableTenants = (options: ShellAuthenticationClientOptions = {}): AvailableTenantsClientEffect =>
  invokeShellAuthenticationClient(options, (client) => client.tenants.availableTenants({}));

export const switchTenant = (
  payload: SwitchTenantPayload,
  options: ShellAuthenticationClientOptions = {},
): SwitchTenantClientEffect =>
  invokeShellAuthenticationClient(options, (client) => client.tenants.switchTenant({ payload }));

export const availableLegalEntities = (
  options: ShellAuthenticationClientOptions = {},
): AvailableLegalEntitiesClientEffect =>
  invokeShellAuthenticationClient(options, (client) => client.legalEntities.availableLegalEntities({}));

export const switchToTenantContext = (
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<SwitchToTenantContextResponse, SwitchTenantClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.legalEntities.switchToTenantContext({}));

export const switchLegalEntity = (
  payload: SwitchLegalEntityPayload,
  options: ShellAuthenticationClientOptions = {},
): SwitchLegalEntityClientEffect =>
  invokeShellAuthenticationClient(options, (client) => client.legalEntities.switchLegalEntity({ payload }));

export const shellComposition = (
  payload: ShellCompositionRequest,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ShellComposition, ShellCompositionClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.composition.shellComposition({ query: payload }));

/** Server rendering's one read of a document's session, legal entities, tenants, composition, capability and assertions. */
export const documentContext = (
  payload: ShellDocumentContextRequest,
  options: ShellAuthenticationClientOptions = {},
): ShellAuthenticationClientEffect<ShellDocumentContext> =>
  invokeShellAuthenticationClient(options, (client) => client.documentContext.documentContext({ payload }));

export const resolveModuleTarget = (
  payload: ResolveModuleTargetPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ResolvedModuleTarget, ShellTargetClientError> =>
  invokeShellAuthenticationClient(
    {
      ...options,
      targetSource: options.targetSource ?? ('document' in globalThis ? 'browser_page' : 'server_render'),
      targetSourcePath:
        options.targetSourcePath ?? ('location' in globalThis ? globalThis.location.pathname : undefined),
    },
    (client) => client.composition.resolveModuleTarget({ payload }),
  );

/** Several targets of one release in one request; each answers its own target or problem. */
export const resolveModuleTargets = (
  payload: ResolveModuleTargetsPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ResolvedModuleTargets, ShellTargetClientError> =>
  invokeShellAuthenticationClient(
    {
      ...options,
      targetSource: 'menu_prefetch',
      targetSourcePath:
        options.targetSourcePath ?? ('location' in globalThis ? globalThis.location.pathname : undefined),
    },
    (client) => client.composition.resolveModuleTargets({ payload }),
  );

/** Gateway assertions for a document's module audiences, one per audience, in one request. */
export const issueDocumentGatewayContexts = (
  payload: DocumentGatewayContextsRequest,
  options: ShellAuthenticationClientOptions = {},
) =>
  invokeShellAuthenticationClient(options, (client) =>
    client.documentGateway.issueDocumentGatewayContexts({ payload }),
  );

/** Navigation capability only: the server still authorizes the people page and every write. */
export const canManageDemoAccounts = (options: ShellAuthenticationClientOptions = {}) =>
  invokeShellAuthenticationClient(options, (client) => client.identity.demoAccountCapability({ payload: {} })).pipe(
    Effect.map(({ canManage }) => canManage),
    Effect.orElseSucceed(() => false),
  );

/** The generated people administration operations; the Shell people page never assembles these paths itself. */
export const listCompanyPeople = (
  payload: PeopleListRequest,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<PeopleList, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.peopleAdministration.listCompanyPeople({ payload }));

export const listTenantPeople = (
  payload: PeopleListRequest,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<PeopleList, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.peopleAdministration.listTenantPeople({ payload }));

export const searchResources = (
  payload: OntosSearchReadInput,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<OntosSearchResponse, ShellSearchClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.resources.search({ payload }));

/** The typeahead suggestions of the Shell search bar: the same governed search read, without total or continuation. */
export const suggestResources = (
  payload: OntosSearchSuggestionsReadInput,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<OntosSearchSuggestionsResponse, ShellSearchSuggestionsClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.resources.suggestions({ payload }));

export const resourceDetail = (
  payload: ShellResourceRequest,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ShellResourceResponse, ShellResourceClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.resources.resourceDetail({ payload }));

export const attachResourceMedia = (
  payload: ShellResourceRequest,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<MediaAttachmentResponse, ShellResourceClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.resources.attachMedia({ payload }));

export const signOut = (
  options: ShellAuthenticationClientOptions = {},
): ShellAuthenticationClientEffect<SignOutResponse> =>
  invokeShellAuthenticationClient(options, (client) => client.authentication.signOut({}));

export const createNonHumanPrincipal = (
  payload: CreateNonHumanPrincipalPayload,
  options: IdentityClientOptions,
): Effect.Effect<PrincipalMutationResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.identity.createNonHumanPrincipal({
      headers: identityHeaders(options),
      payload,
    }),
  );

/** Binds a connector partner's workloads to an integration Principal in the selected company. */
export const registerIntegrationWorkloads = (
  payload: RegisterIntegrationWorkloadsPayload,
  options: IdentityClientOptions,
): Effect.Effect<RegisterIntegrationWorkloadsResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.identity.registerIntegrationWorkloads({
      headers: identityHeaders(options),
      payload,
    }),
  );

/** Enrolls or ends the Tenant's system Principal for one system workload an active module declares. */
export const changeSystemWorkloadEnrollment = (
  payload: ChangeSystemWorkloadEnrollmentPayload,
  options: IdentityClientOptions,
): Effect.Effect<SystemWorkloadEnrollmentResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.identity.changeSystemWorkloadEnrollment({
      headers: identityHeaders(options),
      payload,
    }),
  );

export const changePrincipalStatus = (
  payload: ChangePrincipalStatusPayload,
  options: IdentityClientOptions,
): Effect.Effect<PrincipalMutationResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    payload.newStatus === 'active'
      ? client.identity.changePrincipalStatus({
          headers: identityHeaders(options),
          payload,
        })
      : client.identity.changePrincipalStatus({
          headers: identityHeaders(options),
          payload,
        }),
  );

export const issueSelfApiKey = (
  payload: IssueApiKeyPayload,
  options: IdentityClientOptions,
): Effect.Effect<ApiKeyIssueResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.identity.issueSelfApiKey({
      headers: identityHeaders(options),
      payload,
    }),
  );

export const listSelfApiKeys = (
  payload: IdentityListPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<SelfApiKeyListResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.identity.listSelfApiKeys({ payload }));

export const issueManagedApiKey = (
  payload: IssueManagedApiKeyPayload,
  options: IdentityClientOptions,
): Effect.Effect<ManagedApiKeyIssueResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.identity.issueManagedApiKey({
      headers: identityHeaders(options),
      payload,
    }),
  );

export const listManagedApiKeys = (
  payload: ManagedApiKeyListPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ManagedApiKeyListResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    payload.scope === 'company-agent'
      ? client.identity.listManagedApiKeys({ payload })
      : client.identity.listManagedApiKeys({ payload }),
  );

export const setSelfApiKeyStatus = (
  payload: SetApiKeyStatusPayload,
  options: IdentityClientOptions,
): Effect.Effect<ApiKeyLifecycleResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    payload.newStatus === 'revoked'
      ? client.identity.setSelfApiKeyStatus({
          headers: identityHeaders(options),
          payload,
        })
      : client.identity.setSelfApiKeyStatus({
          headers: identityHeaders(options),
          payload,
        }),
  );

export const setManagedApiKeyStatus = (
  payload: SetManagedApiKeyStatusPayload,
  options: IdentityClientOptions,
): Effect.Effect<ApiKeyLifecycleResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    payload.newStatus === 'revoked'
      ? client.identity.setManagedApiKeyStatus({
          headers: identityHeaders(options),
          payload,
        })
      : client.identity.setManagedApiKeyStatus({
          headers: identityHeaders(options),
          payload,
        }),
  );

export const rotateSelfApiKey = (
  payload: RotateApiKeyPayload,
  options: IdentityClientOptions,
): Effect.Effect<ApiKeyIssueResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.identity.rotateSelfApiKey({
      headers: identityHeaders(options),
      payload,
    }),
  );

export const rotateManagedApiKey = (
  payload: RotateManagedApiKeyPayload,
  options: IdentityClientOptions,
): Effect.Effect<ManagedApiKeyIssueResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.identity.rotateManagedApiKey({
      headers: identityHeaders(options),
      payload,
    }),
  );

export const startSupportImpersonation = (
  payload: StartSupportImpersonationPayload,
  options: IdentityClientOptions,
): Effect.Effect<SupportImpersonationResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.identity.startSupportImpersonation({
      headers: identityHeaders(options),
      payload,
    }),
  );

export const stopSupportImpersonation = (
  options: IdentityClientOptions,
): Effect.Effect<SupportImpersonationResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.identity.stopSupportImpersonation({
      headers: identityHeaders(options),
    }),
  );

// @ontos-codesmith-core-read-client-operations:start

// @ontos-core-read legal-entity-detail
export const executeLegalEntityDetail = (
  payload: LegalEntityDetailRequest,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<LegalEntityDetailResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.coreReadLegalEntityDetail.executeLegalEntityDetail({ payload }),
  );

// @ontos-core-read asset-metadata
export const executeAssetMetadata = (
  payload: AssetMetadataRequest,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<AssetMetadataResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.coreReadAssetMetadata.executeAssetMetadata({ payload }));

// @ontos-core-read tenant-theme
export const executeTenantTheme = (
  payload: TenantThemeRequest,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<TenantThemeResponse, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) => client.coreReadTenantTheme.executeTenantTheme({ payload }));
// @ontos-codesmith-core-read-client-operations:end

// @ontos-codesmith-core-action-client-operations:start

// @ontos-core-action rename-display-filename
export const executeRenameDisplayFilename = (
  payload: RenameDisplayFilenamePayload,
  options: IdentityClientOptions,
): Effect.Effect<RenameDisplayFilenameResult, MediaActionClientError> =>
  encodeRenameDisplayFilenamePayload(payload).pipe(
    Effect.flatMap((encoded) =>
      invokeShellAuthenticationClient(options, (client) =>
        client.coreActionRenameDisplayFilename.executeRenameDisplayFilename({
          headers: identityHeaders(options),
          payload: encoded,
        }),
      ),
    ),
  );

// @ontos-core-action confirm-asset
export const executeConfirmAsset = (
  payload: ConfirmAssetPayload,
  options: IdentityClientOptions,
): Effect.Effect<ConfirmAssetResult, MediaActionClientError> =>
  encodeConfirmAssetPayload(payload).pipe(
    Effect.flatMap((encoded) =>
      invokeShellAuthenticationClient(options, (client) =>
        client.coreActionConfirmAsset.executeConfirmAsset({ headers: identityHeaders(options), payload: encoded }),
      ),
    ),
  );

// @ontos-core-action upload-asset
export const executeUploadAsset = (
  payload: UploadAssetPayload,
  options: IdentityClientOptions,
): Effect.Effect<UploadAssetResult, IdentityClientError> =>
  encodeUploadAssetPayload(payload).pipe(
    Effect.flatMap((encoded) =>
      invokeShellAuthenticationClient(options, (client) =>
        client.coreActionUploadAsset.executeUploadAsset({ headers: identityHeaders(options), payload: encoded }),
      ),
    ),
  );

// @ontos-core-action save-tenant-theme
export const executeSaveTenantTheme = (
  payload: SaveTenantThemePayload,
  options: IdentityClientOptions,
): Effect.Effect<SaveTenantThemeResult, IdentityClientError> =>
  encodeSaveTenantThemePayload(payload).pipe(
    Effect.flatMap((encoded) =>
      invokeShellAuthenticationClient(options, (client) =>
        client.coreActionSaveTenantTheme.executeSaveTenantTheme({
          headers: identityHeaders(options),
          payload: encoded,
        }),
      ),
    ),
    Effect.tap(() => announceTenantThemeChange),
  );

// @ontos-core-action attach-tenant-theme
export const executeAttachTenantTheme = (
  payload: AttachTenantThemePayload,
  options: IdentityClientOptions,
): Effect.Effect<AttachTenantThemePayload, IdentityClientError> =>
  encodeAttachTenantThemePayload(payload).pipe(
    Effect.flatMap((encoded) =>
      invokeShellAuthenticationClient(options, (client) =>
        client.coreActionAttachTenantTheme.executeAttachTenantTheme({
          headers: identityHeaders(options),
          payload: encoded,
        }),
      ),
    ),
    Effect.tap(() => announceTenantThemeChange),
  );

// @ontos-core-action change-document-link
export const executeChangeDocumentLink = (
  payload: ChangeDocumentLinkPayload,
  options: IdentityClientOptions,
): Effect.Effect<ChangeDocumentLinkResult, MediaActionClientError> =>
  encodeChangeDocumentLinkPayload(payload).pipe(
    Effect.flatMap((encoded) =>
      invokeShellAuthenticationClient(options, (client) =>
        client.coreActionChangeDocumentLink.executeChangeDocumentLink({
          headers: identityHeaders(options),
          payload: encoded,
        }),
      ),
    ),
  );

// @ontos-core-action grant-public-use
export const executeGrantPublicUse = (
  payload: GrantPublicUsePayload,
  options: IdentityClientOptions,
): Effect.Effect<GrantPublicUseResult, MediaActionClientError> =>
  encodeGrantPublicUsePayload(payload).pipe(
    Effect.flatMap((encoded) =>
      invokeShellAuthenticationClient(options, (client) =>
        client.coreActionGrantPublicUse.executeGrantPublicUse({ headers: identityHeaders(options), payload: encoded }),
      ),
    ),
  );

// @ontos-core-action revoke-public-use
export const executeRevokePublicUse = (
  payload: RevokePublicUsePayload,
  options: IdentityClientOptions,
): Effect.Effect<RevokePublicUseResult, IdentityClientError> =>
  encodeRevokePublicUsePayload(payload).pipe(
    Effect.flatMap((encoded) =>
      invokeShellAuthenticationClient(options, (client) =>
        client.coreActionRevokePublicUse.executeRevokePublicUse({
          headers: identityHeaders(options),
          payload: encoded,
        }),
      ),
    ),
  );
// @ontos-codesmith-core-action-client-operations:end

/**
 * Disposes of one asset's content under the caller (ADR-0042): the same decision again resumes a disposal that did not
 * succeed and verifies one that did. The answer says what the erasure proved; copies are never covered.
 */
export const disposeMediaAsset = (
  mediaAssetId: string,
  payload: typeof MediaDisposalRequestBodySchema.Encoded,
  options: IdentityClientOptions,
): Effect.Effect<RequestAssetDisposalResult, IdentityClientError> =>
  invokeShellAuthenticationClient(options, (client) =>
    client.coreMediaDisposal.disposeAsset({ headers: identityHeaders(options), params: { mediaAssetId }, payload }),
  );

// All administration calls use the typed native HttpApi client. The authenticated tenant is
// resolved again by the BFF; neither a company selection nor a browser tenant id grants access.
export const listAccessRoles = (
  payload: ListAccessRolesPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ListAccessRolesResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminRoles.listAccessRoles({ payload }));
export const getAccessRole = (
  payload: GetAccessRolePayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<GetAccessRoleResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminRoles.getAccessRole({ payload }));
export const listAccessRoleTemplates = (
  payload: ListAccessRoleTemplatesPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ListAccessRoleTemplatesResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminRoles.listAccessRoleTemplates({ payload }));
export const previewAccessRoleEdit = (
  payload: AccessRoleEditPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<PreviewAccessRoleEditResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminRoles.previewAccessRoleEdit({ payload }));
export const saveAccessRoleEdit = (
  payload: SaveAccessRoleEditPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<SaveAccessRoleEditResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminRoles.saveAccessRoleEdit({ headers: accessWriteHeaders(options), payload }),
  );
export const createAccessRole = (
  payload: CreateAccessRolePayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<GetAccessRoleResponse['role'], AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminRoles.createAccessRole({ headers: accessWriteHeaders(options), payload }),
  );

export const listAccessPeople = (
  payload: ListAccessPeoplePayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ListAccessPeopleResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminPeople.listAccessPeople({ payload }));
export const listAccessPeopleOptions = (
  payload: ListAccessPeoplePayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ListAccessPeopleOptionsResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminPeople.listAccessPeopleOptions({ payload }));
export const listAccessAssignments = (
  payload: ListAccessAssignmentsPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ListAccessAssignmentsResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminPeople.listAccessAssignments({ payload }));
export const assignAccessRole = (
  payload: AssignAccessRolePayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<AccessPeopleMutationResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminPeople.assignAccessRole({ headers: accessWriteHeaders(options), payload }),
  );
export const revokeAccessAssignment = (
  payload: RevokeAccessAssignmentPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<AccessPeopleMutationResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminPeople.revokeAccessAssignment({ headers: accessWriteHeaders(options), payload }),
  );
export const setAccessTeamMembership = (
  payload: SetAccessTeamMembershipPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<AccessPeopleMutationResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminPeople.setAccessTeamMembership({ headers: accessWriteHeaders(options), payload }),
  );
export const createAccessDelegation = (
  payload: CreateAccessDelegationPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<AccessPeopleMutationResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminPeople.createAccessDelegation({ headers: accessWriteHeaders(options), payload }),
  );
export const revokeAccessDelegation = (
  payload: RevokeAccessDelegationPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<AccessPeopleMutationResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminPeople.revokeAccessDelegation({ headers: accessWriteHeaders(options), payload }),
  );
export const transferAccessOwnership = (
  payload: TransferAccessOwnershipPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<AccessPeopleMutationResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminPeople.transferAccessOwnership({ headers: accessWriteHeaders(options), payload }),
  );
export const admitAccessMember = (
  payload: AdmitAccessMemberPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<AccessPeopleMutationResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminPeople.admitAccessMember({ headers: accessWriteHeaders(options), payload }),
  );
export const endAccessMembership = (
  payload: EndAccessMembershipPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<AccessPeopleMutationResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminPeople.endAccessMembership({ headers: accessWriteHeaders(options), payload }),
  );

export const listAccessChanges = (
  payload: ListAccessChangesPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ListAccessChangesResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminChanges.listAccessChanges({ payload }));
export const previewAccessChanges = (
  payload: PreviewAccessChangesPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<PreviewAccessChangesResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminChanges.previewAccessChanges({ payload }));
export const decideAccessChanges = (
  payload: DecideAccessChangesPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<DecideAccessChangesResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminChanges.decideAccessChanges({ headers: accessWriteHeaders(options), payload }),
  );

export const listAccessApprovals = (
  payload: ListAccessApprovalsPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ListAccessApprovalsResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminApprovals.listAccessApprovals({ payload }));
export const decideAccessApproval = (
  payload: DecideAccessApprovalPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<AccessApproval, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminApprovals.decideAccessApproval({ headers: accessWriteHeaders(options), payload }),
  );
export const executeAccessApproval = (
  payload: ExecuteAccessApprovalPayload,
  options: AccessAdministrationWriteOptions,
): Effect.Effect<AccessApproval, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) =>
    client.accessAdminApprovals.executeAccessApproval({ headers: accessWriteHeaders(options), payload }),
  );

export const explainAccess = (
  payload: ExplainAccessPayload,
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ExplainAccessResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminExplain.explainAccess({ payload }));

/** Navigation only: the access administration pages the person may open. Every page still authorizes itself. */
export const listAccessAdministrationPages = (
  options: ShellAuthenticationClientOptions = {},
): Effect.Effect<ListAccessPagesResponse, AccessAdministrationClientError> =>
  invokeAccessAdministrationClient(options, (client) => client.accessAdminNavigation.listAccessPages({ payload: {} }));

export { Effect } from '@modern-js/bff-effect/effect-client';
