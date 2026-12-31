import { ModuleElementSchema } from './module-document.ts';
import {
  RequestPeopleSearchRebuildHttpPayloadSchema,
  RequestPeopleSearchRebuildHttpResponseSchema,
  RequestPeopleSearchRebuildHttpHeadersSchema,
  peopleSearchRebuildHttpPath,
} from './core-actions/request-people-search-rebuild.ts';
import {
  CORE_SEARCH_PRESENTATION_MAX_AGENDA_PAGES,
  CORE_SEARCH_PRESENTATION_MAX_ENTRIES,
  coreShellRouteParameterNames,
  CoreSearchPresentationCatalogSchema,
  CoreSearchQueryTextSchema,
  CoreShellPageRoutePathSchema,
  CoreShellStableKeySchema,
  CoreSystemSearchPresentationSchema,
} from '@app/core-runtime/search-contract';
import { ApiKeyGatewayReadApiGroup, GatewayContextApiGroup } from '@app/shared-contracts';
import { DocumentGatewayApiGroup } from './document-gateway-api.ts';
import { OAuthConnectApiGroup } from './oauth-connect-api.ts';
import { EmailPreviewsApi } from '@app/shared-contracts/akros-activation-preview';
import { EmailReceiptsApi } from '@app/email-dispatch/receipt-api';
import {
  accessAdminApprovalsGroup,
  accessAdminChangesGroup,
  accessAdminExplainGroup,
  accessAdminNavigationGroup,
  accessAdminPeopleGroup,
  accessAdminRolesGroup,
} from './access-admin-api.ts';
import { coreOperations } from '@app/core-runtime/sdk/core';
import { ExternalIdentityApiGroup } from '@app/shared-contracts/external-identity';
import { ResourceIdentitySchema } from '@app/shared-contracts/resource-identity';
import {
  ConnectorPartnerKindSchema,
  SuppliedApiKeySecretSchema,
} from '@app/shared-contracts/integrations/connector-partners';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { LinkedDocumentRefSchema } from '@app/core-runtime/media/linked-owner';
import { PublicMediaIdSchema } from '@app/core-runtime/media/public-use-contract';
import { MediaAssetRefSchema } from '@app/core-runtime/resources/media-asset';
import {
  MediaDisposalRequestBodySchema,
  RequestAssetDisposalResultSchema,
} from '@app/core-runtime/media/disposal-contract';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, Schema } from '@modern-js/bff-effect/effect-client';
import {
  AgentActivityRequestSchema,
  AgentActivityResponseSchema,
  AgentDecideRequestSchema,
  AgentDecideResponseSchema,
  AgentProposalSubmitRequestSchema,
  AgentProposalSubmitResponseSchema,
  AgentQueueResponseSchema,
  AgentQueueRequestSchema,
  AgentRevertRequestSchema,
  AgentRevertResponseSchema,
} from '@app/shared-contracts/agent-proposals';
import {
  AgentEntityOverviewSchema,
  AgentOperatorsRequestSchema,
  AgentOperatorsResponseSchema,
  ConnectionAdminListRequestSchema,
  ConnectionAdminListResponseSchema,
  ConnectionListResponseSchema,
  ConnectionMutationResponseSchema,
  ConnectionRevokeRequestSchema,
  ConnectionUpdateRequestSchema,
  ManageAgentEntityRequestSchema,
  ManageAgentEntityResponseSchema,
} from '@app/shared-contracts/agent-access';
import {
  PEOPLE_PATHS,
  InvitePeopleRequestSchema,
  InvitePeopleResponseSchema,
  PeopleListRequestSchema,
  PeopleListResponseSchema,
  SetPeopleCompanyMembershipRequestSchema,
  SetPeopleCompanyMembershipResponseSchema,
} from './people-api.ts';
import { coreHostedOperationErrors } from './core-hosted-operations.ts';
// @ontos-codesmith-core-read-contract-imports:start

// @ontos-core-read legal-entity-detail
import { LegalEntityDetailRequestSchema, LegalEntityDetailResponseSchema } from './core-reads/legal-entity-detail.ts';

// @ontos-core-read asset-metadata
import { AssetMetadataRequestSchema, AssetMetadataResponseSchema } from './core-reads/asset-metadata.ts';

// @ontos-core-read tenant-theme
import { TenantThemeRequestSchema, TenantThemeResponseSchema } from './core-reads/tenant-theme.ts';
// @ontos-codesmith-core-read-contract-imports:end

// @ontos-codesmith-core-action-contract-imports:start

// @ontos-core-action rename-display-filename
import {
  RenameDisplayFilenameRequestSchema,
  RenameDisplayFilenameResultSchema,
} from './core-actions/rename-display-filename.ts';

// @ontos-core-action confirm-asset
import { ConfirmAssetRequestSchema, ConfirmAssetResultSchema } from './core-actions/confirm-asset.ts';

// @ontos-core-action upload-asset
import { UploadAssetRequestSchema, UploadAssetResultSchema } from './core-actions/upload-asset.ts';

// @ontos-core-action save-tenant-theme
import { SaveTenantThemeRequestSchema, SaveTenantThemeResultSchema } from './core-actions/save-tenant-theme.ts';

// @ontos-core-action attach-tenant-theme
import { AttachTenantThemePayloadSchema } from '@app/core-runtime/themes/contract';
import { AttachTenantThemeRequestSchema } from './core-actions/attach-tenant-theme.ts';

// @ontos-core-action change-document-link
import {
  ChangeDocumentLinkRequestSchema,
  ChangeDocumentLinkResultSchema,
} from './core-actions/change-document-link.ts';

// @ontos-core-action grant-public-use
import { GrantPublicUseRequestSchema, GrantPublicUseResultSchema } from './core-actions/grant-public-use.ts';

// @ontos-core-action revoke-public-use
import { RevokePublicUseRequestSchema, RevokePublicUseResultSchema } from './core-actions/revoke-public-use.ts';
// @ontos-codesmith-core-action-contract-imports:end

export type SafeTenantIdentity = typeof SafeTenantIdentitySchema.Type;
export type SafeAuthenticatedIdentity = typeof SafeAuthenticatedIdentitySchema.Type;
export type LegalEntityChoice = typeof LegalEntityChoiceSchema.Type;
export type CurrentSession = typeof CurrentSessionSchema.Type;
export type SignInPayload = typeof SignInPayloadSchema.Type;
export type SignInResponse = typeof SignInResponseSchema.Type;
export type SignOutResponse = typeof SignOutResponseSchema.Type;
export type AvailableTenant = typeof AvailableTenantSchema.Type;
export type AvailableTenantsResponse = typeof AvailableTenantsResponseSchema.Type;
export type SwitchTenantPayload = typeof SwitchTenantPayloadSchema.Type;
export type SwitchTenantResponse = typeof SwitchTenantResponseSchema.Type;
export type AvailableLegalEntitiesResponse = typeof AvailableLegalEntitiesResponseSchema.Type;
export type SwitchLegalEntityPayload = typeof SwitchLegalEntityPayloadSchema.Type;
export type SwitchLegalEntityResponse = typeof SwitchLegalEntityResponseSchema.Type;
export type SwitchToTenantContextResponse = typeof SwitchToTenantContextResponseSchema.Type;
export type ShellNavigationItem = typeof ShellNavigationItemSchema.Type;
export type ShellUnavailableDeployment = typeof ShellUnavailableDeploymentSchema.Type;
export type ShellComposition = typeof ShellCompositionSchema.Type;
export type ShellCompositionRequest = typeof ShellCompositionRequestSchema.Type;
export type ModuleTargetSelector = typeof ModuleTargetSelectorSchema.Type;
export type ResolveModuleTargetPayload = typeof ResolveModuleTargetPayloadSchema.Type;
export type ResolveModuleTargetsPayload = typeof ResolveModuleTargetsPayloadSchema.Type;
export type ResolvedModuleTargets = typeof ResolvedModuleTargetsSchema.Type;
export type ResolvedModuleTarget = typeof ResolvedModuleTargetSchema.Type;
export type ResourceRef = typeof ResourceRefSchema.Type;
export type ShellResourceRequest = typeof ShellResourceRequestSchema.Type;
export type ShellSearchResult = typeof ShellSearchResultSchema.Type;
export type ShellSearchPayload = typeof ShellSearchPayloadSchema.Type;
export type ShellSearchRelevance = typeof ShellSearchRelevanceSchema.Type;
export type ShellSearchResponse = typeof ShellSearchResponseSchema.Type;
export type ShellResourceResponse = typeof ShellResourceResponseSchema.Type;
export type ShellResourceDetailResponse = typeof ShellResourceDetailResponseSchema.Type;
export type MediaAttachmentResponse = typeof MediaAttachmentResponseSchema.Type;

const SafePrincipalIdSchema = Schema.String.pipe(Schema.brand('PrincipalId'));
export const PrincipalIdSchema = SafePrincipalIdSchema.check(Schema.isUUID());
export const AuthBindingIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('AuthBindingId'));
const SafeTenantIdSchema = Schema.String.pipe(Schema.brand('TenantId'));
export const TenantIdSchema = SafeTenantIdSchema.check(Schema.isUUID());
export const LegalEntityIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('LegalEntityId'));
export const AppIdSchema = Schema.String.pipe(Schema.brand('AppId'));
export const GroupKeySchema = Schema.String.pipe(Schema.brand('GroupKey'));
export const ModuleIdSchema = Schema.String.check(Schema.isMinLength(3)).pipe(Schema.brand('ModuleId'));
export const ComponentKeySchema = Schema.String.pipe(Schema.brand('ComponentKey'));
export const EntrypointKeySchema = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u),
).pipe(Schema.brand('EntrypointKey'));
export const ResourceIdSchema = ResourceIdentitySchema.pipe(Schema.brand('ResourceId'));
export const TimelineEntryIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(
  Schema.brand('TimelineEntryId'),
);

// Tenant request bodies cannot create Core-attested `system` principals.
// Demo agents have their own creation lifecycle and remain visible in managed-key reads.

export const IdentityRequestHeadersSchema = Schema.Struct({
  'idempotency-key': Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
});
export const ConfigureDemoCompaniesPayloadSchema = Schema.Struct({ configuration: Schema.Literal('sales-rental-v1') });
export const ConfigureDemoCompaniesResponseSchema = Schema.Struct({
  companies: Schema.Array(
    Schema.Struct({
      legalEntityId: LegalEntityIdSchema,
      legalName: Schema.String,
    }),
  ),
});

export const DemoAccountListPayloadSchema = Schema.Struct({});
export const DemoAccountCapabilitySchema = Schema.Struct({ canManage: Schema.Boolean });

const principalDisplayName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
// `system` is reserved for Core-attested workloads: it is not creatable from a tenant request body, because
// a persisted kind is never evidence of Core attestation.
export const CreateNonHumanPrincipalPayloadSchema = Schema.Union([
  Schema.Struct({ displayName: principalDisplayName, kind: Schema.Literal('service') }),
  Schema.Struct({
    displayName: principalDisplayName,
    /** The connector partner (`CONNECTOR_PARTNERS`) the integration authenticates for. */
    integrationKind: Schema.optionalKey(ConnectorPartnerKindSchema),
    kind: Schema.Literal('integration'),
  }),
]);
const principalStatus = Schema.Literals(['active', 'disabled', 'archived']);
const identityReason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500));
export const ChangePrincipalStatusPayloadSchema = Schema.Union([
  Schema.Struct({
    expectedStatus: principalStatus,
    newStatus: Schema.Literal('active'),
    principalId: PrincipalIdSchema,
    reason: Schema.optionalKey(identityReason),
  }),
  Schema.Struct({
    expectedStatus: principalStatus,
    newStatus: Schema.Literals(['disabled', 'archived']),
    principalId: PrincipalIdSchema,
    reason: identityReason,
  }),
]);
export const SystemWorkloadModuleKeySchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).pipe(
  Schema.brand('ModuleKey'),
);
export const WorkloadKeySchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
  Schema.brand('WorkloadKey'),
);
const systemWorkloadEnrollmentChange = {
  moduleKey: SystemWorkloadModuleKeySchema,
  reason: identityReason,
  workloadKey: WorkloadKeySchema,
};
/**
 * `core.identity.change-system-workload-enrollment`: the Tenant's system Principal for one system workload an active
 * module declares. No Principal id or kind is part of the request; Core decodes the exact keys.
 */
export const ChangeSystemWorkloadEnrollmentPayloadSchema = Schema.Union([
  Schema.TaggedStruct('ENROLL', systemWorkloadEnrollmentChange),
  Schema.TaggedStruct('END', systemWorkloadEnrollmentChange),
]);
const systemWorkloadEnrollment = {
  bindingIncarnation: Schema.String,
  moduleKey: SystemWorkloadModuleKeySchema,
  principalId: PrincipalIdSchema,
  workloadKey: WorkloadKeySchema,
};
export const SystemWorkloadEnrollmentResponseSchema = Schema.Union([
  Schema.TaggedStruct('ENROLLED', systemWorkloadEnrollment),
  Schema.TaggedStruct('ALREADY_ENROLLED', systemWorkloadEnrollment),
  Schema.TaggedStruct('ENDED', {
    ...systemWorkloadEnrollment,
    pendingWork: Schema.Literal('not_visible_to_core'),
    stoppedCalls: Schema.Struct({
      audience: AppIdSchema,
      entrypointKey: EntrypointKeySchema,
      schemaVersion: Schema.String,
    }).pipe(Schema.Array, Schema.optionalKey),
  }),
  Schema.TaggedStruct('NOT_ENROLLED', {
    moduleKey: SystemWorkloadModuleKeySchema,
    workloadKey: WorkloadKeySchema,
  }),
]);
/**
 * `core.identity.register-integration-workloads`: binds the workloads a connector partner's routes run under to one
 * of the Tenant's integration Principals and registers them for the selected company.
 */
export const RegisterIntegrationWorkloadsPayloadSchema = Schema.Struct({
  principalId: PrincipalIdSchema,
  workloadKeys: Schema.NonEmptyArray(WorkloadKeySchema).check(Schema.isMaxLength(64), Schema.isUnique()),
});
const WorkloadBindingIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('AccessWorkloadBindingId'));
const WorkloadCompanyBindingIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('AccessWorkloadCompanyBindingId'),
);
export const RegisterIntegrationWorkloadsResponseSchema = Schema.Struct({
  legalEntityId: LegalEntityIdSchema,
  principalId: PrincipalIdSchema,
  workloads: Schema.Array(
    Schema.Struct({
      bindingId: WorkloadBindingIdSchema,
      companyBindingId: WorkloadCompanyBindingIdSchema,
      outcome: Schema.Literals(['REGISTERED', 'ALREADY_REGISTERED']),
      workloadKey: WorkloadKeySchema,
    }),
  ),
});
export const IssueApiKeyPayloadSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32))),
});
export const ManagedApiKeyScopeSchema = Schema.Literals(['company-agent', 'tenant-managed']);
const [companyAgentScope, tenantManagedScope] = ManagedApiKeyScopeSchema.members;
/**
 * A tenant-managed key may register a value the integration already holds (`secret`) instead of a generated one; an
 * agent key is always generated.
 */
export const IssueManagedApiKeyPayloadSchema = Schema.Union([
  Schema.Struct({
    scope: companyAgentScope,
    ...IssueApiKeyPayloadSchema.fields,
    principalId: PrincipalIdSchema,
  }),
  Schema.Struct({
    scope: tenantManagedScope,
    ...IssueApiKeyPayloadSchema.fields,
    principalId: PrincipalIdSchema,
    secret: Schema.optionalKey(SuppliedApiKeySecretSchema),
  }),
]);
const MutableApiKeyBindingStatusSchema = Schema.Literals(['active', 'disabled']);
const apiKeyStatusFields = {
  authBindingId: AuthBindingIdSchema,
  expectedStatus: MutableApiKeyBindingStatusSchema,
};
export const SetApiKeyStatusPayloadSchema = Schema.Union([
  Schema.Struct({
    ...apiKeyStatusFields,
    newStatus: MutableApiKeyBindingStatusSchema,
    reason: Schema.optionalKey(identityReason),
  }),
  Schema.Struct({
    ...apiKeyStatusFields,
    newStatus: Schema.Literal('revoked'),
    reason: identityReason,
  }),
]);
export const SetManagedApiKeyStatusPayloadSchema = Schema.Union([
  Schema.Struct({
    ...apiKeyStatusFields,
    newStatus: MutableApiKeyBindingStatusSchema,
    principalId: PrincipalIdSchema,
    reason: Schema.optionalKey(identityReason),
    scope: ManagedApiKeyScopeSchema,
  }),
  Schema.Struct({
    ...apiKeyStatusFields,
    newStatus: Schema.Literal('revoked'),
    principalId: PrincipalIdSchema,
    reason: identityReason,
    scope: ManagedApiKeyScopeSchema,
  }),
]);
export const RotateApiKeyPayloadSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32))),
  oldAuthBindingId: AuthBindingIdSchema,
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
});
export const RotateManagedApiKeyPayloadSchema = Schema.Union([
  Schema.Struct({
    scope: companyAgentScope,
    ...RotateApiKeyPayloadSchema.fields,
    principalId: PrincipalIdSchema,
  }),
  Schema.Struct({
    scope: tenantManagedScope,
    ...RotateApiKeyPayloadSchema.fields,
    principalId: PrincipalIdSchema,
    secret: Schema.optionalKey(SuppliedApiKeySecretSchema),
  }),
]);
export const ApiKeyLifecycleResponseSchema = Schema.Struct({
  authBindingId: AuthBindingIdSchema,
  cleanupPending: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  enabled: Schema.Boolean,
  expiresAt: Schema.Union([Schema.Null, Schema.DateTimeUtcFromString]),
  name: Schema.Union([Schema.Null, Schema.String]),
  start: Schema.Union([Schema.Null, Schema.String]),
});
export const ApiKeyIssueResponseSchema = Schema.Struct({
  ...ApiKeyLifecycleResponseSchema.fields,
  secret: Schema.Redacted(Schema.String.check(Schema.isMinLength(1))),
});
/**
 * A managed key's issue or rotation: a generated key with its one-time secret, or a registered existing value, which is
 * the integration's own and is never sent back.
 */
export const ManagedApiKeyIssueResponseSchema = Schema.Union([
  ApiKeyIssueResponseSchema,
  ApiKeyLifecycleResponseSchema,
]);
export const IdentityListPayloadSchema = Schema.Struct({
  limit: Schema.Finite.check(Schema.isInt(), Schema.isBetween({ maximum: 100, minimum: 1 })),
  offset: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});
/** A list row can omit governed binding metadata even when the list itself is admitted. */
export const ApiKeyListItemSchema = Schema.Struct({
  authBindingId: Schema.optionalKey(AuthBindingIdSchema),
  cleanupPending: Schema.optionalKey(Schema.Boolean),
  createdAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  enabled: Schema.optionalKey(Schema.Boolean),
  expiresAt: Schema.optionalKey(Schema.Union([Schema.Null, Schema.DateTimeUtcFromString])),
  name: Schema.optionalKey(Schema.Union([Schema.Null, Schema.String])),
  start: Schema.optionalKey(Schema.Union([Schema.Null, Schema.String])),
});
export const SelfApiKeyListResponseSchema = Schema.Struct({
  items: Schema.Array(ApiKeyListItemSchema),
  nextOffset: Schema.Union([Schema.Null, Schema.Finite]),
});
export const ManagedApiKeyListPayloadSchema = Schema.Union([
  Schema.Struct({
    ...IdentityListPayloadSchema.fields,
    scope: Schema.Literal('tenant-managed'),
  }),
  Schema.Struct({
    ...IdentityListPayloadSchema.fields,
    principalId: PrincipalIdSchema,
    scope: Schema.Literal('company-agent'),
  }),
]);
export const ManagedApiKeyListItemSchema = Schema.Struct({
  displayName: Schema.optionalKey(Schema.String),
  /** The connector partner an integration authenticates for; absent for any other principal or an unknown partner. */
  integrationKind: Schema.optionalKey(ConnectorPartnerKindSchema),
  key: Schema.Union([
    Schema.Null,
    Schema.Struct({
      ...ApiKeyLifecycleResponseSchema.fields,
      bindingStatus: MutableApiKeyBindingStatusSchema,
    }),
  ]),
  kind: Schema.Literals(['service', 'integration', 'agent']),
  principalId: PrincipalIdSchema,
  principalStatus,
});
export const ManagedApiKeyListResponseSchema = Schema.Struct({
  items: Schema.Array(ManagedApiKeyListItemSchema),
  nextOffset: Schema.Union([Schema.Null, Schema.Finite]),
});
export const PrincipalMutationResponseSchema = Schema.Struct({
  principalId: Schema.optionalKey(PrincipalIdSchema),
  status: Schema.String,
});
export const StartSupportImpersonationPayloadSchema = Schema.Struct({
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  targetPrincipalId: PrincipalIdSchema,
});
export const SupportImpersonationResponseSchema = Schema.Struct({
  active: Schema.Boolean,
  targetPrincipalId: Schema.optionalKey(PrincipalIdSchema),
});

export type CreateNonHumanPrincipalPayload = Schema.Schema.Type<typeof CreateNonHumanPrincipalPayloadSchema>;
export type RegisterIntegrationWorkloadsPayload = Schema.Schema.Type<typeof RegisterIntegrationWorkloadsPayloadSchema>;
export type RegisterIntegrationWorkloadsResponse = Schema.Schema.Type<
  typeof RegisterIntegrationWorkloadsResponseSchema
>;
export type ChangeSystemWorkloadEnrollmentPayload = Schema.Schema.Type<
  typeof ChangeSystemWorkloadEnrollmentPayloadSchema
>;
export type SystemWorkloadEnrollmentResponse = Schema.Schema.Type<typeof SystemWorkloadEnrollmentResponseSchema>;
export type ChangePrincipalStatusPayload = Schema.Schema.Type<typeof ChangePrincipalStatusPayloadSchema>;
export type IssueApiKeyPayload = Schema.Schema.Type<typeof IssueApiKeyPayloadSchema>;
export type IssueManagedApiKeyPayload = Schema.Schema.Type<typeof IssueManagedApiKeyPayloadSchema>;
export type SetApiKeyStatusPayload = Schema.Schema.Type<typeof SetApiKeyStatusPayloadSchema>;
export type SetManagedApiKeyStatusPayload = Schema.Schema.Type<typeof SetManagedApiKeyStatusPayloadSchema>;
export type RotateApiKeyPayload = Schema.Schema.Type<typeof RotateApiKeyPayloadSchema>;
export type RotateManagedApiKeyPayload = Schema.Schema.Type<typeof RotateManagedApiKeyPayloadSchema>;
export type IdentityListPayload = Schema.Schema.Type<typeof IdentityListPayloadSchema>;
export type ApiKeyLifecycleResponse = Schema.Schema.Type<typeof ApiKeyLifecycleResponseSchema>;
export type ApiKeyIssueResponse = Schema.Schema.Type<typeof ApiKeyIssueResponseSchema>;
export type ManagedApiKeyIssueResponse = Schema.Schema.Type<typeof ManagedApiKeyIssueResponseSchema>;
export type PrincipalMutationResponse = Schema.Schema.Type<typeof PrincipalMutationResponseSchema>;
export type SelfApiKeyListResponse = Schema.Schema.Type<typeof SelfApiKeyListResponseSchema>;
export type ManagedApiKeyListPayload = Schema.Schema.Type<typeof ManagedApiKeyListPayloadSchema>;
export type ManagedApiKeyListResponse = Schema.Schema.Type<typeof ManagedApiKeyListResponseSchema>;
export type StartSupportImpersonationPayload = Schema.Schema.Type<typeof StartSupportImpersonationPayloadSchema>;
export type SupportImpersonationResponse = Schema.Schema.Type<typeof SupportImpersonationResponseSchema>;

export type InvalidCredentialsProblem = typeof InvalidCredentialsProblemSchema.Type;
export type OntosIdentityForbiddenProblem = typeof OntosIdentityForbiddenProblemSchema.Type;
export type AuthenticationUnavailableProblem = typeof AuthenticationUnavailableProblemSchema.Type;
export type AuthenticationInternalProblem = typeof AuthenticationInternalProblemSchema.Type;

export type AuthenticationProblem =
  | InvalidCredentialsProblem
  | OntosIdentityForbiddenProblem
  | AuthenticationUnavailableProblem
  | AuthenticationInternalProblem;

export type TenantAuthenticationRequiredProblem = typeof TenantAuthenticationRequiredProblemSchema.Type;
export type TenantAccessForbiddenProblem = typeof TenantAccessForbiddenProblemSchema.Type;
export type TenantCapabilityUnavailableProblem = typeof TenantCapabilityUnavailableProblemSchema.Type;
export type TenantInternalProblem = typeof TenantInternalProblemSchema.Type;

export type AvailableTenantsProblem =
  | TenantAuthenticationRequiredProblem
  | TenantCapabilityUnavailableProblem
  | TenantInternalProblem;

export type SwitchTenantProblem = AvailableTenantsProblem | TenantAccessForbiddenProblem;

export type LegalEntityAccessForbiddenProblem = typeof LegalEntityAccessForbiddenProblemSchema.Type;

export type LegalEntityProblem = AvailableTenantsProblem | LegalEntityAccessForbiddenProblem;

export type ShellAuthenticationRequiredProblem = typeof ShellAuthenticationRequiredProblemSchema.Type;
export type ShellTargetForbiddenProblem = typeof ShellTargetForbiddenProblemSchema.Type;
export type ShellTargetNotFoundProblem = typeof ShellTargetNotFoundProblemSchema.Type;
export type ShellSelectionRequiredProblem = typeof ShellSelectionRequiredProblemSchema.Type;
export type ShellReloadRequiredProblem = typeof ShellReloadRequiredProblemSchema.Type;
export type ShellPolicyConflictProblem = typeof ShellPolicyConflictProblemSchema.Type;
export type ShellPolicyUnprocessableProblem = typeof ShellPolicyUnprocessableProblemSchema.Type;
export type ShellSearchRestartRequiredProblem = typeof ShellSearchRestartRequiredProblemSchema.Type;
export type ShellInvalidRequestProblem = typeof ShellInvalidRequestProblemSchema.Type;
export type ShellPreconditionRequiredProblem = typeof ShellPreconditionRequiredProblemSchema.Type;
export type ShellCapabilityUnavailableProblem = typeof ShellCapabilityUnavailableProblemSchema.Type;
export type ShellInternalProblem = typeof ShellInternalProblemSchema.Type;
export type ShellLengthRequiredProblem = typeof ShellLengthRequiredProblemSchema.Type;
export type ShellContentErasedProblem = typeof ShellContentErasedProblemSchema.Type;
export type ShellRateLimitedProblem = typeof ShellRateLimitedProblemSchema.Type;

export type IdentityProblem =
  | ShellAuthenticationRequiredProblem
  | ShellTargetForbiddenProblem
  | ShellTargetNotFoundProblem
  | ShellInvalidRequestProblem
  | ShellPreconditionRequiredProblem
  | ShellPolicyConflictProblem
  | ShellPolicyUnprocessableProblem
  | ShellRateLimitedProblem
  | ShellCapabilityUnavailableProblem
  | ShellInternalProblem;

/** Every failure of an operation that reads or writes the content of a Media Asset: identity and disposed, `410`. */
export type MediaActionProblem = IdentityProblem | ShellContentErasedProblem;
/** Every failure of the byte-upload edge: those and its own `411`. */
export type MediaUploadProblem = MediaActionProblem | ShellLengthRequiredProblem;

const safeTenantIdentityFields = {
  displayName: Schema.String,
  email: Schema.String,
  impersonating: Schema.optionalKey(Schema.Literal(true)),
  principalId: SafePrincipalIdSchema,
  tenantId: SafeTenantIdSchema,
};

export const SafeTenantIdentitySchema = Schema.Struct(safeTenantIdentityFields);

export const SafeAuthenticatedIdentitySchema = Schema.Struct({
  ...safeTenantIdentityFields,
  legalEntityId: LegalEntityIdSchema,
  legalName: Schema.String.check(Schema.isMinLength(1)),
});

export const LegalEntityChoiceSchema = Schema.Struct({
  legalEntityId: LegalEntityIdSchema,
  legalName: Schema.String.check(Schema.isMinLength(1)),
});

export const AnonymousSessionSchema = Schema.Struct({
  state: Schema.Literal('anonymous'),
});

export const AuthenticatedSessionSchema = Schema.Struct({
  identity: SafeAuthenticatedIdentitySchema,
  state: Schema.Literal('authenticated'),
});

export const TenantAuthenticatedSessionSchema = Schema.Struct({
  availableLegalEntities: Schema.Array(LegalEntityChoiceSchema),
  identity: SafeTenantIdentitySchema,
  state: Schema.Literal('tenant_authenticated'),
});

export const SelectionRequiredSessionSchema = Schema.Struct({
  availableLegalEntities: Schema.Array(LegalEntityChoiceSchema),
  identity: SafeTenantIdentitySchema,
  state: Schema.Literal('selection_required'),
});

export const AccessBlockedSessionSchema = Schema.Struct({
  identity: SafeTenantIdentitySchema,
  state: Schema.Literal('access_blocked'),
});

export const CurrentSessionSchema = Schema.Union([
  AnonymousSessionSchema,
  AuthenticatedSessionSchema,
  TenantAuthenticatedSessionSchema,
  SelectionRequiredSessionSchema,
  AccessBlockedSessionSchema,
]);

export const SignInPayloadSchema = Schema.Struct({
  email: Schema.String.check(Schema.isMinLength(1)),
  password: Schema.Redacted(Schema.String.check(Schema.isMinLength(1))),
});

export const SignInResponseSchema = Schema.Struct({
  identity: SafeTenantIdentitySchema,
});

export const SignOutResponseSchema = Schema.Struct({
  signedOut: Schema.Literal(true),
});

export const AvailableTenantSchema = Schema.Struct({
  name: Schema.String,
  tenantId: TenantIdSchema,
});

export const AvailableTenantsResponseSchema = Schema.Struct({
  tenants: Schema.Array(AvailableTenantSchema),
});

export const SwitchTenantPayloadSchema = Schema.Struct({
  tenantId: TenantIdSchema,
});

export const SwitchTenantResponseSchema = Schema.Struct({
  selectedTenantId: TenantIdSchema,
});

export const AvailableLegalEntitiesResponseSchema = Schema.Struct({
  legalEntities: Schema.Array(LegalEntityChoiceSchema),
  selectedLegalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  state: Schema.Literals(['access_blocked', 'authenticated', 'selection_required', 'tenant_authenticated']),
  tenantContextAvailable: Schema.Boolean,
});

export const SwitchLegalEntityPayloadSchema = Schema.Struct({
  legalEntityId: LegalEntityIdSchema,
});

export const SwitchToTenantContextResponseSchema = Schema.Struct({
  selectedContext: Schema.Literal('tenant'),
});

export const SwitchLegalEntityResponseSchema = Schema.Struct({
  selectedLegalEntityId: LegalEntityIdSchema,
});

/** Czech and English text declared by the contributing module. */
export const ShellLabelSchema = Schema.Struct({ cs: Schema.String, en: Schema.String });
export type ShellLabel = typeof ShellLabelSchema.Type;

/** Platform capability a destination needs beyond module access; the Shell decides it per person. */
export const ShellNavigationCapabilitySchema = Schema.Literals(['people_administration']);

/** Where a page's code lives: the approved remote container and the exposed module. */
export const ModuleFederationTargetSchema = Schema.Struct({
  expose: Schema.NonEmptyString,
  manifest: Schema.Struct({
    sha256: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
    url: Schema.NonEmptyString,
  }),
  remoteName: Schema.NonEmptyString,
});

export const ShellNavigationItemSchema = Schema.Struct({
  appId: AppIdSchema,
  enabled: Schema.Boolean,
  entrypointKey: EntrypointKeySchema,
  groupKey: GroupKeySchema,
  /** Rank of the destination as the place to begin on Home (lower first); absent when it is no starting point. */
  homeStart: Schema.optional(Schema.Finite.check(Schema.isInt())),
  href: Schema.optionalKey(Schema.String),
  /** Iconify utility class, e.g. `icon-[mdi--home-outline]`. */
  icon: Schema.TemplateLiteral(['icon-[', Schema.String, ']']),
  label: ShellLabelSchema,
  moduleId: ModuleIdSchema,
  order: Schema.Finite.check(Schema.isInt()),
  /** The destination page's code, so the browser can load it while idle without reading anything. */
  remote: Schema.optionalKey(ModuleFederationTargetSchema),
  requiresCapability: Schema.optional(ShellNavigationCapabilitySchema),
  state: Schema.Literals(['active', 'deprecated', 'read_only']),
  unavailable: Schema.Boolean,
  writable: Schema.Boolean,
});

/** A public component a module offers as the Home summary (see the core `home` placement). */
export const ShellHomeComponentSchema = Schema.Struct({
  entrypointKey: EntrypointKeySchema,
  moduleId: ModuleIdSchema,
  order: Schema.Finite.check(Schema.isInt()),
  requiresModules: Schema.Array(ModuleIdSchema),
});
export type ShellHomeComponent = typeof ShellHomeComponentSchema.Type;

/**
 * A public component a module offers on the Integrace card of one connector partner's integrations (see the core
 * `integration` placement). The Shell picks it by the partner kind of the integration, never by module.
 */
export const ShellIntegrationComponentSchema = Schema.Struct({
  connectorPartner: ConnectorPartnerKindSchema,
  entrypointKey: EntrypointKeySchema,
  moduleId: ModuleIdSchema,
});
export type ShellIntegrationComponent = typeof ShellIntegrationComponentSchema.Type;

export const ShellUnavailableDeploymentSchema = Schema.Union([
  Schema.Struct({
    appId: AppIdSchema,
    status: Schema.Literals(['disabled', 'revoked']),
  }),
  Schema.Struct({
    appId: AppIdSchema,
    reason: Schema.Literals(['incompatible', 'timeout', 'unavailable']),
    status: Schema.Literal('unavailable'),
  }),
]);

export const ShellCompositionSchema = Schema.Union([
  Schema.Struct({
    navigation: Schema.Tuple([]),
    state: Schema.Literal('access_blocked'),
  }),
  Schema.Struct({
    navigation: Schema.Tuple([]),
    state: Schema.Literal('selection_required'),
  }),
  Schema.Struct({
    compositionRevision: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
    /**
     * Deployments whose module access is definitely denied to the principal in the current company. Browser hint
     * only (the gateway skips optional reads of them); every module still authorizes each request itself.
     */
    deniedAppIds: Schema.Array(AppIdSchema),
    /**
     * Module deployments a document of this person may call: every available deployment of the release except the
     * denied ones. The Shell obtains their gateway assertions for the document in one batch.
     */
    gatewayAudiences: Schema.Array(AppIdSchema),
    /** Home summary components of modules the person may open, lowest order first. */
    homeComponents: Schema.Array(ShellHomeComponentSchema),
    /** Integrace card components of modules the person may open, at most one per connector partner. */
    integrationComponents: Schema.Array(ShellIntegrationComponentSchema),
    navigation: Schema.Array(ShellNavigationItemSchema),
    /**
     * Present when the gate admits the person to the global search (`core.shell.resources.search`), asked as the search
     * read is. Absent, the frame offers no search box, so it never sends a search the person would be refused.
     */
    search: Schema.optionalKey(Schema.Literal(true)),
    state: Schema.Literal('available'),
    unavailableDeployments: Schema.Array(ShellUnavailableDeploymentSchema),
    /** What the selected company says about itself on the Shell's welcome page; absent when it provides no text. */
    welcome: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400))),
  }),
]);

export const ShellCompositionRequestSchema = Schema.Struct({
  compositionRevision: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u))),
});

/** A Shell document's tenant choices; when they cannot be read, only the current tenant is shown. */
export const ShellDocumentTenantsSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('available'), tenants: Schema.Array(AvailableTenantSchema) }),
  Schema.Struct({ state: Schema.Literals(['authentication_required', 'unavailable']) }),
]);

/** A Shell document's composition, or why the document cannot show one. */
export const ShellDocumentCompositionSchema = Schema.Union([
  ShellCompositionSchema,
  Schema.Struct({ state: Schema.Literals(['reload_required', 'unavailable']) }),
]);

const moduleTargetSelectorFields = {
  canonicalPath: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40_000))),
  entrypointKey: Schema.optionalKey(EntrypointKeySchema),
  moduleId: Schema.optionalKey(ModuleIdSchema),
};
const selectsOneModuleTarget = ({
  canonicalPath,
  entrypointKey,
  moduleId,
}: {
  readonly canonicalPath?: string;
  readonly entrypointKey?: string;
  readonly moduleId?: string;
}) =>
  (canonicalPath === undefined) !== (moduleId === undefined) &&
  (canonicalPath === undefined || entrypointKey === undefined)
    ? undefined
    : 'select either a canonical path or a module target';
const moduleRevisionSchema = Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u));

/** One page of the release: a canonical path, or a module with an optional page entrypoint. */
export const ModuleTargetSelectorSchema = Schema.Struct(moduleTargetSelectorFields).check(
  Schema.makeFilter(selectsOneModuleTarget),
);

/** The languages an owner renders a module page document in. */
const DocumentLanguageSchema = Schema.Literals(['cs', 'en']);

export const ShellDocumentContextRequestSchema = Schema.Struct({
  ...ShellCompositionRequestSchema.fields,
  /** A module page's document language: its resolved target carries the owner's server-rendered page in it. */
  documentLanguage: Schema.optionalKey(DocumentLanguageSchema),
  /** Only Home documents need their first authorized component resolved. */
  home: Schema.optionalKey(Schema.Literal(true)),
  /** A module page's document resolves its page target in the same read, against the same captured release. */
  target: Schema.optionalKey(ModuleTargetSelectorSchema),
});
export type ShellDocumentContextRequest = typeof ShellDocumentContextRequestSchema.Type;

export const ResolveModuleTargetPayloadSchema = Schema.Struct({
  ...moduleTargetSelectorFields,
  /** The document's pinned release; without it the current release answers and the caller compares its revision. */
  compositionRevision: Schema.optionalKey(moduleRevisionSchema),
  /** A document request: the owner's server-rendered page travels with the target, in this language. */
  documentLanguage: Schema.optionalKey(DocumentLanguageSchema),
}).check(Schema.makeFilter(selectsOneModuleTarget));

/** A menu holds far fewer destinations; this only bounds a pathological batch. */
export const MODULE_TARGET_BATCH_LIMIT = 64;

/** The targets the browser needs at once (every menu destination it prepares), resolved in one request. */
export const ResolveModuleTargetsPayloadSchema = Schema.Struct({
  compositionRevision: Schema.optionalKey(moduleRevisionSchema),
  targets: Schema.Array(ModuleTargetSelectorSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MODULE_TARGET_BATCH_LIMIT),
  ),
});

export const ResolvedModuleTargetSchema = Schema.Struct({
  appId: AppIdSchema,
  componentKey: ComponentKeySchema,
  compositionRevision: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  entrypointKey: EntrypointKeySchema,
  federation: ModuleFederationTargetSchema,
  initialPage: Schema.optionalKey(ModuleElementSchema),
  moduleId: ModuleIdSchema,
  routeParameters: Schema.Record(Schema.String, Schema.String),
  writable: Schema.Boolean,
});

export const ShellHomeContributionSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('ready'), target: ResolvedModuleTargetSchema }),
  Schema.Struct({ state: Schema.Literals(['forbidden', 'unavailable']) }),
]);
export type ShellHomeContribution = typeof ShellHomeContributionSchema.Type;

export const ShellDocumentHomeSchema = Schema.Struct({
  contribution: ShellHomeContributionSchema,
  welcome: Schema.optionalKey(Schema.String),
});
export type ShellDocumentHome = typeof ShellDocumentHomeSchema.Type;

export const ResourceRefSchema = Schema.Struct({
  moduleId: ModuleIdSchema,
  resourceId: ResourceIdSchema,
  resourceType: Schema.String.check(Schema.isMinLength(3)),
  tenantId: Schema.optionalKey(TenantIdSchema),
});

export const ShellResourceRequestSchema = Schema.Struct({
  ...ResourceRefSchema.fields,
  compositionRevision: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
});

/*
 * The one discovery wire contract of OntOS Search (F-4), browser-safe: the governed read's input and
 * answer are exactly what POST `/shell/search` carries. A hit is a typed resource reference, with its
 * title only when the caller's field grants show it (O17); never an owner document.
 */

/** The longest client-held continuation the module opens; anything longer is refused unread. */
export const ONTOS_SEARCH_MAX_CURSOR_LENGTH = 8192;
const MAX_SEARCH_QUERY_LENGTH = 200;
/** Titles and reasons: at most the 300 characters a Core resource id holds. */
const MAX_SEARCH_TEXT_LENGTH = 300;

const searchText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_SEARCH_TEXT_LENGTH));
const searchContinuation = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(ONTOS_SEARCH_MAX_CURSOR_LENGTH),
  Schema.isPattern(/^[\w-]+$/u),
);

/** The commercial relationship role a search may narrow a Party to. */
const PartyRoleSchema = Schema.Literals(['CUSTOMER', 'SUPPLIER']);

/**
 * One discovery request: the staff query text, the Party filters a request may carry (refused: the
 * unified corpus evaluates no such predicate) and the opaque continuation `next` of the previous page
 * of the same request.
 */
export const OntosSearchRequestSchema = Schema.Struct({
  cursor: Schema.optionalKey(searchContinuation),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  query: Schema.String.check(Schema.isMaxLength(MAX_SEARCH_QUERY_LENGTH)),
  role: Schema.optionalKey(PartyRoleSchema),
});
export type OntosSearchRequest = typeof OntosSearchRequestSchema.Type;

/** The POST `/shell/search` payload and governed read input: the request and the composition revision the Shell checks. */
export const OntosSearchReadInputSchema = Schema.Struct({
  ...OntosSearchRequestSchema.fields,
  compositionRevision: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
});
export type OntosSearchReadInput = typeof OntosSearchReadInputSchema.Type;

/**
 * Why a unit the caller can see is not (fully) searched:
 * - the module's adoption: `blocked` (with the reason), `exact-lookup-only`, `nothing-to-search`;
 * - this caller's answer: `caller-unsupported` (the caller's list access or field coverage cannot
 *   be evaluated over the unit's entries), `selection-required` (the unit lists records per company
 *   and no company is selected), `not-ready` (the authorized unit has no serving corpus generation).
 */
export const ONTOS_SEARCH_REPORT_STATES = [
  'blocked',
  'caller-unsupported',
  'exact-lookup-only',
  'not-ready',
  'nothing-to-search',
  'selection-required',
] as const;
export const OntosSearchReportStateSchema = Schema.Literals(ONTOS_SEARCH_REPORT_STATES);
export type OntosSearchReportState = typeof OntosSearchReportStateSchema.Type;

/** One unit (or whole module) the answer does not cover for this caller, with the reason. */
export const OntosSearchUnitReportSchema = Schema.Struct({
  moduleId: ModuleIdSchema,
  reason: Schema.optionalKey(searchText),
  /** Absent when the whole module is reported. */
  resourceType: Schema.optionalKey(searchText),
  state: OntosSearchReportStateSchema,
});
export type OntosSearchUnitReport = typeof OntosSearchUnitReportSchema.Type;

/**
 * Where a record opens, as its owner declared it: a page of the owning module (its path without the locale, and the
 * query that selects the record), or the Shell's record view of the owner's detail read.
 */
export const ShellRecordDestinationSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('page'),
    path: Schema.String.check(Schema.isMaxLength(2000), Schema.isPattern(/^\/[^/\\]/u)),
    search: Schema.optionalKey(Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(1000)))),
  }),
  Schema.Struct({ kind: Schema.Literal('record-view') }),
]);
export type ShellRecordDestination = typeof ShellRecordDestinationSchema.Type;

/**
 * One result row: a resource reference, with its title only when the caller's field grants show it. `context` is the
 * owner's one line that tells records of the same title apart (a due date, a customer, a status); it is shown with
 * the title and hidden with it.
 */
export const OntosSearchResultSchema = Schema.Struct({
  context: Schema.optionalKey(searchText),
  kind: Schema.Literal('resource'),
  /** Absent for a record kind no page opens. */
  opens: Schema.optionalKey(ShellRecordDestinationSchema),
  ref: ResourceRefSchema,
  title: Schema.optionalKey(searchText),
});
export type OntosSearchResult = typeof OntosSearchResultSchema.Type;

/**
 * The answer of one discovery page. `total` is the exact number of hits over the caller's whole
 * current authorized population, equal on every page (never the remaining rows); it is absent when
 * that population holds a unit whose owner decides each record's visibility, because only the owner
 * knows how many candidates the caller may see. `next` is the continuation after the last hit and is
 * absent exactly on the last page (a short page with `next` means more hits may follow); `partial`
 * is true exactly when a returned report other than `nothing-to-search` names coverage the caller lacks.
 */
export const OntosSearchResponseSchema = Schema.Struct({
  next: Schema.optionalKey(searchContinuation),
  partial: Schema.Boolean,
  reports: Schema.Array(OntosSearchUnitReportSchema),
  results: Schema.Array(OntosSearchResultSchema),
  total: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type OntosSearchResponse = typeof OntosSearchResponseSchema.Type;

/** The most suggestions one typeahead answer carries. */
export const ONTOS_SEARCH_MAX_SUGGESTIONS = 8;

/**
 * The POST `/shell/search-suggestions` payload: the typeahead text of the Shell search bar. It is
 * the same governed read as discovery (`core.shell.search`), with the same access decision over the
 * same unified staff corpus; `purpose` selects the short answer without a total or continuation.
 */
export const OntosSearchSuggestionsReadInputSchema = Schema.Struct({
  compositionRevision: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  purpose: Schema.Literal('suggestions'),
  query: Schema.String.check(Schema.isMaxLength(MAX_SEARCH_QUERY_LENGTH)),
});
export type OntosSearchSuggestionsReadInput = typeof OntosSearchSuggestionsReadInputSchema.Type;

/** The typeahead answer: the best caller-visible hits, each a reference with its title when shown. */
export const OntosSearchSuggestionsResponseSchema = Schema.Struct({
  suggestions: Schema.Array(OntosSearchResultSchema).check(Schema.isMaxLength(ONTOS_SEARCH_MAX_SUGGESTIONS)),
});
export type OntosSearchSuggestionsResponse = typeof OntosSearchSuggestionsResponseSchema.Type;

/** The governed read's input: a typeahead request or a discovery request. */
export const OntosSearchGovernedInputSchema = Schema.Union([
  OntosSearchSuggestionsReadInputSchema,
  OntosSearchReadInputSchema,
]);
export type OntosSearchGovernedInput = typeof OntosSearchGovernedInputSchema.Type;

/** The governed read's answer: a discovery page or a typeahead answer. */
export const OntosSearchGovernedResultSchema = Schema.Union([
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
]);
export type OntosSearchGovernedResult = typeof OntosSearchGovernedResultSchema.Type;

const searchTitle = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/**
 * A provider names at most this many resource types in one search request. The Shell validates the names against the
 * admitted search surface; the list narrows work, it never grants access to a module or a record.
 */
export const SHELL_SEARCH_MAX_RESOURCE_TYPES = 64;

/**
 * Optional wire relevance from a trusted current owner's verified exact evidence. A higher score is better; it is
 * never a raw rank tier, and an owner that cannot verify an exact match omits it instead of inventing a score.
 */
export const ShellSearchRelevanceSchema = Schema.Struct({
  score: Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 0 })),
  version: Schema.Literal('1'),
});

/** Local identity and current approved labels, meaningful only under the owner's qualified product ref. */
export const ShellSearchMatchedVariantSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  name: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
  sku: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
});

/** Shape/scope check only; the current owner remains responsible for authorizing and verifying the leaf. */
export const shellSearchMatchedVariantHasQualifiedRef = (value: {
  readonly ref: typeof ResourceRefSchema.Type;
  readonly selectedLegalEntityId?: string;
}): boolean => {
  if (value.selectedLegalEntityId === undefined) {
    return false;
  }
  const prefix = `${value.selectedLegalEntityId}.`;
  return (
    value.ref.tenantId !== undefined &&
    value.ref.resourceId.startsWith(prefix) &&
    value.ref.resourceId.length > prefix.length
  );
};

const ShellSearchResultSchema = Schema.Union([
  Schema.Struct({
    archived: Schema.optionalKey(Schema.Boolean),
    kind: Schema.Literal('resource'),
    matchedVariant: Schema.optionalKey(ShellSearchMatchedVariantSchema),
    ref: ResourceRefSchema,
    relevance: Schema.optionalKey(ShellSearchRelevanceSchema),
    selectedLegalEntityId: Schema.optionalKey(LegalEntityIdSchema),
    /** Owner-approved identifying context only; never raw match terms or private owner fields. */
    subtitle: Schema.optionalKey(searchTitle),
    title: searchTitle,
  }).check(
    Schema.makeFilter((result) =>
      result.matchedVariant === undefined || shellSearchMatchedVariantHasQualifiedRef(result)
        ? undefined
        : 'Variant metadata requires a qualified parent ref in the selected company',
    ),
  ),
  Schema.Struct({
    archived: Schema.Boolean,
    kind: Schema.Literal('party'),
    matchedViaAlias: Schema.Boolean,
    ref: ResourceRefSchema,
    relevance: Schema.optionalKey(ShellSearchRelevanceSchema),
    // The Party name is a governed field: a caller without it receives the row without its title (O17, O58).
    title: Schema.optionalKey(searchTitle),
  }),
  Schema.Struct({
    collision: Schema.optionalKey(
      Schema.Struct({
        counterpartyRefs: Schema.Array(ResourceRefSchema),
        kind: Schema.Literal('CANONICAL_PARTY_COUNTERPARTY_COLLISION'),
      }),
    ),
    currentRoles: Schema.Array(PartyRoleSchema),
    kind: Schema.Literal('counterparty'),
    legalEntity: Schema.Struct({
      legalEntityId: LegalEntityIdSchema,
      tenantId: TenantIdSchema,
    }),
    party: Schema.Struct({
      archived: Schema.Boolean,
      matchedViaAlias: Schema.Boolean,
      ref: ResourceRefSchema,
      title: Schema.optionalKey(searchTitle),
    }),
    ref: ResourceRefSchema,
    relevance: Schema.optionalKey(ShellSearchRelevanceSchema),
    title: Schema.optionalKey(searchTitle),
  }),
]);

export const ShellSearchPayloadSchema = Schema.Struct({
  compositionRevision: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  query: CoreSearchQueryTextSchema,
  /**
   * Absent asks every eligible admitted type; an empty list asks for the release-bound admitted presentation inventory
   * with no owner dispatch; unknown or unadmitted names are rejected.
   */
  resourceTypes: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))).check(
      Schema.isMaxLength(SHELL_SEARCH_MAX_RESOURCE_TYPES),
    ),
  ),
  role: Schema.optionalKey(PartyRoleSchema),
});

/** Exact captured owner pages, not executable navigation supplied by a result or a browser caller. */
export const ShellSearchPresentationPageSchema = Schema.Struct({
  ownerModuleId: ModuleIdSchema,
  pageKey: CoreShellStableKeySchema,
  routePath: CoreShellPageRoutePathSchema,
});

const systemSearchMetadataConflicts = (
  business: typeof CoreSearchPresentationCatalogSchema.Type,
  system: typeof CoreSystemSearchPresentationSchema.Type | undefined,
): boolean => {
  if (system === undefined) {
    return false;
  }
  return business.entries.some((entry) =>
    ['family', 'group'].some((key) => {
      const systemMetadata = key === 'family' ? system.family : system.group;
      const businessMetadata = key === 'family' ? entry.presentation.family : entry.presentation.group;
      return (
        systemMetadata.key === businessMetadata.key &&
        (systemMetadata.icon !== businessMetadata.icon ||
          systemMetadata.order !== businessMetadata.order ||
          systemMetadata.label.cs !== businessMetadata.label.cs ||
          systemMetadata.label.en !== businessMetadata.label.en)
      );
    }),
  );
};

/** Shared once per response; record interpreters resolve page keys only inside this captured inventory. */
export const ShellSearchPresentationInventorySchema = Schema.Struct({
  business: CoreSearchPresentationCatalogSchema,
  pages: Schema.Array(ShellSearchPresentationPageSchema).check(
    Schema.isMaxLength(CORE_SEARCH_PRESENTATION_MAX_ENTRIES * (CORE_SEARCH_PRESENTATION_MAX_AGENDA_PAGES + 1)),
  ),
  system: Schema.optionalKey(CoreSystemSearchPresentationSchema),
})
  .check(
    Schema.makeFilter((inventory) => {
      const pages = new Map(inventory.pages.map((page) => [`${page.ownerModuleId}:${page.pageKey}`, page]));
      if (pages.size !== inventory.pages.length) {
        return 'Search presentation pages must have unique owner/page bindings';
      }
      if (systemSearchMetadataConflicts(inventory.business, inventory.system)) {
        return 'Business and system presentation metadata conflicts for a shared key';
      }
      const referenced = new Set<string>();
      for (const entry of inventory.business.entries) {
        const { record } = entry.presentation;
        const agendaKeys = entry.presentation.agendaPageKeys ?? [];
        for (const pageKey of [...agendaKeys, ...(record === undefined ? [] : [record.pageKey])]) {
          const key = `${entry.ownerModuleId}:${pageKey}`;
          const page = pages.get(key);
          if (page === undefined) {
            return 'Search presentation references an unresolved same-owner page';
          }
          referenced.add(key);
          const parameters = coreShellRouteParameterNames(page.routePath);
          if (agendaKeys.includes(pageKey) && parameters.length !== 0) {
            return 'Search agendas must not require record parameters';
          }
          if (
            record?.pageKey === pageKey &&
            (record.selector.kind === 'path'
              ? parameters.length !== 1 || parameters[0] !== record.selector.parameterName
              : parameters.length !== 0)
          ) {
            return 'Search selector must match its exact captured page parameters';
          }
        }
      }
      return referenced.size === pages.size ? undefined : 'Search presentation inventory contains unbound pages';
    }),
  )
  .annotate({ parseOptions: { onExcessProperty: 'error' } });
export type ShellSearchPresentationInventory = typeof ShellSearchPresentationInventorySchema.Type;

export const ShellSearchResponseSchema = Schema.Struct({
  partial: Schema.Boolean,
  presentation: Schema.optionalKey(ShellSearchPresentationInventorySchema),
  results: Schema.Array(ShellSearchResultSchema),
}).check(
  Schema.makeFilter((response) => {
    const invalidScope = response.results.some((row) => {
      if (row.kind !== 'resource') {
        return false;
      }
      const entries =
        response.presentation?.business.entries.filter(
          (entry) => entry.ownerModuleId === row.ref.moduleId && entry.resourceType === row.ref.resourceType,
        ) ?? [];
      const invalidTenant =
        row.selectedLegalEntityId === undefined
          ? row.ref.tenantId === undefined ||
            entries.length === 0 ||
            entries.some((entry) => entry.presentation.scope !== 'tenant')
          : entries.some((entry) => entry.presentation.scope === 'tenant');
      const invalidRefinement =
        row.matchedVariant !== undefined &&
        !entries.some((entry) => entry.presentation.refinement?.kind === 'matched_variant');
      return invalidTenant || invalidRefinement;
    });
    return invalidScope ? 'Resource scope or refinement is not declared by the exact captured provider' : undefined;
  }),
);

export const ShellResourceDetailFieldSchema = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  value: Schema.String.check(Schema.isMaxLength(2000)),
});

export const ShellTimelineEntrySchema = Schema.Struct({
  occurredAt: Schema.DateTimeUtcFromString,
  summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  timelineEntryId: TimelineEntryIdSchema,
});

export const ShellResourceDetailResponseSchema = Schema.Struct({
  detail: Schema.Struct({
    fields: Schema.Array(ShellResourceDetailFieldSchema),
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  }),
  media: Schema.Struct({
    enabled: Schema.Boolean,
    reason: Schema.Literals(['absent', 'available', 'forbidden', 'read_only', 'unavailable']),
  }),
  presentation: Schema.optionalKey(ShellSearchPresentationInventorySchema),
  projectionLagging: Schema.Boolean,
  ref: ResourceRefSchema,
  timeline: Schema.Array(ShellTimelineEntrySchema),
});

/** Catalog support only, never a statement about whether the requested record exists. */
export const ShellResourceResponseSchema = Schema.Union([
  ShellResourceDetailResponseSchema,
  Schema.Struct({
    outcome: Schema.Literal('detail_not_supported'),
    presentation: Schema.optionalKey(ShellSearchPresentationInventorySchema),
    ref: ResourceRefSchema,
  }),
]);

export const MediaAttachmentResponseSchema = Schema.Struct({
  attached: Schema.Literal(true),
});

export const InvalidCredentialsProblemSchema = makeProblemDetailsSchema('InvalidCredentialsProblem', 401);

export const OntosIdentityForbiddenProblemSchema = makeProblemDetailsSchema('OntosIdentityForbiddenProblem', 403);

export const AuthenticationUnavailableProblemSchema = makeProblemDetailsSchema('AuthenticationUnavailableProblem', 503);

export const AuthenticationInternalProblemSchema = makeProblemDetailsSchema('AuthenticationInternalProblem', 500);

export const TenantAuthenticationRequiredProblemSchema = makeProblemDetailsSchema(
  'TenantAuthenticationRequiredProblem',
  401,
);

export const TenantAccessForbiddenProblemSchema = makeProblemDetailsSchema('TenantAccessForbiddenProblem', 403);

export const TenantCapabilityUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'TenantCapabilityUnavailableProblem',
  503,
);

export const TenantInternalProblemSchema = makeProblemDetailsSchema('TenantInternalProblem', 500);

export const LegalEntityAccessForbiddenProblemSchema = makeProblemDetailsSchema(
  'LegalEntityAccessForbiddenProblem',
  403,
);

export const ShellAuthenticationRequiredProblemSchema = makeProblemDetailsSchema(
  'ShellAuthenticationRequiredProblem',
  401,
);

export const ShellTargetForbiddenProblemSchema = makeProblemDetailsSchema('ShellTargetForbiddenProblem', 403);

export const ShellTargetNotFoundProblemSchema = makeProblemDetailsSchema('ShellTargetNotFoundProblem', 404);

export const ShellSelectionRequiredProblemSchema = makeProblemDetailsSchema('ShellSelectionRequiredProblem', 409);

export const ShellReloadRequiredProblemSchema = makeProblemDetailsSchema('ShellReloadRequiredProblem', 409);

export const ShellPolicyConflictProblemSchema = makeProblemDetailsSchema('ShellPolicyConflictProblem', 409);

export const ShellPolicyUnprocessableProblemSchema = makeProblemDetailsSchema('ShellPolicyUnprocessableProblem', 422);

/**
 * A search continuation that is not this caller's continuation of this request under its current
 * access (stale, foreign or of a population that no longer exists): restart from the first page.
 * Distinct from a refused filter (`ShellPolicyUnprocessableProblem`) and from an outage (503).
 */
export const ShellSearchRestartRequiredProblemSchema = makeProblemDetailsSchema(
  'ShellSearchRestartRequiredProblem',
  422,
  { reason: Schema.Literal('cursor') },
);

export const ShellInvalidRequestProblemSchema = makeProblemDetailsSchema('ShellInvalidRequestProblem', 400);

export const ShellPreconditionRequiredProblemSchema = makeProblemDetailsSchema('ShellPreconditionRequiredProblem', 428);

export const ShellCapabilityUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'ShellCapabilityUnavailableProblem',
  503,
);

export const ShellInternalProblemSchema = makeProblemDetailsSchema('ShellInternalProblem', 500);

/**
 * A document's page target, read against the document's captured release: resolved, a tenant page that still needs a
 * selected company, or the problem the separate target read would answer.
 */
export const ShellDocumentTargetSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('resolved'), target: ResolvedModuleTargetSchema }),
  Schema.Struct({ state: Schema.Literal('selection_required') }),
  Schema.Struct({
    problem: Schema.Union([
      ShellAuthenticationRequiredProblemSchema,
      ShellTargetForbiddenProblemSchema,
      ShellTargetNotFoundProblemSchema,
      ShellPolicyConflictProblemSchema,
      ShellPolicyUnprocessableProblemSchema,
      ShellCapabilityUnavailableProblemSchema,
      ShellInternalProblemSchema,
    ]),
    state: Schema.Literal('failed'),
  }),
]);
export type ShellDocumentTarget = typeof ShellDocumentTargetSchema.Type;

/**
 * One session resolution supplies a document's context. Home additionally receives its governed component target (or
 * welcome), so hydration can load the remote without another authenticated BFF request; a module page receives its
 * page target. Each part keeps its own outcome. Signed-out or unselected sessions get no Home or page target.
 */
export const ShellDocumentContextSchema = Schema.Struct({
  /** The people-administration hint; absent when its check could not answer (or for a document without company). */
  canManagePeople: Schema.optionalKey(Schema.Boolean),
  composition: Schema.optionalKey(ShellDocumentCompositionSchema),
  /** Captured release identity only; tenant authentication gains no company or navigation capability. */
  compositionRevision: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u))),
  home: Schema.optionalKey(ShellDocumentHomeSchema),
  legalEntities: Schema.optionalKey(AvailableLegalEntitiesResponseSchema),
  session: CurrentSessionSchema,
  target: Schema.optionalKey(ShellDocumentTargetSchema),
  /** Present when the tenant-context switcher check could not answer; `legalEntities` then says "not available". */
  tenantContextUnavailable: Schema.optionalKey(Schema.Literal(true)),
  tenants: Schema.optionalKey(ShellDocumentTenantsSchema),
  /** The signed-in tenant's effective theme; absent for a signed-out document or when it could not be read. */
  theme: Schema.optionalKey(TenantThemeResponseSchema),
});
export type ShellDocumentContext = typeof ShellDocumentContextSchema.Type;
/** A byte upload that did not state its exact Content-Length: no body is read for it. */
export const ShellLengthRequiredProblemSchema = makeProblemDetailsSchema('ShellLengthRequiredProblem', 411);
/** The content of a Media Asset was disposed of: the asset still exists, its bytes may not be read or written. */
export const ShellContentErasedProblemSchema = makeProblemDetailsSchema('ShellContentErasedProblem', 410);
export const ShellRateLimitedProblemSchema = makeProblemDetailsSchema('ShellRateLimitedProblem', 429, {
  retryAfterSeconds: Schema.Finite,
});

/**
 * Each target's answer, in the order asked: the resolved target, or the problem the single-target read answers for
 * it. Failures that concern the whole request (session, release) fail the request instead.
 */
export const ResolvedModuleTargetsSchema = Schema.Struct({
  outcomes: Schema.Array(
    Schema.Union([
      Schema.Struct({ state: Schema.Literal('resolved'), target: ResolvedModuleTargetSchema }),
      Schema.Struct({
        problem: Schema.Union([
          ShellAuthenticationRequiredProblemSchema,
          ShellTargetForbiddenProblemSchema,
          ShellTargetNotFoundProblemSchema,
          ShellPolicyConflictProblemSchema,
          ShellPolicyUnprocessableProblemSchema,
          ShellCapabilityUnavailableProblemSchema,
          ShellInternalProblemSchema,
        ]),
        state: Schema.Literal('failed'),
      }),
    ]),
  ),
});

const identityErrors = [
  ShellAuthenticationRequiredProblemSchema,
  ShellTargetForbiddenProblemSchema,
  ShellTargetNotFoundProblemSchema,
  ShellInvalidRequestProblemSchema,
  ShellPreconditionRequiredProblemSchema,
  ShellPolicyConflictProblemSchema,
  ShellPolicyUnprocessableProblemSchema,
  ShellRateLimitedProblemSchema,
  ShellCapabilityUnavailableProblemSchema,
  ShellInternalProblemSchema,
] as const;

/** Agent endpoints authenticate with the agent's API key (Better Auth), like /auth/api-key/gateway-context. */
const AgentApiKeyHeadersSchema = Schema.Struct({
  'x-api-key': Schema.optionalKey(Schema.String),
});
export const AgentActionRequestHeadersSchema = Schema.Struct({
  'idempotency-key': Schema.requiredKey(IdentityRequestHeadersSchema.fields['idempotency-key']),
});
export const AgentProposalRequestHeadersSchema = Schema.Struct({
  ...AgentApiKeyHeadersSchema.fields,
  ...AgentActionRequestHeadersSchema.fields,
});
export const AgentOwnProposalsRequestSchema = Schema.Struct({ legalEntityId: LegalEntityIdSchema });

/**
 * Server rendering's one read per Shell document, a no-store POST. It issues no gateway assertions: the browser obtains
 * them in one batch from `auth/gateway-contexts`.
 */
export const ShellDocumentContextApiGroup = HttpApiGroup.make('documentContext').add(
  HttpApiEndpoint.post('documentContext', '/shell/document-context', {
    error: [
      InvalidCredentialsProblemSchema,
      OntosIdentityForbiddenProblemSchema,
      AuthenticationUnavailableProblemSchema,
      AuthenticationInternalProblemSchema,
    ],
    payload: ShellDocumentContextRequestSchema,
    success: ShellDocumentContextSchema,
  }),
);

const mediaActionErrors = [...identityErrors, ShellContentErasedProblemSchema] as const;
const mediaUploadErrors = [...mediaActionErrors, ShellLengthRequiredProblemSchema] as const;

/**
 * What a client is told when its bytes are stored and sealed: the asset is `ready`, with the size and SHA-256 of
 * the stored bytes. It is the only success of an upload and carries no storage value.
 */
const MediaAssetIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('MediaAssetId'));
const MediaTenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId'));

export const MediaBytesUploadedResponseSchema = Schema.Struct({
  byteSize: Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 })),
  contentSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  mediaAssetRef: Schema.Struct({
    moduleId: Schema.Literal('core.media'),
    resourceId: Schema.toEncoded(MediaAssetIdSchema),
    resourceType: Schema.Literal('core.media.asset'),
    tenantId: Schema.toEncoded(MediaTenantIdSchema),
  }),
  processingStatus: Schema.Literal('ready'),
});

export const ShellAuthenticationApi = HttpApi.make('shellAuthenticationApi')
  .add(
    HttpApiGroup.make('authentication')
      .add(
        HttpApiEndpoint.post('signIn', '/auth/sign-in', {
          error: [
            InvalidCredentialsProblemSchema,
            OntosIdentityForbiddenProblemSchema,
            ShellRateLimitedProblemSchema,
            AuthenticationUnavailableProblemSchema,
            AuthenticationInternalProblemSchema,
          ],
          payload: SignInPayloadSchema,
          success: SignInResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.get('currentSession', '/auth/session', {
          error: [
            InvalidCredentialsProblemSchema,
            OntosIdentityForbiddenProblemSchema,
            AuthenticationUnavailableProblemSchema,
            AuthenticationInternalProblemSchema,
          ],
          success: CurrentSessionSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('signOut', '/auth/sign-out', {
          error: [
            InvalidCredentialsProblemSchema,
            OntosIdentityForbiddenProblemSchema,
            AuthenticationUnavailableProblemSchema,
            AuthenticationInternalProblemSchema,
          ],
          success: SignOutResponseSchema,
        }),
      ),
  )
  .add(
    HttpApiGroup.make('identity')
      .add(
        HttpApiEndpoint.post('configureDemoCompanies', '/auth/identity/demo-companies', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: ConfigureDemoCompaniesPayloadSchema,
          success: ConfigureDemoCompaniesResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('demoAccountCapability', '/auth/identity/demo-accounts/capability', {
          error: identityErrors,
          payload: DemoAccountListPayloadSchema,
          success: DemoAccountCapabilitySchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('createNonHumanPrincipal', '/auth/identity/principals', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: CreateNonHumanPrincipalPayloadSchema,
          success: PrincipalMutationResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('changePrincipalStatus', '/auth/identity/principal-status', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: ChangePrincipalStatusPayloadSchema,
          success: PrincipalMutationResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('changeSystemWorkloadEnrollment', '/auth/identity/system-workload-enrollments', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: ChangeSystemWorkloadEnrollmentPayloadSchema,
          success: SystemWorkloadEnrollmentResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('registerIntegrationWorkloads', '/auth/identity/integration-workloads', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: RegisterIntegrationWorkloadsPayloadSchema,
          success: RegisterIntegrationWorkloadsResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('issueSelfApiKey', '/auth/identity/api-keys/self', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: IssueApiKeyPayloadSchema,
          success: ApiKeyIssueResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('listSelfApiKeys', '/auth/identity/api-keys/self/list', {
          error: identityErrors,
          payload: IdentityListPayloadSchema,
          success: SelfApiKeyListResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('issueManagedApiKey', '/auth/identity/api-keys/managed', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: IssueManagedApiKeyPayloadSchema,
          success: ManagedApiKeyIssueResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('listManagedApiKeys', '/auth/identity/api-keys/managed/list', {
          error: identityErrors,
          payload: ManagedApiKeyListPayloadSchema,
          success: ManagedApiKeyListResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('setSelfApiKeyStatus', '/auth/identity/api-keys/self/status', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: SetApiKeyStatusPayloadSchema,
          success: ApiKeyLifecycleResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('setManagedApiKeyStatus', '/auth/identity/api-keys/managed/status', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: SetManagedApiKeyStatusPayloadSchema,
          success: ApiKeyLifecycleResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('rotateSelfApiKey', '/auth/identity/api-keys/self/rotate', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: RotateApiKeyPayloadSchema,
          success: ApiKeyIssueResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('rotateManagedApiKey', '/auth/identity/api-keys/managed/rotate', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: RotateManagedApiKeyPayloadSchema,
          success: ManagedApiKeyIssueResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('startSupportImpersonation', '/auth/identity/impersonation/start', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: StartSupportImpersonationPayloadSchema,
          success: SupportImpersonationResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('stopSupportImpersonation', '/auth/identity/impersonation/stop', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          success: SupportImpersonationResponseSchema,
        }),
      ),
  )
  .add(
    HttpApiGroup.make('composition')
      .add(
        HttpApiEndpoint.get('shellComposition', '/shell/composition', {
          error: [
            ShellReloadRequiredProblemSchema,
            ShellAuthenticationRequiredProblemSchema,
            ShellTargetForbiddenProblemSchema,
            ShellPolicyConflictProblemSchema,
            ShellPolicyUnprocessableProblemSchema,
            ShellCapabilityUnavailableProblemSchema,
            ShellInternalProblemSchema,
          ],
          query: ShellCompositionRequestSchema,
          success: ShellCompositionSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('resolveModuleTarget', '/shell/module-target', {
          error: [
            ShellReloadRequiredProblemSchema,
            ShellAuthenticationRequiredProblemSchema,
            ShellTargetForbiddenProblemSchema,
            ShellTargetNotFoundProblemSchema,
            ShellPolicyConflictProblemSchema,
            ShellPolicyUnprocessableProblemSchema,
            ShellSelectionRequiredProblemSchema,
            ShellCapabilityUnavailableProblemSchema,
            ShellInternalProblemSchema,
          ],
          payload: ResolveModuleTargetPayloadSchema,
          success: ResolvedModuleTargetSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('resolveModuleTargets', '/shell/module-targets', {
          error: [
            ShellReloadRequiredProblemSchema,
            ShellAuthenticationRequiredProblemSchema,
            ShellTargetForbiddenProblemSchema,
            ShellTargetNotFoundProblemSchema,
            ShellPolicyConflictProblemSchema,
            ShellPolicyUnprocessableProblemSchema,
            ShellSelectionRequiredProblemSchema,
            ShellCapabilityUnavailableProblemSchema,
            ShellInternalProblemSchema,
          ],
          payload: ResolveModuleTargetsPayloadSchema,
          success: ResolvedModuleTargetsSchema,
        }),
      ),
  )
  .add(
    HttpApiGroup.make('legalEntities')
      .add(
        HttpApiEndpoint.get('availableLegalEntities', '/auth/legal-entities', {
          error: [
            TenantAuthenticationRequiredProblemSchema,
            TenantCapabilityUnavailableProblemSchema,
            TenantInternalProblemSchema,
          ],
          success: AvailableLegalEntitiesResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('switchToTenantContext', '/auth/context/tenant', {
          error: [
            TenantAuthenticationRequiredProblemSchema,
            TenantAccessForbiddenProblemSchema,
            TenantCapabilityUnavailableProblemSchema,
            TenantInternalProblemSchema,
          ],
          success: SwitchToTenantContextResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('switchLegalEntity', '/auth/legal-entity/switch', {
          error: [
            TenantAuthenticationRequiredProblemSchema,
            LegalEntityAccessForbiddenProblemSchema,
            TenantCapabilityUnavailableProblemSchema,
            TenantInternalProblemSchema,
          ],
          payload: SwitchLegalEntityPayloadSchema,
          success: SwitchLegalEntityResponseSchema,
        }),
      ),
  )
  .add(
    HttpApiGroup.make('tenants')
      .add(
        HttpApiEndpoint.get('availableTenants', '/auth/tenants', {
          error: [
            TenantAuthenticationRequiredProblemSchema,
            TenantCapabilityUnavailableProblemSchema,
            TenantInternalProblemSchema,
          ],
          success: AvailableTenantsResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('switchTenant', '/auth/tenant/switch', {
          error: [
            TenantAuthenticationRequiredProblemSchema,
            TenantAccessForbiddenProblemSchema,
            TenantCapabilityUnavailableProblemSchema,
            TenantInternalProblemSchema,
          ],
          payload: SwitchTenantPayloadSchema,
          success: SwitchTenantResponseSchema,
        }),
      ),
  )
  .add(
    HttpApiGroup.make('resources')
      .add(
        HttpApiEndpoint.post('search', '/shell/search', {
          error: [
            ShellReloadRequiredProblemSchema,
            ShellAuthenticationRequiredProblemSchema,
            ShellInvalidRequestProblemSchema,
            ShellTargetForbiddenProblemSchema,
            ShellPolicyConflictProblemSchema,
            ShellPolicyUnprocessableProblemSchema,
            ShellSearchRestartRequiredProblemSchema,
            ShellSelectionRequiredProblemSchema,
            ShellCapabilityUnavailableProblemSchema,
            ShellInternalProblemSchema,
          ],
          payload: OntosSearchReadInputSchema,
          success: OntosSearchResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('suggestions', '/shell/search-suggestions', {
          error: [
            ShellReloadRequiredProblemSchema,
            ShellAuthenticationRequiredProblemSchema,
            ShellTargetForbiddenProblemSchema,
            ShellPolicyConflictProblemSchema,
            ShellPolicyUnprocessableProblemSchema,
            ShellSelectionRequiredProblemSchema,
            ShellCapabilityUnavailableProblemSchema,
            ShellInternalProblemSchema,
          ],
          payload: OntosSearchSuggestionsReadInputSchema,
          success: OntosSearchSuggestionsResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('resourceDetail', '/shell/resource', {
          error: [
            ShellReloadRequiredProblemSchema,
            ShellAuthenticationRequiredProblemSchema,
            ShellTargetForbiddenProblemSchema,
            ShellTargetNotFoundProblemSchema,
            ShellPolicyConflictProblemSchema,
            ShellPolicyUnprocessableProblemSchema,
            ShellSelectionRequiredProblemSchema,
            ShellCapabilityUnavailableProblemSchema,
            ShellInternalProblemSchema,
          ],
          payload: ShellResourceRequestSchema,
          success: ShellResourceResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('attachMedia', '/shell/resource/media-attachment', {
          error: [
            ShellReloadRequiredProblemSchema,
            ShellAuthenticationRequiredProblemSchema,
            ShellTargetForbiddenProblemSchema,
            ShellTargetNotFoundProblemSchema,
            ShellPolicyConflictProblemSchema,
            ShellPolicyUnprocessableProblemSchema,
            ShellSelectionRequiredProblemSchema,
            ShellCapabilityUnavailableProblemSchema,
            ShellInternalProblemSchema,
          ],
          payload: ShellResourceRequestSchema,
          success: MediaAttachmentResponseSchema,
        }),
      ),
  )
  // @ontos-codesmith-core-read-api-groups:start

  // @ontos-core-read legal-entity-detail
  .add(
    HttpApiGroup.make('coreReadLegalEntityDetail').add(
      HttpApiEndpoint.post('executeLegalEntityDetail', '/core/reads/legal-entity-detail', {
        error: identityErrors,
        payload: LegalEntityDetailRequestSchema,
        success: LegalEntityDetailResponseSchema,
      }),
    ),
  )

  // @ontos-core-read asset-metadata
  .add(
    HttpApiGroup.make('coreReadAssetMetadata').add(
      HttpApiEndpoint.post('executeAssetMetadata', '/core/reads/asset-metadata', {
        error: identityErrors,
        payload: AssetMetadataRequestSchema,
        success: AssetMetadataResponseSchema,
      }),
    ),
  )

  // @ontos-core-read tenant-theme
  .add(
    HttpApiGroup.make('coreReadTenantTheme').add(
      HttpApiEndpoint.post('executeTenantTheme', '/core/reads/tenant-theme', {
        error: identityErrors,
        payload: TenantThemeRequestSchema,
        success: TenantThemeResponseSchema,
      }),
    ),
  )
  // @ontos-codesmith-core-read-api-groups:end

  // @ontos-codesmith-core-action-api-groups:start

  // @ontos-core-action rename-display-filename
  .add(
    HttpApiGroup.make('coreActionRenameDisplayFilename').add(
      HttpApiEndpoint.post('executeRenameDisplayFilename', '/core/actions/rename-display-filename', {
        error: mediaActionErrors,
        headers: IdentityRequestHeadersSchema,
        payload: RenameDisplayFilenameRequestSchema,
        success: RenameDisplayFilenameResultSchema,
      }),
    ),
  )

  // @ontos-core-action confirm-asset
  .add(
    HttpApiGroup.make('coreActionConfirmAsset').add(
      HttpApiEndpoint.post('executeConfirmAsset', '/core/actions/confirm-asset', {
        error: mediaActionErrors,
        headers: IdentityRequestHeadersSchema,
        payload: ConfirmAssetRequestSchema,
        success: ConfirmAssetResultSchema,
      }),
    ),
  )

  // @ontos-core-action upload-asset
  .add(
    HttpApiGroup.make('coreActionUploadAsset').add(
      HttpApiEndpoint.post('executeUploadAsset', '/core/actions/upload-asset', {
        error: identityErrors,
        headers: IdentityRequestHeadersSchema,
        payload: UploadAssetRequestSchema,
        success: UploadAssetResultSchema,
      }),
    ),
  )

  // @ontos-core-action save-tenant-theme
  .add(
    HttpApiGroup.make('coreActionSaveTenantTheme').add(
      HttpApiEndpoint.post('executeSaveTenantTheme', '/core/actions/save-tenant-theme', {
        error: identityErrors,
        headers: IdentityRequestHeadersSchema,
        payload: SaveTenantThemeRequestSchema,
        success: SaveTenantThemeResultSchema,
      }),
    ),
  )

  // @ontos-core-action attach-tenant-theme
  .add(
    HttpApiGroup.make('coreActionAttachTenantTheme').add(
      HttpApiEndpoint.post('executeAttachTenantTheme', '/core/actions/attach-tenant-theme', {
        error: identityErrors,
        headers: IdentityRequestHeadersSchema,
        payload: AttachTenantThemeRequestSchema,
        success: AttachTenantThemePayloadSchema,
      }),
    ),
  )

  // @ontos-core-action change-document-link
  .add(
    HttpApiGroup.make('coreActionChangeDocumentLink').add(
      HttpApiEndpoint.post('executeChangeDocumentLink', '/core/actions/change-document-link', {
        error: mediaActionErrors,
        headers: IdentityRequestHeadersSchema,
        payload: ChangeDocumentLinkRequestSchema,
        success: ChangeDocumentLinkResultSchema,
      }),
    ),
  )

  // @ontos-core-action grant-public-use
  .add(
    HttpApiGroup.make('coreActionGrantPublicUse').add(
      HttpApiEndpoint.post('executeGrantPublicUse', '/core/actions/grant-public-use', {
        error: mediaActionErrors,
        headers: IdentityRequestHeadersSchema,
        payload: GrantPublicUseRequestSchema,
        success: GrantPublicUseResultSchema,
      }),
    ),
  )

  // @ontos-core-action revoke-public-use
  .add(
    HttpApiGroup.make('coreActionRevokePublicUse').add(
      HttpApiEndpoint.post('executeRevokePublicUse', '/core/actions/revoke-public-use', {
        error: identityErrors,
        headers: IdentityRequestHeadersSchema,
        payload: RevokePublicUseRequestSchema,
        success: RevokePublicUseResultSchema,
      }),
    ),
  )
  // @ontos-codesmith-core-action-api-groups:end

  // Core Media byte delivery (#1443, #1436): a hand-written streaming edge. Its success body is the exact verified
  // bytes of one asset; it carries no storage value, takes only the asset id and runs its own governed
  // `download` Core Read on every request.
  .add(
    HttpApiGroup.make('coreMediaDownload').add(
      HttpApiEndpoint.get('downloadAsset', '/core/media/assets/:mediaAssetId/content', {
        error: mediaActionErrors,
        params: { mediaAssetId: Schema.String.check(Schema.isUUID()) },
        success: HttpApiSchema.StreamUint8Array({ contentType: 'application/octet-stream' }),
      }),
    ),
  )
  // The bytes of one asset a person linked to a business owner's document, for that owner's own deployment (#1791):
  // authenticated by the deployment's module credential, never by a session, and decided by the same `download` Read.
  .add(
    HttpApiGroup.make('coreMediaDocumentDownload').add(
      HttpApiEndpoint.post('downloadDocumentAsset', '/core/media/document-downloads', {
        error: mediaActionErrors,
        headers: Schema.Struct({ 'x-api-key': Schema.optionalKey(Schema.String) }),
        // `statOnly` requires the confirmed object identity as well as the download decision and sends no bytes.
        payload: Schema.Struct({
          documentRef: LinkedDocumentRefSchema,
          mediaAssetRef: MediaAssetRefSchema,
          statOnly: Schema.optionalKey(Schema.Boolean),
        }),
        success: HttpApiSchema.StreamUint8Array({ contentType: 'application/octet-stream' }),
      }),
    ),
  )
  // The image one module stored for its own records (Symmy products): the raw bytes of one raster image, under the
  // deployment's module credential. Core Media reserves, stores, confirms and publishes it as the Tenant's one
  // enrolled `core.media.module-ingest` workload. No payload schema: the handler reads the request stream.
  .add(
    HttpApiGroup.make('coreMediaModuleIngest')
      .add(
        HttpApiEndpoint.put('ingestModuleAsset', '/core/media/module-assets', {
          error: mediaUploadErrors,
          headers: Schema.Struct({
            'content-type': Schema.String,
            'idempotency-key': Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
            'x-api-key': Schema.optionalKey(Schema.String),
            'x-media-content-sha256': Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
            'x-media-file-name': Schema.StringFromUriComponent,
            'x-media-tenant-id': MediaTenantIdSchema,
          }),
          success: Schema.Struct({ mediaAssetRef: MediaAssetRefSchema, publicId: PublicMediaIdSchema }),
        }),
      )
      .add(
        // Publishes again an image the same module stored before: `404` when it can no longer be served.
        HttpApiEndpoint.put('publishModuleAsset', '/core/media/module-assets/:mediaAssetId/public-use', {
          error: mediaUploadErrors,
          headers: Schema.Struct({
            'x-api-key': Schema.optionalKey(Schema.String),
            'x-media-tenant-id': MediaTenantIdSchema,
          }),
          params: Schema.Struct({ mediaAssetId: MediaAssetIdSchema }),
          success: Schema.Struct({ mediaAssetRef: MediaAssetRefSchema, publicId: PublicMediaIdSchema }),
        }),
      ),
  )
  // The Core operations the Shell host serves to modules (#1443 P2). A module reaches them only by relaying its
  // requester as an audience-scoped Bearer assertion, never with a session cookie: one endpoint per operation.
  .add(
    HttpApiGroup.make('coreHostedOperations').add(
      HttpApiEndpoint.post('assetCurrent', '/core/operations/asset-current', {
        error: coreHostedOperationErrors,
        payload: coreOperations.assetCurrent.request,
        success: coreOperations.assetCurrent.response,
      }),
    ),
  )
  .add(
    HttpApiGroup.make('agentPlatform')
      .add(
        HttpApiEndpoint.post('submitAgentProposals', '/agent-platform/proposals', {
          error: identityErrors,
          headers: AgentProposalRequestHeadersSchema,
          payload: AgentProposalSubmitRequestSchema,
          success: AgentProposalSubmitResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('listOwnAgentProposals', '/agent-platform/proposals/list', {
          error: identityErrors,
          headers: AgentApiKeyHeadersSchema,
          payload: AgentOwnProposalsRequestSchema,
          success: AgentQueueResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('agentQueue', '/agent-platform/queue', {
          error: identityErrors,
          payload: AgentQueueRequestSchema,
          success: AgentQueueResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('agentDecide', '/agent-platform/decide', {
          error: identityErrors,
          headers: AgentActionRequestHeadersSchema,
          payload: AgentDecideRequestSchema,
          success: AgentDecideResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('agentRevert', '/agent-platform/revert', {
          error: identityErrors,
          headers: AgentActionRequestHeadersSchema,
          payload: AgentRevertRequestSchema,
          success: AgentRevertResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('agentActivity', '/agent-platform/activity', {
          error: identityErrors,
          payload: AgentActivityRequestSchema,
          success: AgentActivityResponseSchema,
        }),
      ),
  )
  .add(
    HttpApiGroup.make('peopleAdministration')
      .add(
        HttpApiEndpoint.post('requestPeopleSearchRebuild', peopleSearchRebuildHttpPath, {
          error: identityErrors,
          headers: RequestPeopleSearchRebuildHttpHeadersSchema,
          payload: RequestPeopleSearchRebuildHttpPayloadSchema,
          success: RequestPeopleSearchRebuildHttpResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('invitePerson', PEOPLE_PATHS.companyInvite, {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: InvitePeopleRequestSchema,
          success: InvitePeopleResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('listCompanyPeople', PEOPLE_PATHS.companyList, {
          error: identityErrors,
          payload: PeopleListRequestSchema,
          success: PeopleListResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('listTenantPeople', PEOPLE_PATHS.tenantList, {
          error: identityErrors,
          payload: PeopleListRequestSchema,
          success: PeopleListResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('setPeopleCompanyMembership', PEOPLE_PATHS.companyMembership, {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: SetPeopleCompanyMembershipRequestSchema,
          success: SetPeopleCompanyMembershipResponseSchema,
        }),
      ),
  )
  // "Připojené aplikace" and Agentní entity management (paths equal CONNECTION_MANAGEMENT_PATHS and AGENT_ACCESS_PATHS).
  .add(
    HttpApiGroup.make('oauthConnectionsAdmin')
      .add(
        HttpApiEndpoint.post('listMyConnections', '/auth/oauth-connections/mine', {
          error: identityErrors,
          payload: Schema.Struct({}),
          success: ConnectionListResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('listCompanyConnections', '/auth/oauth-connections/admin-list', {
          error: identityErrors,
          payload: ConnectionAdminListRequestSchema,
          success: ConnectionAdminListResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('updateConnectionAccess', '/auth/oauth-connections/update', {
          error: identityErrors,
          payload: ConnectionUpdateRequestSchema,
          success: ConnectionMutationResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('revokeConnection', '/auth/oauth-connections/revoke', {
          error: identityErrors,
          payload: ConnectionRevokeRequestSchema,
          success: ConnectionMutationResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('listAgentEntities', '/auth/identity/agent-entities/list', {
          error: identityErrors,
          payload: Schema.Struct({}),
          success: AgentEntityOverviewSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('manageAgentEntity', '/auth/identity/agent-entities', {
          error: identityErrors,
          headers: IdentityRequestHeadersSchema,
          payload: ManageAgentEntityRequestSchema,
          success: ManageAgentEntityResponseSchema,
        }),
      )
      .add(
        HttpApiEndpoint.post('replaceAgentOperators', '/auth/identity/agent-entities/operators', {
          error: identityErrors,
          payload: AgentOperatorsRequestSchema,
          success: AgentOperatorsResponseSchema,
        }),
      ),
  )

  // Core Media byte ingress (#1433, #1430): the third leg-in of reserve, stream, confirm. The body is the raw bytes
  // of the one file the asset was reserved for, streamed (never buffered here) with its exact Content-Length; the
  // success is only `ready`. The reserving principal, the asset row and the confirm capability decide; there is no
  // other permission, tenant or storage value in the request. It declares NO payload schema on purpose: the handler
  // reads the request stream itself, so no framework buffering, size cap or content-type negotiation applies (the
  // type of the file is the one recorded at reservation, never this request's).
  .add(
    HttpApiGroup.make('coreMediaUpload').add(
      HttpApiEndpoint.put('uploadAssetBytes', '/core/media/assets/:mediaAssetId/bytes', {
        error: mediaUploadErrors,
        params: { mediaAssetId: Schema.String.check(Schema.isUUID()) },
        success: MediaBytesUploadedResponseSchema,
      }),
    ),
  )
  // The disposal of one asset's content (ADR-0042, #1558): the request, the erasure with no Core transaction held and
  // its record, all under the calling principal. A repeat call resumes it and verifies an erased asset again.
  .add(
    HttpApiGroup.make('coreMediaDisposal').add(
      HttpApiEndpoint.post('disposeAsset', '/core/media/assets/:mediaAssetId/disposal', {
        error: identityErrors,
        headers: IdentityRequestHeadersSchema,
        params: { mediaAssetId: Schema.String.check(Schema.isUUID()) },
        payload: Schema.toEncoded(MediaDisposalRequestBodySchema),
        success: RequestAssetDisposalResultSchema,
      }),
    ),
  )
  .add(GatewayContextApiGroup)
  .add(ApiKeyGatewayReadApiGroup)
  .add(DocumentGatewayApiGroup)
  .add(ShellDocumentContextApiGroup)
  .add(ExternalIdentityApiGroup)
  .add(EmailReceiptsApi.groups.emailReceipts)
  .add(EmailPreviewsApi.groups.emailPreviews)
  .add(OAuthConnectApiGroup)
  .add(accessAdminRolesGroup)
  .add(accessAdminPeopleGroup)
  .add(accessAdminChangesGroup)
  .add(accessAdminApprovalsGroup)
  .add(accessAdminExplainGroup)
  .add(accessAdminNavigationGroup);

const authenticationEndpointPath = (endpoint: { readonly path: string }) =>
  `/shell-super-app-api${endpoint.path}` as const;

export const shellAuthenticationApiContract = {
  apiPrefix: '/shell-super-app-api',
  signInPath: authenticationEndpointPath(ShellAuthenticationApi.groups.authentication.endpoints.signIn),
  switchTenantPath: authenticationEndpointPath(ShellAuthenticationApi.groups.tenants.endpoints.switchTenant),
  switchToTenantContextPath: authenticationEndpointPath(
    ShellAuthenticationApi.groups.legalEntities.endpoints.switchToTenantContext,
  ),
} as const;
