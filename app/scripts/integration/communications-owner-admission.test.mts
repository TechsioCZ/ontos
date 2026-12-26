import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  ActionAuthorizationPreflightDatabaseLive,
  ActionRuntime,
  ContextAccessLive,
  GatewayScopeGrantRegistrar,
  loadDatabaseConfig,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  PARTY_REGISTRY_REQUEST_IDENTITY,
  makeActionRuntimeLive,
  makeOperationalScopeRepository,
  makeOperationalScopeResolver,
  makePrincipalResolver,
  makeReadRuntimeLive,
  makeTenantModuleStateService,
  ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY,
  OntosModuleDeploymentContractSchema,
  OperationalScopeResolver,
  OwnerAuthorizationOverlay,
  PrincipalResolver,
  ReadRuntime,
  TenantModuleStateService,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import type { DatabaseIdentity, GatewayAssertionRedemptionInput, TrustedPrincipalContext } from '@app/core-runtime';
import {
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
} from '@app/core-runtime/actions/runtime-wiring';
import {
  AccessDecisionGate,
  AccessDecisionLive,
  AccessDecisionLog,
  AccessIntent,
  AccessPrincipalKindSourceLive,
  AccessWorkloadBindingSourceLive,
  DecisionCheck,
  LegalEntityCandidates,
} from '@app/core-runtime/access/enforcement';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { ensureApprovedTestCatalog } from './support/approved-test-catalog.mts';
import { accessCatalogOwnerPin } from '../../packages/core-runtime/src/access/catalog/approval.ts';
import { AccessScopeIdSchema, PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import {
  preserveSystemPrincipalContextTrust,
  readVerifiedGatewayWorkload,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import {
  STAFF_AUTHENTICATION_NAMESPACE_ID,
  staffAuthenticationNamespaceRegistryLayer,
} from '@app/core-runtime/auth/staff-authentication-namespace';
import { stageScopeOf } from '@app/core-runtime/install/stage-context-bootstrap';
import { inertAccessEnforcementPorts, makeTestOperationalScopeAccess } from '@app/core-runtime/testing/access-gate';
import { makeGatewayScopeGrantRegistrar } from '@app/core-runtime/testing/gateway-scope-grant';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { bindGatewayPrincipalVerifier } from '../../packages/gateway-principal-verifier/src/server.ts';
import { CatalogDocumentDisclosureRequestSchema } from '../../packages/catalog-customer-product-contracts/src/apis/catalog-document-disclosure.ts';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { CounterpartyInvitationAssessmentRequestSchema } from '../../packages/counterparty-invitation-contracts/src/apis/counterparty-invitation-assessment.ts';
import { CounterpartyInvitationReleaseRequestSchema } from '../../packages/counterparty-invitation-contracts/src/apis/counterparty-invitation-release.ts';
import { COUNTERPARTY_INVITATION_COMMUNICATION as INVITATION } from '../../packages/counterparty-invitation-contracts/src/counterparty-invitation-communication.ts';
import { GatewayDelegatedContextRequestSchema } from '@app/shared-contracts';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { sql as drizzleSql } from 'drizzle-orm';
import {
  Cause,
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  Match,
  Option,
  Predicate,
  Redacted,
  Schema,
  Tracer,
} from 'effect';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { NetAddress } from 'effect/net';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair } from 'jose';

import { makeAuthDatabase, AuthDatabase } from '../../apps/shell-super-app/api/auth/db/client.ts';
import {
  GatewayDelegationExchangeLedger,
  makeGatewayDelegationExchangeLedger,
} from '../../apps/shell-super-app/api/auth/gateway-delegation-exchanges.service.ts';
import { INVITATION_HANDOFF_SIGNED_VARIABLE } from '../../apps/shell-super-app/api/auth/gateway-invitation-route-scope.ts';
import { issueDelegatedGatewayContextAssertion } from '../../apps/shell-super-app/api/auth/gateway-delegation-issuer.ts';
import { GatewayDelegationVerificationLive } from '../../apps/shell-super-app/api/auth/gateway-delegation-verification.ts';
import { parseGatewayIssuerConfig } from '../../apps/shell-super-app/api/auth/gateway-issuer-config.ts';
import { makeGatewayIssuerLayer } from '../../apps/shell-super-app/api/auth/gateway-issuer.ts';
import { GatewayOriginatorEvidenceLive } from '../../apps/shell-super-app/api/auth/gateway-originator-evidence.service.ts';
import {
  makeInstalledModuleCatalogLoader,
  ShellInstalledModuleCatalog,
} from '../../apps/shell-super-app/api/modules/installed-module-catalog.ts';
import { ultramodernDeliveryUnit as shellDeliveryUnit } from '../../apps/shell-super-app/shared/ultramodern-build.ts';
import { systemWorkloadIdentity } from '../../packages/core-runtime/src/access/workloads/system-workload-enrollment.ts';
import { providesRequiredOperationContracts } from '../../packages/core-runtime/src/modules/module-dependency-contracts.ts';
import {
  catalogDocumentDisclosureRead,
  runCatalogDocumentDisclosure,
} from '../../verticals/catalog/src/api/catalog-document-disclosure.read.ts';
import { CatalogDocumentAssetCheck } from '../../verticals/catalog/src/integrations/core-media-document-bytes.ts';
import { CommerceAuthenticationNamespaceRegistryLive } from '../../verticals/commerce-customer-context/api/portal-auth/authentication-namespace-registry.ts';
import { PortalAuthIssuanceRefSchema } from '../../verticals/commerce-customer-context/shared/portal-auth-communications.ts';
import { portalAuthIssuanceSourceRead } from '../../verticals/commerce-customer-context/src/api/portal-auth-issuance-source.read.ts';
import { portalAuthProtectedReleaseRead } from '../../verticals/commerce-customer-context/src/api/portal-auth-protected-release.read.ts';
import { makeCommerceCustomerContextOwnerAuthorizationOverlay } from '../../verticals/commerce-customer-context/src/persistence/owner-authorization-overlay.ts';
import {
  CommercePortalAuthProtectedHandoff,
  protectedHandoffLayer,
} from '../../verticals/commerce-customer-context/src/portal-auth/communications/protected-handoff.ts';
import {
  INVITATION_BIND_REQUIREMENT,
  INVITATION_ORIGINAL_ADDRESS_REQUIREMENTS,
  INVITATION_OUTCOME_REQUIREMENT,
  INVITATION_OUTCOME_WORKER_KEY,
  INVITATION_SOURCE_REQUIREMENT,
  INVITATION_SOURCE_WORKER_KEY,
  PORTAL_AUTH_SOURCE_REQUIREMENTS,
  PORTAL_AUTH_SOURCE_WORKER_KEY,
} from '../../verticals/commerce-customer-context/src/portal-auth/communications/requirement-keys.ts';
import { portalAuthCommunicationRequest } from '../../verticals/commerce-customer-context/src/portal-auth/communications/request.ts';
import { CommercePortalAuthTrustedScope } from '../../verticals/commerce-customer-context/src/portal-auth/communications/trusted-scope.ts';
import {
  communicationStoreLayers,
  makeCommunicationStoreDouble,
  recordDecided,
} from '../../verticals/commerce-customer-context/tests/support/portal-auth-communication-store.double.ts';
import { commerceCustomerContextRegistration } from '../../verticals/commerce-customer-context/vertical.registration.ts';
import { counterpartyInvitationAssessmentRead } from '../../verticals/commerce-customer-context/src/api/counterparty-invitation-assessment.read.ts';
import { counterpartyInvitationReleaseRead } from '../../verticals/commerce-customer-context/src/api/counterparty-invitation-release.read.ts';
import { invitationRecipientDigest } from '../../verticals/commerce-customer-context/src/invitation-acceptance/recipient-digest.ts';
import {
  CommerceAuthSha256,
  commerceAuthSha256Live,
} from '../../verticals/commerce-customer-context/src/portal-auth/sha256.ts';
import { invitationDeliveryRequestedPayload } from '../../verticals/commerce-customer-context/src/actions/invitation-action-support.ts';
import { OutboxPayloadSchema as DeliveryReferenceSchema } from '../../verticals/commerce-customer-context/shared/outbox/commerce-customer-context-counterparty-invitation-delivery-requested-v1.ts';
import { counterpartyInvitationCommunicationRequest } from '../../verticals/commerce-customer-context/src/invitation-communications/communication-request.ts';
import {
  INVITATION_CLAIM_LINK_TEMPLATES_VARIABLE,
  INVITATION_COMPANY_NAMES_VARIABLE,
  counterpartyInvitationMessageFactsLive,
} from '../../verticals/commerce-customer-context/src/integrations/invitation-message-facts.ts';
import { preVerificationBindPayloadOfRequest } from '../../verticals/commerce-customer-context/src/portal-auth/communications/pre-verification-privacy-binding.ts';
import {
  counterpartyAccessOwnerRun,
  counterpartyInvitationOwnerRequest,
  withCounterpartyAccessPort,
} from '../../verticals/commerce-customer-context/tests/support/counterparty-invitation-acceptance.ts';
import type { CounterpartyInvitationRealm } from '../../verticals/commerce-customer-context/tests/support/counterparty-invitation-acceptance.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../../verticals/commerce-customer-context/tests/support/counterparty-invitation-proof-capture.ts';
import { AccessInstantSchema } from '../../verticals/commerce-customer-context/shared/domain/access-contract.ts';
import { PartyRegistryAuthenticationNamespaceRegistryLive } from '../../verticals/party-registry/api/auth/action-principal.ts';
import {
  ContactPointOriginalEmailRequestSchema,
  ContactPointOriginalEmailResponseSchema,
} from '../../verticals/party-registry/shared/apis/contact-point-original-email.ts';
import type { ContactPointOriginalEmailRequest } from '../../verticals/party-registry/shared/apis/contact-point-original-email.ts';
import {
  ContactPointCounterpartyLinkRequestSchema,
  ContactPointCounterpartyLinkResponseSchema,
} from '../../verticals/party-registry/shared/apis/contact-point-counterparty-link.ts';
import type { ContactPointCounterpartyLinkRequest } from '../../verticals/party-registry/shared/apis/contact-point-counterparty-link.ts';
import { contactPointCounterpartyLinkRead } from '../../verticals/party-registry/src/api/contact-point-counterparty-link.read.ts';
import { contactPointOriginalEmailRead } from '../../verticals/party-registry/src/api/contact-point-original-email.read.ts';
import { partyRegistryRegistration } from '../../verticals/party-registry/vertical.registration.ts';
import { submitCommunicationRequestAction } from '../../verticals/communications/src/actions/submit-communication-request.action.ts';
import {
  OWNER_ASK_CONSUMERS,
  ownerAskRequirementKey,
} from '../../verticals/communications/src/handoff/requirement-keys.ts';
import { PrivacyAuthenticationNamespaceRegistryLive } from '../../verticals/privacy/api/auth/action-principal.ts';
import { PreVerificationBindingPolicySchema } from '../../verticals/privacy/shared/domain/pre-verification-binding.ts';
import { bindPreVerificationSubjectAction } from '../../verticals/privacy/src/actions/bind-pre-verification-subject.action.ts';
import { preVerificationEligibilityRead } from '../../verticals/privacy/src/api/pre-verification-eligibility.read.ts';
import { privacyModuleCallRouteLive } from '../../verticals/privacy/tests/support/dsr-obligation-native.ts';
import { privacyRegistration } from '../../verticals/privacy/vertical.registration.ts';
import { ActionPermission } from '../../packages/core-runtime/src/permissions/service.ts';
import { writeWorkloadBindings } from '../../packages/core-runtime/src/access/workloads/binding-store.ts';
import { AccessWorkloadBindingIdSchema } from '../../packages/core-runtime/src/access/workloads/store.ts';
import { WorkloadKeySchema } from '../../packages/core-runtime/src/authorization/access-declaration.ts';

/**
 * #1618, #1622, design 4.7 L2: whether the Shell ISSUES and the owners RECEIVE every owner call of the Portal Auth ->
 * Communications chain, decided from the modules' OWN published contracts.
 *
 * REAL: the contracts derived from the verticals' manifests, the Shell's delegated issuance (module credential, registered
 * calls, requirement, claim and originator evidence, signing), each receiver's assertion verification, Core's access gate and
 * the owners' Reads and bind Action on native PostgreSQL. The system principals hold exactly the set Core's enrolment
 * derivation gives for their job. LABELLED TEST SETUP: the principals and their bindings (an integration principal's binding
 * has NO supported production writer, OD-6: it is written here with Core's writer), the originating invocations and claimed
 * deliveries, Auth's issuance store double, every Privacy value (FICTIONAL), and Catalog's one document assignment and Core
 * Media's answer about its asset (Catalog's tables are not in this world). NOT RUN: HTTP between the processes.
 */

const ASSESS_KEY = 'commerce.customer-context.communications-source-assessment';
const RELEASE_KEY = 'commerce.customer-context.communications-protected-release';
const PRIVACY_ASK_KEY = 'privacy.core.communications-pre-verification-check';
// D21's source-processing Privacy consumer, restored by AD-1: asked for a source record or a Party target at the handoff
const PRIVACY_SOURCE_PROCESSING_KEY = 'privacy.core.communications-source-processing-check';
// the invitation owner's two Reads (#1405): company-scoped, so their admission is proven at the receiver's own gate (L1)
const INVITATION_ASSESS_KEY = 'commerce.customer-context.communications-invitation-assessment';
const INVITATION_RELEASE_KEY = 'commerce.customer-context.communications-invitation-release';
const HANDOFF_RELAY_KEY = 'communications.core.handoff-relay';
const REQUEST_SOURCE = 'communications.core.request-source';
const BIND_SOURCE = 'privacy.core.pre-verification-subject-source';
const PORTAL_RELAY_KEY = 'commerce.customer-context.portal-auth-communication-relay';
const INVITATION_RELAY_KEY = 'commerce.customer-context.counterparty-invitation-communication-relay';
const PARTY_ADDRESS_KEY = 'party.registry.invitation-original-address-read';
// Catalog's document disclosure ask (#1791): the Communications handoff asks the document owner before it sends a document
const DOCUMENT_DISCLOSURE_KEY = 'commerce.catalog.communications-document-disclosure';
const HANDOFF_JOB = 'communications.core.message-handoff';
const PREPARE_WORKER = OWNER_ASK_CONSUMERS.PREPARE_HANDOFF;
const RECONCILE_WORKER = 'communications.core.reconcile-provider-evidence';
const HANDOFF_RELAY_ACTION = 'communications.core.relay-message-handoff';
const PORTAL_RELAY_ACTION = 'commerce.customer-context.relay-portal-auth-communication-request';
const INVITATION_RELAY_ACTION = 'commerce.customer-context.relay-counterparty-invitation-communication';
const SUBMIT_ACTION = 'communications.core.submit-communication-request';
const ISSUANCE = Schema.decodeSync(PortalAuthIssuanceRefSchema)('pa-l2-1');
const SUBJECT = 'fictional-provider-subject-l2';
const PURPOSE = 'fictional.source.verify';
const ACCOUNT_TYPE = 'fictional.portal-account';
/** Core's decision of a call the workload binding admits. */
const ALLOWED_BY_WORKLOAD = ['ALLOWED', 'allow.workload'];
const FICTIONAL_REVISION = 'fictional-r1';
const FAR_FUTURE = '2099-01-01T00:00:00.000Z';
const INVITEE_POLICY = { ref: 'fictional-policy:invitee', version: FICTIONAL_REVISION };

const CUSTOMER_CONTEXT_MODULE = 'commerce.customer-context';
const COMMUNICATIONS_MODULE = 'communications.core';
const PRIVACY_MODULE = 'privacy.core';
const PARTY_MODULE = 'party.registry';
const CATALOG_MODULE = 'commerce.catalog';
const CUSTOMER_CONTEXT_APP = 'commerce-customer-context';
const COMMUNICATIONS_APP = 'communications';
const PRIVACY_APP = 'privacy';
const PARTY_APP = 'party-registry';
const CATALOG_APP = 'catalog';
const APP_IDS = [CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, PRIVACY_APP, PARTY_APP, CATALOG_APP] as const;
type AppId = (typeof APP_IDS)[number];
const APPS = {
  [CATALOG_APP]: { moduleId: CATALOG_MODULE, providerKey: 'l2-catalog-module-credential' },
  [COMMUNICATIONS_APP]: { moduleId: COMMUNICATIONS_MODULE, providerKey: 'l2-communications-module-credential' },
  [CUSTOMER_CONTEXT_APP]: {
    moduleId: CUSTOMER_CONTEXT_MODULE,
    providerKey: 'l2-customer-context-module-credential',
  },
  [PARTY_APP]: { moduleId: PARTY_MODULE, providerKey: 'l2-party-registry-module-credential' },
  [PRIVACY_APP]: { moduleId: PRIVACY_MODULE, providerKey: 'l2-privacy-module-credential' },
} as const;

/** The owner calls Communications makes: the declaration its adapter names and the receiving deployment. */
const OWNER_CALLS = {
  assessment: {
    ask: 'AUTH_ISSUANCE_SOURCE',
    audience: CUSTOMER_CONTEXT_APP,
    declarationKey: 'commerce.customer-context.portal-auth-issuance-source.read',
  },
  documentDisclosure: {
    ask: 'DOCUMENT_DISCLOSURE',
    audience: CATALOG_APP,
    declarationKey: 'commerce.catalog.catalog-document-disclosure.read',
  },
  eligibility: {
    ask: 'PRIVACY_PRE_VERIFICATION',
    audience: PRIVACY_APP,
    declarationKey: 'privacy.core.pre-verification-eligibility.read',
  },
  invitationAssessment: {
    ask: 'INVITATION_ASSESSMENT',
    audience: CUSTOMER_CONTEXT_APP,
    declarationKey: 'commerce.customer-context.counterparty-invitation-assessment.read',
  },
  invitationRelease: {
    ask: 'INVITATION_RELEASE',
    audience: CUSTOMER_CONTEXT_APP,
    declarationKey: 'commerce.customer-context.counterparty-invitation-release.read',
  },
  release: {
    ask: 'AUTH_PROTECTED_RELEASE',
    audience: CUSTOMER_CONTEXT_APP,
    declarationKey: 'commerce.customer-context.portal-auth-protected-release.read',
  },
} as const;
type OwnerCallName = keyof typeof OWNER_CALLS;

const workspaceRoot = path.resolve(import.meta.dirname, '../..');
const transport = (targetModuleKey: string) => ({ correlationId: randomUUID(), targetModuleKey });
const platform = NodeServices.layer.pipe(Layer.provideMerge(NodeCrypto.layer));
const connect = (url: string) =>
  Layer.build(PgClient.layer({ url: Redacted.make(url) }).pipe(Layer.provideMerge(Reactivity.layer)));
// Keep every connection on the isolated database. The source supplies only the
// credentials for the exact identity on that same server.
const connectAs = Effect.fn('OwnerAdmission.connectAs')(function* connectAs(
  connectionString: string,
  identity: DatabaseIdentity,
) {
  const role = yield* loadDatabaseConfig({ envPath: '/dev/null', identity });
  const credentials = new URL(role.connectionString);
  const target = new URL(connectionString);
  if (credentials.host !== target.host || role.user !== identity.role) {
    return yield* Effect.die('The owner fixture database identity belongs to a different target');
  }
  target.username = credentials.username;
  target.password = credentials.password;
  return yield* connect(target.href);
});

const scopeOnlyIntent = Layer.succeed(AccessIntent, {
  authorityFor: (scope) => ({
    ...inertAccessEnforcementPorts().intent.authorityFor(scope),
    readScope: ({ holders }) => {
      const tenantId = TenantIdSchema.make(scope.tenantId);
      return Effect.succeed(
        Option.some({
          deadlines: [],
          holderDeadlines: holders.map((holder) => ({ deadlines: [], holder })),
          scope: { _tag: 'TenantContext' as const, tenantId },
          scopeId: AccessScopeIdSchema.make(randomUUID()),
          tenantId,
        }),
      );
    },
  }),
});

/** Core's real access decision over the PostgreSQL principal kinds and workload bindings; consulting the grant engine fails. */
const accessPorts = Layer.mergeAll(
  scopeOnlyIntent,
  Layer.succeed(AccessDecisionLog, { record: () => Effect.void, recordAll: () => Effect.void }),
  Layer.succeed(LegalEntityCandidates, { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) }),
  Layer.succeed(DecisionCheck, {
    checkBulk: () => Effect.die('The grant engine is not part of any decision in this suite'),
  }),
  AccessPrincipalKindSourceLive,
  AccessWorkloadBindingSourceLive,
);

const world = Effect.gen(function* admissionWorld() {
  // the contracts as a release publishes them; derived in a child process, so the owners' registrations are read by the
  // same Core instance that builds them
  const files = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const contracts = yield* Effect.forEach(
    APP_IDS,
    (vertical) =>
      spawner
        .exitCode(
          ChildProcess.make(
            process.execPath,
            ['scripts/generate-ontos-module-contract.mts', '--vertical', vertical, '--target', 'dist'],
            { cwd: workspaceRoot, extendEnv: true, stderr: 'inherit', stdout: 'ignore' },
          ),
        )
        .pipe(
          Effect.tap((code) => Effect.sync(() => expect([vertical, Number(code)]).toEqual([vertical, 0]))),
          Effect.andThen(
            files.readFileString(
              path.join(workspaceRoot, 'verticals', vertical, 'dist/public/.well-known/ontos-module-manifest.json'),
            ),
          ),
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))),
        ),
    { concurrency: 1 },
  );
  const contractOf = (appId: AppId) => {
    const contract = contracts.find((candidate) => candidate.deployment.appId === appId);
    if (contract === undefined) {
      throw new Error(`no contract of ${appId}`);
    }
    return contract;
  };
  const markerOf = (appId: AppId) => contractOf(appId).deployment.buildMarker;

  // Before a worker leaves with a declared requirement, Core checks that the provider PUBLISHES the operation; the Shell
  // does not, so issuance below can pass while the caller itself would refuse every call
  const unpublished = contracts.flatMap(({ manifest }) =>
    (manifest.requirements?.operations ?? []).flatMap(({ provider }) => {
      const owner = contracts.find((candidate) => candidate.manifest.module.id === provider.moduleId);
      return owner === undefined ||
        providesRequiredOperationContracts(owner.manifest.publicSurface.operationContracts, [provider])
        ? []
        : [`${manifest.module.id} -> ${provider.entrypointKey}`];
    }),
  );
  expect(unpublished).toEqual([]);
  const shellDeployment = { appId: 'shell-super-app', buildMarker: shellDeliveryUnit.buildMarker } as const;
  const { accessCatalogSha256 } = yield* accessCatalogOwnerPin(workspaceRoot, shellDeployment.appId);
  const shellDocument = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    accessCatalogSha256,
    contributionAbi: { id: 'ontos.shell-contributions', version: '1' },
    coreCapabilities: [ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY],
    deployment: shellDeployment,
    schemaVersion: '2',
  });
  const snapshot = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: contracts,
    publishedShellRuntime: { document: shellDocument, receiverDeployment: shellDeployment },
    validityMs: 3_600_000,
  });
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'implementation-1618-owner-admission',
  });
  const admin = yield* connect(isolated.connections.admin.connectionString);
  yield* ensureApprovedTestCatalog(Context.get(admin, PgClient.PgClient), contracts, snapshot);
  const executor = yield* testCoreDatabase.pipe(
    Effect.provide(yield* connect(isolated.connections.runtime.connectionString)),
  );
  const issuerClient = yield* connectAs(isolated.connections.runtime.connectionString, SHELL_GATEWAY_ISSUER_IDENTITY);
  const auth = yield* makeAuthDatabase({ connectionString: isolated.connections.runtime.connectionString });

  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const adminPrincipal = randomUUID();
  /** S_C: the system principal enrolled for the Communications handoff job. */
  const handoffSystem = randomUUID();
  /** S_1: the system principal enrolled for the Portal Auth source worker job. */
  const sourceSystem = randomUUID();
  /** I_C: the integration principal of the handoff relay. */
  const handoffRelay = randomUUID();
  /** I_P: the integration principal of the Portal Auth relay. */
  const sourceRelay = randomUUID();
  /** I_V: the integration principal of the invitation communication relay (#1405). */
  const invitationRelay = randomUUID();
  const invitationRelayKey = randomUUID();
  const handoffRelayKey = randomUUID();
  const sourceRelayKey = randomUUID();

  const enrolled = (moduleKey: string, jobKey: string) =>
    systemWorkloadIdentity({
      activeModuleKeys: new Set(Object.values(APPS).map(({ moduleId }) => moduleId)),
      contracts,
      moduleKey,
      workloadKey: jobKey,
    });
  const handoffIdentity = enrolled(COMMUNICATIONS_MODULE, HANDOFF_JOB);
  const sourceIdentity = enrolled(CUSTOMER_CONTEXT_MODULE, PORTAL_AUTH_SOURCE_WORKER_KEY);

  const seeded = Effect.gen(function* seed() {
    const sql = yield* PgClient.PgClient;
    const slug = `owner-admission-${tenantId}`;
    yield* sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
      values (${tenantId}::uuid, ${slug}, 'FICTIONAL admission Tenant', 'active', 'en')`;
    yield* sql`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
      values (${legalEntityId}::uuid, ${tenantId}::uuid, 'FICTIONAL company', 'CZ', '1', 'active')`;
    for (const { moduleId } of Object.values(APPS)) {
      yield* sql`insert into core.tenant_module_states (tenant_id, module_key, state)
        values (${tenantId}::uuid, ${moduleId}, 'active')`;
    }
    const principals = [
      [adminPrincipal, 'human', null],
      [handoffSystem, 'system', HANDOFF_JOB],
      [sourceSystem, 'system', PORTAL_AUTH_SOURCE_WORKER_KEY],
      [handoffRelay, 'integration', null],
      [sourceRelay, 'integration', null],
      [invitationRelay, 'integration', null],
    ] as const;
    for (const [principalId, kind, systemWorkloadKey] of principals) {
      yield* sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key)
        values (${principalId}::uuid, ${tenantId}::uuid, ${kind}, 'FICTIONAL', 'active', ${systemWorkloadKey})`;
    }
    // the relay's own API key, which its invocations record (an Originator call needs this evidence)
    yield* sql`insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
      values (${handoffRelayKey}::uuid, ${tenantId}::uuid, ${handoffRelay}::uuid, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'api_key', 'l2-handoff-relay-key', 'active')`;
    yield* sql`insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
      values (${sourceRelayKey}::uuid, ${tenantId}::uuid, ${sourceRelay}::uuid, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'api_key', 'l2-portal-relay-key', 'active')`;
    yield* sql`insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
      values (${invitationRelayKey}::uuid, ${tenantId}::uuid, ${invitationRelay}::uuid, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'api_key', 'l2-invitation-relay-key', 'active')`;
    for (const { providerKey } of Object.values(APPS)) {
      const modulePrincipal = randomUUID();
      yield* sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
        values (${modulePrincipal}::uuid, ${tenantId}::uuid, 'service', 'FICTIONAL module', 'active')`;
      yield* sql`insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
        values (${randomUUID()}::uuid, ${tenantId}::uuid, ${modulePrincipal}::uuid, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'api_key', ${providerKey}, 'active')`;
    }
    const systemBindings = [
      [handoffSystem, [HANDOFF_JOB, ...handoffIdentity.bindable]],
      [sourceSystem, [PORTAL_AUTH_SOURCE_WORKER_KEY, ...sourceIdentity.bindable]],
    ] as const;
    for (const [principalId, keys] of systemBindings) {
      for (const key of new Set(keys)) {
        yield* sql`insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
          values (${randomUUID()}::uuid, ${tenantId}::uuid, ${principalId}::uuid, ${key}, ${randomUUID()}::uuid, 'active')`;
      }
    }
    const scopeId = randomUUID();
    yield* sql`insert into core.access_scopes (scope_id, tenant_id, tenant_context_id)
      values (${scopeId}::uuid, ${tenantId}::uuid, ${tenantId}::uuid)`;
    yield* sql`insert into core.access_scope_fences (tenant_id, scope_id, state, revision)
      values (${tenantId}::uuid, ${scopeId}::uuid, 'Ready', 1)`;
    yield* sql`create table public.l2_gateway_redemptions (issuer text not null, audience text not null, jti uuid not null, primary key (issuer, audience, jti))`;
    yield* sql`grant insert, select on public.l2_gateway_redemptions to ontos_runtime`;
  });
  yield* seeded.pipe(Effect.provide(admin));

  const adminScope = yield* stageScopeOf({ principalId: adminPrincipal, tenantId });
  const createdAt = DateTime.toDateUtc(yield* DateTime.now);
  // LABELLED TEST SETUP: no supported production writer binds an integration principal (OD-6)
  const integrationBindings = [
    [
      handoffRelay,
      [
        HANDOFF_RELAY_KEY,
        ASSESS_KEY,
        RELEASE_KEY,
        PRIVACY_ASK_KEY,
        INVITATION_ASSESS_KEY,
        INVITATION_RELEASE_KEY,
        PARTY_ADDRESS_KEY,
        DOCUMENT_DISCLOSURE_KEY,
      ],
    ],
    [sourceRelay, [PORTAL_RELAY_KEY, REQUEST_SOURCE, BIND_SOURCE, ASSESS_KEY, PRIVACY_ASK_KEY]],
    [
      invitationRelay,
      [INVITATION_RELAY_KEY, REQUEST_SOURCE, BIND_SOURCE, INVITATION_ASSESS_KEY, PRIVACY_ASK_KEY, PARTY_ADDRESS_KEY],
    ],
  ] as const;
  yield* writeWorkloadBindings({ executor }, adminScope, {
    bindings: integrationBindings.flatMap(([principalId, keys]) =>
      keys.map((workloadKey) => ({
        bindingId: AccessWorkloadBindingIdSchema.make(randomUUID()),
        createdAt,
        incarnation: AccessWorkloadBindingIdSchema.make(randomUUID()),
        principalId: PrincipalIdSchema.make(principalId),
        tenantId: TenantIdSchema.make(tenantId),
        workloadKey: WorkloadKeySchema.make(workloadKey),
      })),
    ),
  });

  /** One succeeded Action invocation: the origin a delivery is traced to. */
  const invocation = Effect.fn('L2.invocation')(function* invoked(
    principalId: string,
    actionKey: string,
    origin: { readonly authContextRef?: string; readonly company?: string } = {},
  ) {
    const sql = yield* PgClient.PgClient;
    const actionInvocationId = randomUUID();
    const system = principalId === sourceSystem || principalId === handoffSystem;
    const apiKey = [
      [handoffRelay, handoffRelayKey, 'l2-handoff-relay-key'],
      [sourceRelay, sourceRelayKey, 'l2-portal-relay-key'],
      [invitationRelay, invitationRelayKey, 'l2-invitation-relay-key'],
    ].find(([owner]) => owner === principalId);
    const authBindingId = apiKey?.[1] ?? null;
    const authContextRef =
      origin.authContextRef ??
      (apiKey === undefined ? `fixture:${actionInvocationId}` : `better-auth-api-key:${apiKey[2]}`);
    yield* sql`insert into core.action_invocations (action_invocation_id, tenant_id, legal_entity_id, principal_id, auth_method, auth_binding_id, auth_context_ref, action_key, status, request_hash, started_at, completed_at)
      values (${actionInvocationId}::uuid, ${tenantId}::uuid, ${origin.company ?? null}::uuid, ${principalId}::uuid, ${system ? 'system' : 'api_key'}, ${authBindingId}::uuid, ${authContextRef}, ${actionKey}, 'succeeded', ${'a'.repeat(64)}, now(), now())`;
    yield* sql`insert into core.source_execution_fences (tenant_id, admission_invocation_id, state)
      values (${tenantId}::uuid, ${actionInvocationId}::uuid, 'open')`;
    return actionInvocationId;
  });

  /** One claimed delivery of a worker of `appId`, on the topic its published subscription takes. */
  const claim = Effect.fn('L2.claim')(function* claimed(appId: AppId, workerKey: string, origin: string) {
    const sql = yield* PgClient.PgClient;
    const { moduleId } = APPS[appId];
    const topic =
      contractOf(appId).runtime.outboxSubscriptions.find((subscription) => subscription.workerKey === workerKey)
        ?.topic ?? 'unknown.topic.v1';
    const [eventId, messageId, deliveryId] = [randomUUID(), randomUUID(), randomUUID()];
    const claimId = `l2-claim-${deliveryId}`;
    const subjectType = `${moduleId}.l2-subject`;
    yield* sql`insert into core.domain_events (domain_event_id, tenant_id, action_invocation_id, producer_module_key, event_type, subject_module_key, subject_resource_type, subject_resource_id)
      values (${eventId}::uuid, ${tenantId}::uuid, ${origin}::uuid, ${moduleId}, ${topic}, ${moduleId}, ${subjectType}, ${deliveryId})`;
    yield* sql`insert into core.outbox_messages (outbox_message_id, tenant_id, domain_event_id, producer_module_key, topic)
      values (${messageId}::uuid, ${tenantId}::uuid, ${eventId}::uuid, ${moduleId}, ${topic})`;
    yield* sql`insert into core.outbox_deliveries (outbox_delivery_id, outbox_message_id, worker_key, consumer_module_key, status, claimed_by, claimed_at, claim_expires_at)
      values (${deliveryId}::uuid, ${messageId}::uuid, ${workerKey}, ${moduleId}, 'processing', ${claimId}, now(), now() + interval '20 minutes')`;
    return { claimId, deliveryId, workerKey };
  });

  /** One committed Domain Event and Outbox Message of an invocation, as Core writes them. */
  const record = Effect.fn('L2.record')(function* recorded(message: {
    readonly origin: string;
    readonly payload: Schema.Json;
    readonly subject: { readonly moduleKey: string; readonly resourceId: string; readonly resourceType: string };
    readonly topic: string;
  }) {
    const sql = yield* PgClient.PgClient;
    const [eventId, messageId] = [randomUUID(), randomUUID()];
    const { moduleKey, resourceId, resourceType } = message.subject;
    yield* sql`insert into core.domain_events (domain_event_id, tenant_id, action_invocation_id, producer_module_key, event_type, subject_module_key, subject_resource_type, subject_resource_id)
      values (${eventId}::uuid, ${tenantId}::uuid, ${message.origin}::uuid, ${moduleKey}, ${message.topic}, ${moduleKey}, ${resourceType}, ${resourceId})`;
    const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(message.payload);
    yield* sql`insert into core.outbox_messages (outbox_message_id, tenant_id, domain_event_id, producer_module_key, topic, payload_json)
      values (${messageId}::uuid, ${tenantId}::uuid, ${eventId}::uuid, ${moduleKey}, ${message.topic}, ${body}::jsonb)`;
    return messageId;
  });

  /** One live claim of a recorded message by one worker. */
  const deliver = Effect.fn('L2.deliver')(function* delivered(messageId: string, appId: AppId, workerKey: string) {
    const sql = yield* PgClient.PgClient;
    const deliveryId = randomUUID();
    const claimId = `l2-claim-${deliveryId}`;
    yield* sql`insert into core.outbox_deliveries (outbox_delivery_id, outbox_message_id, worker_key, consumer_module_key, status, claimed_by, claimed_at, claim_expires_at)
      values (${deliveryId}::uuid, ${messageId}::uuid, ${workerKey}, ${APPS[appId].moduleId}, 'processing', ${claimId}, now(), now() + interval '20 minutes')`;
    return { claimId, deliveryId, workerKey };
  });

  const relayed = yield* Effect.gen(function* deliveries() {
    const handoffOrigin = yield* invocation(handoffRelay, HANDOFF_RELAY_ACTION);
    const portalOrigin = yield* invocation(sourceRelay, PORTAL_RELAY_ACTION);
    const submitBySystem = yield* invocation(sourceSystem, SUBMIT_ACTION);
    const invitationOrigin = yield* invocation(invitationRelay, INVITATION_RELAY_ACTION);
    return {
      handoffOrigin,
      invitationOrigin,
      portalOrigin,
      prepare: yield* claim(COMMUNICATIONS_APP, PREPARE_WORKER, handoffOrigin),
      reconcile: yield* claim(COMMUNICATIONS_APP, RECONCILE_WORKER, handoffOrigin),
      source: yield* claim(CUSTOMER_CONTEXT_APP, PORTAL_AUTH_SOURCE_WORKER_KEY, portalOrigin),
      /** The pre-handoff delivery of an intent the system-run submit committed, without the relay. */
      unrelayed: yield* claim(COMMUNICATIONS_APP, PREPARE_WORKER, submitBySystem),
    };
  }).pipe(Effect.provide(admin));
  type Delivery = (typeof relayed)['prepare'];

  const { privateKey, publicKey } = yield* Effect.promise(
    async () => await generateKeyPair('Ed25519', { extractable: true }),
  );
  const privateJwk = yield* Effect.promise(async () => await exportJWK(privateKey));
  const publicJwk = yield* Effect.promise(async () => await exportJWK(publicKey));
  const issuer = 'https://l2-shell.example';
  const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
  const keyEnvironment = {
    ONTOS_GATEWAY_ISSUER: issuer,
    ONTOS_GATEWAY_PUBLIC_JWKS: json({ keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'l2', use: 'sig' }] }),
  };
  const shellEnvironment = {
    ...keyEnvironment,
    ONTOS_GATEWAY_MODULE_BINDINGS: json(
      APP_IDS.map((sourceAppId) => ({
        compositionRevision: snapshot.composition.revision,
        providerKeyId: APPS[sourceAppId].providerKey,
        sourceAppId,
        sourceBuildMarker: markerOf(sourceAppId),
      })),
    ),
  };
  const configuration = ConfigProvider.fromUnknown({
    ...shellEnvironment,
    [INVITATION_HANDOFF_SIGNED_VARIABLE]: 'true',
  });
  /** The Shell as it is deployed first: it signs no traced handoff (#2380). */
  const unsignedConfiguration = ConfigProvider.fromUnknown(shellEnvironment);
  const signing = yield* parseGatewayIssuerConfig({
    ONTOS_GATEWAY_ISSUER: issuer,
    ONTOS_GATEWAY_PRIVATE_JWK: json({ ...privateJwk, alg: 'EdDSA', kid: 'l2', use: 'sig' }),
  });
  const signer = makeGatewayIssuerLayer({
    currentTimeSeconds: DateTime.now.pipe(Effect.map((now) => Math.floor(DateTime.toEpochMillis(now) / 1000))),
    generateJti: Effect.sync(randomUUID),
    loadAdmission: Effect.succeed({
      audiences: new Map(APP_IDS.map((appId) => [appId, markerOf(appId)])),
      revision: snapshot.composition.revision,
    }),
    loadConfig: Effect.succeed(signing),
  }).pipe(
    Layer.provide(
      Layer.succeed(
        GatewayScopeGrantRegistrar,
        makeGatewayScopeGrantRegistrar(Context.get(issuerClient, PgClient.PgClient)),
      ),
    ),
  );

  const persistence = Layer.succeed(CoreDatabase, { executor });
  const access = AccessDecisionLive.pipe(Layer.provideMerge(accessPorts), Layer.provide(persistence));
  const moduleStateService = TenantModuleStateServiceLive.pipe(Layer.provide(persistence));
  const moduleState = ModuleStateGateLive.pipe(Layer.provide(moduleStateService));
  const composition = Layer.succeed(
    ActiveApplicationCompositionService,
    makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
  );
  const gate = yield* Layer.build(access);
  const installed = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  const scopeResolver = yield* makeOperationalScopeResolver(
    makeOperationalScopeRepository({ executor }),
    makeTestOperationalScopeAccess({ decision: 'denied' }),
  );
  const issuance = Layer.mergeAll(
    persistence,
    composition,
    Layer.succeed(AccessDecisionGate, Context.get(gate, AccessDecisionGate)),
    Layer.succeed(AuthDatabase, auth),
    Layer.succeed(
      PrincipalResolver,
      makePrincipalResolver({ executor }, { authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID }),
    ),
    Layer.succeed(TenantModuleStateService, makeTenantModuleStateService({ executor })),
    Layer.succeed(ShellInstalledModuleCatalog, { load: Effect.succeed(installed) }),
    Layer.succeed(GatewayDelegationExchangeLedger, makeGatewayDelegationExchangeLedger(auth.executor)),
    Layer.succeed(OperationalScopeResolver, scopeResolver),
  );

  type Subject = (typeof GatewayDelegatedContextRequestSchema.Encoded)['subject'];
  /** What the Shell answers one module credential that asks for a context for `audience`. */
  const issue = (caller: AppId, audience: AppId, subject: Subject, shell = configuration) =>
    Effect.gen(function* issueDelegated() {
      const payload = yield* Schema.decodeUnknownEffect(GatewayDelegatedContextRequestSchema)({
        audience,
        compositionRevision: snapshot.composition.revision,
        exchangeId: randomUUID(),
        legalEntityScope: 'subject',
        subject,
      });
      return yield* issueDelegatedGatewayContextAssertion({
        payload,
        requestCorrelation: 'l2-owner-admission',
        verifiedProviderKeyId: APPS[caller].providerKey,
      });
    }).pipe(
      Effect.provide(signer),
      Effect.provide(GatewayDelegationVerificationLive),
      // the acting-for evidence of an API key invocation is revalidated for the receiving audience
      Effect.provide(staffAuthenticationNamespaceRegistryLayer(['shell-super-app', ...Object.keys(APPS)])),
      Effect.provide(GatewayOriginatorEvidenceLive),
      Effect.provide(issuance),
      Effect.provideService(ConfigProvider.ConfigProvider, shell),
      Effect.provide(NodeCrypto.layer),
    );

  const workerSubject = (delivery: Delivery, declarationKey: string, requirementKey?: string) => {
    const subject = {
      _tag: 'RegisteredWorkload' as const,
      claimId: delivery.claimId,
      declarationKey,
      deliveryId: delivery.deliveryId,
      tenantId,
      workerKey: delivery.workerKey,
    };
    return requirementKey === undefined ? subject : { ...subject, operationRequirementKey: requirementKey };
  };

  /** Communications asking an owner inside its own claimed delivery, as its adapters build the subject. */
  const handoffAsk = (
    name: OwnerCallName,
    delivery: Delivery,
    extra: Record<string, string> = {},
    shell = configuration,
  ) => {
    const call = OWNER_CALLS[name];
    // the reconcile worker asks no owner and holds no requirement (T4-7)
    const requirementKey =
      delivery.workerKey === PREPARE_WORKER ? ownerAskRequirementKey(PREPARE_WORKER, call.ask) : undefined;
    return issue(
      COMMUNICATIONS_APP,
      call.audience,
      { ...workerSubject(delivery, call.declarationKey, requirementKey), ...extra },
      shell,
    );
  };

  /** Communications asking an owner while it decides one submitted request: the incoming assertion is the evidence. */
  const intakeAsk = (name: OwnerCallName, sourceAssertion: string) => {
    const call = OWNER_CALLS[name];
    const subject = { _tag: 'RegisteredAssertion' as const, declarationKey: call.declarationKey, sourceAssertion };
    const requirementKey = ownerAskRequirementKey(OWNER_ASK_CONSUMERS.SUBMIT, call.ask);
    return issue(
      COMMUNICATIONS_APP,
      call.audience,
      requirementKey === undefined ? subject : { ...subject, operationRequirementKey: requirementKey },
    );
  };

  /** The Communications module credential asking to act for the principal that ran the relay Action. */
  const actingForRelay = (audience: AppId) =>
    issue(COMMUNICATIONS_APP, audience, { _tag: 'Originator', actionInvocationId: relayed.handoffOrigin, tenantId });

  /** The same for the Customer Context module credential and the Portal Auth relay principal. */
  const actingForPortalRelay = (audience: AppId) =>
    issue(CUSTOMER_CONTEXT_APP, audience, {
      _tag: 'Originator',
      actionInvocationId: relayed.portalOrigin,
      tenantId,
    });

  /** And for the invitation communication relay principal. */
  const actingForInvitationRelay = (audience: AppId) =>
    issue(CUSTOMER_CONTEXT_APP, audience, {
      _tag: 'Originator',
      actionInvocationId: relayed.invitationOrigin,
      tenantId,
    });

  /** The principal a receiver trusts after it verified and redeemed the Shell's assertion. */
  const received = (appId: AppId, token: string) =>
    bindGatewayPrincipalVerifier(appId, { appId, buildMarker: markerOf(appId) })
      .verifyAndRedeem(Redacted.make(`Bearer ${token}`), {
        environment: keyEnvironment,
        redemption: {
          consume: (redemption: GatewayAssertionRedemptionInput) =>
            executor
              .execute(
                drizzleSql`insert into public.l2_gateway_redemptions (issuer, audience, jti) values (${redemption.issuer}, ${redemption.audience}, ${redemption.jti}::uuid)`,
                'objects',
              )
              .pipe(Effect.asVoid, Effect.orDie),
        },
      })
      .pipe(Effect.provide(composition));

  // the owners' real runtimes
  const shared = Layer.mergeAll(
    persistence,
    composition,
    moduleState,
    ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleState)),
    OperationalScopeResolverLive.pipe(Layer.provide(Layer.mergeAll(persistence, ContextAccessLive, access))),
    ContextAccessLive,
    access,
    NodeCrypto.layer,
  );
  const customerContext = yield* Layer.build(
    Layer.mergeAll(
      makeReadRuntimeLive(
        { appId: CUSTOMER_CONTEXT_APP, buildMarker: markerOf(CUSTOMER_CONTEXT_APP) },
        commerceCustomerContextRegistration,
      ).pipe(
        Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer)))),
        Layer.provide(Layer.sync(OwnerAuthorizationOverlay, makeCommerceCustomerContextOwnerAuthorizationOverlay)),
        Layer.provide(shared),
      ),
      CommerceAuthenticationNamespaceRegistryLive,
      NodeCrypto.layer,
    ),
  );
  const privacyDeployment = { appId: PRIVACY_APP, buildMarker: markerOf(PRIVACY_APP) } as const;
  const privacy = yield* Layer.build(
    Layer.mergeAll(
      makeReadRuntimeLive(privacyDeployment, privacyRegistration).pipe(
        Layer.provide(privacyModuleCallRouteLive),
        Layer.provide(shared),
      ),
      makeActionRuntimeLive(privacyDeployment, privacyRegistration).pipe(
        Layer.provide(
          Layer.mergeAll(
            ActionAuthorizationPreflightDatabaseLive.pipe(Layer.provide(persistence)),
            Layer.succeed(ActionPermission, { checkActionPermission: () => Effect.succeed('allowed' as const) }),
            ActionRepositoryLive,
          ),
        ),
        Layer.provide(shared),
      ),
      PrivacyAuthenticationNamespaceRegistryLive,
      NodeCrypto.layer,
    ),
  );
  const policies = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(PreVerificationBindingPolicySchema)))(
    yield* Schema.decodeUnknownEffect(Schema.Array(PreVerificationBindingPolicySchema))([
      {
        channelRefs: ['email'],
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        legalBasisRef: 'fictional-legal-basis:contract',
        policyRef: 'fictional-policy:l2',
        revision: FICTIONAL_REVISION,
        scope: {
          controllerRef: 'fictional-controller',
          dataCategoryRefs: ['fictional:contact'],
          operation: 'FICTIONAL_SEND',
          processingScopeRef: { scopeId: 'fictional-scope', scopeType: 'privacy.processing-scope' },
          purposeRef: 'fictional-purpose',
          purposeVersionId: 'fictional-purpose-v1',
          recipientRefs: ['fictional.communications'],
        },
        sourceModuleId: CUSTOMER_CONTEXT_MODULE,
        sourcePurposeRef: PURPOSE,
        sourceResourceType: ACCOUNT_TYPE,
        tenantId,
        validUntil: FAR_FUTURE,
      },
      {
        channelRefs: ['email'],
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        legalBasisRef: 'fictional-legal-basis:contract',
        legalEntityId,
        policyRef: INVITEE_POLICY.ref,
        revision: INVITEE_POLICY.version,
        scope: {
          controllerRef: 'fictional-controller',
          dataCategoryRefs: ['fictional:contact'],
          operation: 'FICTIONAL_SEND',
          processingScopeRef: { scopeId: 'fictional-invitee-scope', scopeType: 'privacy.processing-scope' },
          purposeRef: 'fictional-purpose',
          purposeVersionId: 'fictional-purpose-v1',
          recipientRefs: ['fictional.communications'],
        },
        sourceModuleId: CUSTOMER_CONTEXT_MODULE,
        sourcePurposeRef: INVITATION.purpose,
        sourceResourceType: INVITATION.recipientResourceType,
        tenantId,
        validUntil: FAR_FUTURE,
      },
    ]),
  );
  const privacyConfiguration = ConfigProvider.fromUnknown({
    ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES: policies,
  });
  /** The same policies after the Privacy owner changed one part of the exact scope or published a new revision. */
  const privacyConfigurationWith = (from: string, to: string) =>
    ConfigProvider.fromUnknown({ ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES: policies.replaceAll(from, to) });
  const account = { moduleId: CUSTOMER_CONTEXT_MODULE, resourceId: SUBJECT, resourceType: ACCOUNT_TYPE } as const;

  // Auth's issuance store double holding one FICTIONAL verification issuance
  const store = makeCommunicationStoreDouble();
  const handoff = yield* CommercePortalAuthProtectedHandoff.pipe(
    Effect.provide(
      protectedHandoffLayer(() => Effect.succeed('CURRENT')).pipe(
        Layer.provide(communicationStoreLayers(store.service)),
      ),
    ),
  );
  const now = yield* DateTime.now;
  const issued = {
    expiresAt: DateTime.add(now, { minutes: 15 }),
    flow: 'verify-email' as const,
    issuanceRef: ISSUANCE,
    issuedAt: now,
    providerSubjectId: SUBJECT,
  };
  yield* handoff.hold(
    {
      endpoint: Redacted.make('holder@example.test'),
      issuance: issued,
      secret: Redacted.make('https://portal.example.test/verify?token=fictional-l2'),
    },
    { request: yield* portalAuthCommunicationRequest(issued, { tenantId }), supersede: true, tenantId },
  );
  // a release is served only for an intent Communications decided PENDING_HANDOFF for this issuance's request (T3-17)
  yield* recordDecided(store.service, ISSUANCE, ['intent-1']);
  const authServices = customerContext.pipe(
    Context.add(CommercePortalAuthProtectedHandoff, handoff),
    Context.add(CommercePortalAuthTrustedScope, { current: Effect.succeed({ tenantId }) }),
  );

  const assess = (principal: TrustedPrincipalContext) =>
    Effect.gen(function* run() {
      const reads = yield* ReadRuntime;
      return yield* reads.runRead({
        input: { issuanceRef: ISSUANCE, recipientSubjectId: SUBJECT },
        principal,
        registration: portalAuthIssuanceSourceRead,
        transport: transport(CUSTOMER_CONTEXT_MODULE),
      });
    }).pipe(Effect.provide(authServices));
  const release = (principal: TrustedPrincipalContext) =>
    Effect.gen(function* run() {
      const reads = yield* ReadRuntime;
      return yield* reads.runRead({
        input: {
          binding: { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' },
          flow: 'verify-email',
          issuanceRef: ISSUANCE,
          recipientSubjectId: SUBJECT,
          slot: 'verification_link',
        },
        principal,
        registration: portalAuthProtectedReleaseRead,
        transport: transport(CUSTOMER_CONTEXT_MODULE),
      });
    }).pipe(Effect.provide(authServices));
  const bind = (principal: TrustedPrincipalContext) =>
    Effect.gen(function* run() {
      const actions = yield* ActionRuntime;
      return yield* actions.runAction({
        payload: {
          occurrence: { occurrenceId: ISSUANCE, validUntil: FAR_FUTURE },
          source: account,
          sourcePurposeRef: PURPOSE,
        },
        principal,
        registration: bindPreVerificationSubjectAction,
        transport: { ...transport(PRIVACY_MODULE), idempotencyKey: randomUUID() },
      });
    }).pipe(Effect.provide(privacy), Effect.provideService(ConfigProvider.ConfigProvider, privacyConfiguration));
  const eligibility = (principal: TrustedPrincipalContext, bindingRef: string, policySource = privacyConfiguration) =>
    Effect.gen(function* run() {
      const reads = yield* ReadRuntime;
      return yield* reads.runRead({
        input: {
          bindingRef,
          channel: 'email',
          consumerModuleId: COMMUNICATIONS_MODULE,
          intendedUse: { ref: 'fictional-policy:l2', version: FICTIONAL_REVISION },
          recipientRef: account,
          sourcePurposeRef: PURPOSE,
        },
        principal,
        registration: preVerificationEligibilityRead,
        transport: transport(PRIVACY_MODULE),
      });
    }).pipe(Effect.provide(privacy), Effect.provideService(ConfigProvider.ConfigProvider, policySource));

  /** Core's gate of the Communications submit Action over the received principal. */
  const submitGate = (principal: TrustedPrincipalContext) =>
    Effect.gen(function* decide() {
      const decisions = yield* AccessDecisionGate;
      const decision = yield* decisions.decide({
        carrier: submitCommunicationRequestAction.descriptor,
        legalEntityScope: submitCommunicationRequestAction.descriptor.legalEntityScope,
        now: DateTime.toDateUtc(yield* DateTime.now),
        // the seal Core's verifier put on the principal (workload, actor) must survive, or the gate judges a bare one
        // a company's call runs in the company the Shell signed into the workload, as Core's operational scope does
        scope: preserveSystemPrincipalContextTrust(
          principal,
          Option.match(Option.fromUndefinedOr(readVerifiedGatewayWorkload(principal)?.legalEntityId), {
            onNone: () => ({ ...principal, correlationId: 'l2-submit' }),
            onSome: (company) => ({ ...principal, correlationId: 'l2-submit', legalEntityId: company }),
          }),
        ),
      });
      return [decision.outcome, ...decision.reasons.map(({ code }) => code)];
    }).pipe(Effect.provide(gate));

  /** Core's gate of Catalog's document disclosure Read over the principal Catalog's verifier produced. */
  const disclosureGate = (principal: TrustedPrincipalContext) =>
    Effect.gen(function* decide() {
      const decisions = yield* AccessDecisionGate;
      const { descriptor } = catalogDocumentDisclosureRead;
      const decision = yield* decisions.decide({
        carrier: {
          accessDeclaration: descriptor.accessDeclaration,
          accessWorkload: descriptor.accessWorkload,
          entrypoint: descriptor.entrypoint,
          schemaVersion: descriptor.schemaVersion,
        },
        legalEntityScope: descriptor.legalEntityScope,
        now: DateTime.toDateUtc(yield* DateTime.now),
        scope: preserveSystemPrincipalContextTrust(principal, { ...principal, correlationId: 'l2-disclosure' }),
      });
      return [decision.outcome, ...decision.reasons.map(({ code }) => code)];
    }).pipe(Effect.provide(gate));

  /**
   * Catalog's own decision (the real `run` of the Read) as the principal its verifier produced. LABELLED TEST SETUP: the
   * Catalog tables are no part of this world, so the one active document assignment is a double, and Core Media's answer
   * about the asset is `readable` (its real answer is the Shell's `core-media-e2e-document-download`).
   */
  const discloseDocument = Effect.fn('L2.discloseDocument')(function* discloseDocumentOf(
    principal: TrustedPrincipalContext,
    document: {
      /** The document the ask names, when it is not the one Catalog holds. */
      readonly askedDocumentId?: string;
      readonly assetId: string;
      readonly documentId: string;
      readonly readable: boolean;
    },
  ) {
    const scope = preserveSystemPrincipalContextTrust(principal, { ...principal, correlationId: 'l2-disclosure' });
    const standIn = makeExecutionStandIn(
      {},
      {
        answers: {},
        operationAt: DateTime.makeUnsafe('2026-12-11T00:00:00.000Z'),
        services: () => ({
          assignment: (id: string) =>
            Effect.succeed(
              id === document.documentId
                ? Option.some({
                    ownerModuleId: 'core.media',
                    ownerResourceId: document.assetId,
                    ownerResourceType: 'core.media.asset',
                    ownerTenantId: tenantId,
                    resourceKind: 'DOCUMENT' as const,
                    state: 'ACTIVE' as const,
                  })
                : Option.none(),
            ),
        }),
      },
    );
    const request = yield* Schema.decodeUnknownEffect(CatalogDocumentDisclosureRequestSchema)({
      attemptId: 'attempt-1',
      documentRef: {
        moduleId: CATALOG_MODULE,
        resourceId: document.askedDocumentId ?? document.documentId,
        resourceType: 'commerce.catalog.document-assignment',
        tenantId,
      },
      recipientRef: {
        moduleId: CUSTOMER_CONTEXT_MODULE,
        resourceId: 'customer-1',
        resourceType: 'commerce.customer-context.customer',
        tenantId,
      },
    });
    return yield* runCatalogDocumentDisclosure(request, {
      access: {},
      call: standIn.call,
      execution: {
        compositionRevision: snapshot.composition.revision,
        identity: RequestExecutionSchema.make({ via: 'workload' }),
        operationKey: 'commerce.catalog.api.catalog-document-disclosure',
        owningModuleKey: CATALOG_MODULE,
      },
      readKey: 'commerce.catalog.api.catalog-document-disclosure',
      scope,
      transaction: standIn.transaction,
    }).pipe(
      Effect.provideService(CatalogDocumentAssetCheck, () => Effect.succeed(document.readable)),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_DOCUMENT_LINK_BASE_URL: 'https://shell.example.test/shell-super-app-api' }),
      ),
      Effect.provide(FetchHttpClient.layer),
    );
  });

  /** Party Registry's own runtime, over its own database role. */
  const partyExecutor = yield* testCoreDatabase.pipe(
    Effect.provide(yield* connectAs(isolated.connections.runtime.connectionString, PARTY_REGISTRY_REQUEST_IDENTITY)),
  );
  const partyPersistence = Layer.succeed(CoreDatabase, { executor: partyExecutor });
  const partyAccess = AccessDecisionLive.pipe(Layer.provideMerge(accessPorts), Layer.provide(partyPersistence));
  const party = yield* Layer.build(
    Layer.mergeAll(
      makeReadRuntimeLive({ appId: PARTY_APP, buildMarker: markerOf(PARTY_APP) }, partyRegistryRegistration).pipe(
        Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer)))),
        Layer.provide(
          Layer.mergeAll(
            partyPersistence,
            composition,
            ModuleEntrypointGatewayLive.pipe(
              Layer.provide(
                ModuleStateGateLive.pipe(
                  Layer.provide(TenantModuleStateServiceLive.pipe(Layer.provide(partyPersistence))),
                ),
              ),
            ),
            OperationalScopeResolverLive.pipe(
              Layer.provide(Layer.mergeAll(partyPersistence, ContextAccessLive, partyAccess)),
            ),
            ContextAccessLive,
            partyAccess,
            NodeCrypto.layer,
          ),
        ),
      ),
      PartyRegistryAuthenticationNamespaceRegistryLive,
      NodeCrypto.layer,
    ),
  );

  return {
    actingForInvitationRelay,
    actingForPortalRelay,
    actingForRelay,
    admin,
    adminPrincipal,
    assess,
    bind,
    claimed: relayed,
    composition,
    customerContext,
    deliver,
    discloseDocument,
    disclosureGate,
    eligibility,
    handoffAsk,
    handoffIdentity,
    handoffRelay,
    handoffRelayKey,
    handoffSystem,
    intakeAsk,
    invitationRelay,
    invocation,
    issue,
    legalEntityId,
    party,
    privacy,
    privacyConfiguration,
    privacyConfigurationWith,
    received,
    record,
    release,
    runtimeConnectionString: isolated.connections.runtime.connectionString,
    snapshotRevision: snapshot.composition.revision,
    sourceIdentity,
    sourceSystem,
    submitGate,
    tenantId,
    unsignedConfiguration,
    workerSubject,
  };
});

/** `issued`, or the closed code the Shell refused the delegated context with. */
const issuanceOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) => {
      if (Exit.isSuccess(exit)) {
        return 'issued';
      }
      const failure = Cause.squash(exit.cause);
      return Predicate.hasProperty(failure, 'code') ? String(failure.code) : 'other';
    }),
  );

const OWNER_CALL_NAMES = ['assessment', 'release', 'eligibility'] as const;

const OWNER_REFUSAL = /^(?:ReadPermissionDenied|OperationAccessDenied|OperationContextDenied)$/u;
const tagOfCause = <E,>(cause: Cause.Cause<E>) => {
  const failure = Cause.squash(cause);
  return Predicate.hasProperty(failure, '_tag') ? String(failure._tag) : 'untagged';
};
/** `answered`, or the tag of the failure an owner refused the call with. */
const refusalTagOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(Effect.map((exit) => (Exit.isSuccess(exit) ? 'answered' : tagOfCause(exit.cause))));

describe('Who the Shell issues an owner call to, and whether the owner receives it (#1618)', () => {
  // one world: deriving the contracts and cloning the database takes tens of seconds
  it.live(
    'issues the source worker hops, the intake asks and the pre-handoff asks, and every owner receives them',
    () =>
      Effect.gen(function* ownerAdmission() {
        const w = yield* world;
        // the enrolment of each job binds exactly its own receiver keys, so each key has one system holder (rule 3)
        expect(w.handoffIdentity).toEqual({
          bindable: [
            ASSESS_KEY,
            RELEASE_KEY,
            INVITATION_ASSESS_KEY,
            INVITATION_RELEASE_KEY,
            PARTY_ADDRESS_KEY,
            PRIVACY_ASK_KEY,
            PRIVACY_SOURCE_PROCESSING_KEY,
            DOCUMENT_DISCLOSURE_KEY,
          ].toSorted(),
          // Catalog is installed, so the document disclosure ask has its receiver
          pending: [],
        });
        expect(w.sourceIdentity).toEqual({ bindable: [REQUEST_SOURCE, BIND_SOURCE].toSorted(), pending: [] });

        // the Portal Auth source worker binds the subject, then submits
        const bindContext = yield* w.issue(
          CUSTOMER_CONTEXT_APP,
          PRIVACY_APP,
          w.workerSubject(
            w.claimed.source,
            'privacy.core.pre-verification-subject.bind',
            PORTAL_AUTH_SOURCE_REQUIREMENTS.BIND_SUBJECT.key,
          ),
        );
        const bound = yield* w.bind(yield* w.received(PRIVACY_APP, bindContext.token));
        const submitSubject = w.workerSubject(
          w.claimed.source,
          'communications.core.communication-request.submit',
          PORTAL_AUTH_SOURCE_REQUIREMENTS.SUBMIT_REQUEST.key,
        );
        const submitContext = yield* w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, submitSubject);
        const submitter = yield* w.received(COMMUNICATIONS_APP, submitContext.token);
        expect(submitter.principalId).toBe(w.sourceSystem);
        expect(yield* w.submitGate(submitter)).toEqual(ALLOWED_BY_WORKLOAD);

        // intake: Communications asks Auth and Privacy under the very assertion it received
        const intakeAssessment = yield* w.intakeAsk('assessment', submitContext.token);
        const intakeAssessor = yield* w.received(CUSTOMER_CONTEXT_APP, intakeAssessment.token);
        expect(intakeAssessor.principalId).toBe(w.handoffSystem);
        expect(yield* w.assess(intakeAssessor)).toMatchObject({ kind: 'FACTS' });
        const intakeEligibility = yield* w.intakeAsk('eligibility', submitContext.token);
        expect(
          yield* w.eligibility(yield* w.received(PRIVACY_APP, intakeEligibility.token), bound.bindingRef),
        ).toMatchObject({ outcome: 'ALLOWED' });
        // no release at intake
        expect(yield* issuanceOf(w.intakeAsk('release', submitContext.token))).not.toBe('issued');

        // the pre-handoff delivery the relay started: all three owner calls
        const assessment = yield* w.handoffAsk('assessment', w.claimed.prepare);
        expect(yield* w.assess(yield* w.received(CUSTOMER_CONTEXT_APP, assessment.token))).toMatchObject({
          kind: 'FACTS',
          verdict: { kind: 'CURRENT' },
        });
        const released = yield* w.handoffAsk('release', w.claimed.prepare);
        expect(yield* w.release(yield* w.received(CUSTOMER_CONTEXT_APP, released.token))).toMatchObject({
          kind: 'RELEASED',
          slot: 'verification_link',
        });
        const asked = yield* w.handoffAsk('eligibility', w.claimed.prepare);
        expect(yield* w.eligibility(yield* w.received(PRIVACY_APP, asked.token), bound.bindingRef)).toMatchObject({
          outcome: 'ALLOWED',
        });

        // #1790 A1: each ask is a new decision on the owner's policy as it is now, so a change never reuses ALLOWED
        const askedAfter = Effect.fn('L2.askedAfterPolicyChange')(function* ask(from: string, to: string) {
          const again = yield* w.handoffAsk('eligibility', w.claimed.prepare);
          return yield* w.eligibility(
            yield* w.received(PRIVACY_APP, again.token),
            bound.bindingRef,
            w.privacyConfigurationWith(from, to),
          );
        });
        // another processing scope under the same revision: decided in that scope, nothing of the earlier one
        const moved = JSON.stringify(yield* askedAfter('"fictional-scope"', '"fictional-scope-2"'));
        expect(moved).toContain('privacy-restriction:absent:fictional-scope-2');
        expect(moved).not.toContain('privacy-restriction:absent:fictional-scope"');
        // a new policy revision: the intended use named before it is no longer ALLOWED
        expect(yield* askedAfter(FICTIONAL_REVISION, `${FICTIONAL_REVISION}-next`)).toMatchObject({
          eligibility: { outcome: 'NOT_EVALUATED', reasonCode: 'INTENDED_USE_NOT_CURRENT' },
          outcome: 'DENIED',
        });

        // the relay principal is an originator of the module: what the module credential may then do for it reaches no
        // owner call of this chain (design 4.4 c). The Shell issues the context; every receiver refuses it.
        const acting = yield* w.actingForRelay(CUSTOMER_CONTEXT_APP);
        const asRelay = yield* w.received(CUSTOMER_CONTEXT_APP, acting.token);
        expect(yield* refusalTagOf(w.assess(asRelay))).toMatch(OWNER_REFUSAL);
        const releasing = yield* w.actingForRelay(CUSTOMER_CONTEXT_APP);
        expect(yield* refusalTagOf(w.release(yield* w.received(CUSTOMER_CONTEXT_APP, releasing.token)))).toMatch(
          OWNER_REFUSAL,
        );
        const actingPrivacy = yield* w.actingForRelay(PRIVACY_APP);
        const privacyAnswer = yield* Effect.exit(
          w.eligibility(yield* w.received(PRIVACY_APP, actingPrivacy.token), bound.bindingRef),
        );
        // Privacy refuses at Core's gate, or answers that this caller holds no Current authority: never an evaluation
        expect(
          Exit.isFailure(privacyAnswer)
            ? OWNER_REFUSAL.test(tagOfCause(privacyAnswer.cause))
            : privacyAnswer.value.outcome === 'DENIED' && Predicate.hasProperty(privacyAnswer.value, 'reason'),
        ).toBe(true);

        // the Portal Auth relay principal is an originator of Customer Context: acting for it submits no request
        const actingSubmit = yield* w.actingForPortalRelay(COMMUNICATIONS_APP);
        expect(yield* w.submitGate(yield* w.received(COMMUNICATIONS_APP, actingSubmit.token))).toEqual([
          'DENIED',
          'deny.actor_forbidden',
        ]);

        // the invitation relay principal is an originator too (design 4.4 c): the Shell issues, the receiver refuses
        const actingInvitation = yield* w.actingForInvitationRelay(COMMUNICATIONS_APP);
        expect(yield* w.submitGate(yield* w.received(COMMUNICATIONS_APP, actingInvitation.token))).toEqual([
          'DENIED',
          'deny.actor_forbidden',
        ]);

        // refusals: the reconcile worker, an unrelayed delivery, a company the originating invocation never had, and a
        // call that names no declared requirement
        for (const name of OWNER_CALL_NAMES) {
          const call = OWNER_CALLS[name];
          expect([name, 'reconcile', yield* issuanceOf(w.handoffAsk(name, w.claimed.reconcile))]).toEqual([
            name,
            'reconcile',
            'forbidden',
          ]);
          expect([name, 'unrelayed', yield* issuanceOf(w.handoffAsk(name, w.claimed.unrelayed))]).toEqual([
            name,
            'unrelayed',
            'forbidden',
          ]);
          expect([
            name,
            'company',
            yield* issuanceOf(w.handoffAsk(name, w.claimed.prepare, { legalEntityId: w.legalEntityId })),
          ]).toEqual([name, 'company', 'forbidden']);
          expect([
            name,
            'no requirement',
            yield* issuanceOf(
              w.issue(COMMUNICATIONS_APP, call.audience, w.workerSubject(w.claimed.prepare, call.declarationKey)),
            ),
          ]).toEqual([name, 'no requirement', 'forbidden']);
        }
      }).pipe(Effect.scoped, Effect.provide(platform)),
    600_000,
  );
});

/** Every value is FICTIONAL. */
const INVITEE_ADDRESS = 'invitee.fictional@example.test';
const OTHER_INVITEE_ADDRESS = 'second-invitee.fictional@example.test';
const CAPTURE_MARKER = 'l2-invitation-chain-log-capture';
const COMPANY_DISPLAY_NAME = 'FICTIONAL Invitation Shop';
const CLAIM_PAGE = 'https://shop.fictional.example/invitation';
const SHELL_ISSUE_PATH = '/shell-super-app-api/auth/delegated/gateway-context';
const PARTY_READ_PATH = '/party-registry-api/reads/contact-point-original-email';
const PARTY_LINK_PATH = '/party-registry-api/reads/contact-point-counterparty-link';
const SUBMIT_DECLARATION = 'communications.core.communication-request.submit';
const BIND_DECLARATION = 'privacy.core.pre-verification-subject.bind';
const PARTY_DECLARATION = 'party.registry.contact-point-original-email.read';
const ASSESSMENT_READ_KEY = 'commerce.customer-context.api.counterparty-invitation-assessment';
const INVITATION_RESOURCE_TYPE = 'commerce.customer-context.counterparty-access-invitation';
const INTENT_PREPARED_TOPIC = 'communications.core.message-intent-prepared.v1';
const HANDOFF_REQUESTED_TOPIC = 'communications.core.message-handoff-requested.v1';
const DELIVERY_REQUESTED_TOPIC = 'commerce.customer-context.counterparty-invitation-delivery-requested.v1';
const COMMUNICATION_REQUESTED_TOPIC = 'commerce.customer-context.counterparty-invitation-communication-requested.v1';
const OBSERVATION_REQUESTED_TOPIC =
  'commerce.customer-context.counterparty-invitation-communication-observation-requested.v1';
const OUTCOME_FEED_DECLARATION = 'communications.core.communication-outcome-feed.read';
const CREATE_INVITATION_ACTION = 'commerce.customer-context.create-counterparty-access-invitation';

const recordingInto = (into: Tracer.NativeSpan[]) =>
  Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      into.push(span);
      return span;
    },
  });
/** What a span carries beside how it ended: its name, attributes and events. */
const exportedOf = (span: Tracer.NativeSpan) =>
  Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))([
    span.name,
    [...span.attributes],
    span.events.map(([name, , attributes]) => [name, attributes]),
  ]);
const endOf = (span: Tracer.NativeSpan) =>
  Match.value(span.status).pipe(
    Match.tag('Ended', ({ exit }) => String(exit)),
    Match.orElse(() => ''),
  );

const handoffOfWorkload = (principal: TrustedPrincipalContext) =>
  readVerifiedGatewayWorkload(principal)?.invitationHandoff;
const companyOf = (principal: TrustedPrincipalContext) => readVerifiedGatewayWorkload(principal)?.legalEntityId;

/** What the Shell said to one delegated request: `issued`, or its closed refusal. */
const refusedByShell = <A, E, R>(why: string, effect: Effect.Effect<A, E, R>) =>
  issuanceOf(effect).pipe(Effect.map((outcome) => expect([why, outcome]).toEqual([why, 'forbidden'])));

/**
 * One company's committed invitation and the Core evidence of its chain. REAL: the invitation owner's port over the same
 * database seals the proof, and the delivery message is built by the Action's own builder. LABELLED: the invocation,
 * event and message rows of the create and relay Actions are written here as Core writes them.
 */
const invitationChain = Effect.gen(function* chain() {
  const w = yield* world;
  const sql = yield* PgClient.PgClient.pipe(Effect.provide(w.admin));
  const { legalEntityId, tenantId } = w;
  const otherCompany = randomUUID();
  yield* sql`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
    values (${otherCompany}::uuid, ${tenantId}::uuid, 'FICTIONAL other company', 'CZ', '2', 'active')`;

  // the company's Counterparty
  const counterpartyId = randomUUID();
  const organizationId = randomUUID();
  yield* sql`insert into party.parties (party_id, tenant_id, current_type) values (${organizationId}::uuid, ${tenantId}::uuid, 'ORGANIZATION')`;
  yield* sql`insert into party.counterparties (counterparty_id, tenant_id, party_id, legal_entity_id, creation_reason, evidence_refs, source_record_refs, provenance_source, provenance_method, accepted_by_action_invocation_id, accepted_by_principal_id, policy_version)
    values (${counterpartyId}::uuid, ${tenantId}::uuid, ${organizationId}::uuid, ${legalEntityId}::uuid, 'FICTIONAL', '["fictional-evidence"]'::jsonb, '[]'::jsonb, 'USER_ASSERTION', 'MANUAL_CONFIRMATION', ${randomUUID()}::uuid, ${w.adminPrincipal}::uuid, 'counterparty.v1')`;

  const realm: CounterpartyInvitationRealm = {
    counterpartyPurchasingProfileId: randomUUID(),
    counterpartyResourceId: counterpartyId,
    inviterAuthBindingId: randomUUID(),
    inviterPrincipalId: w.adminPrincipal,
    legalEntityId,
    recipientAuthBindingId: randomUUID(),
    recipientPrincipalId: randomUUID(),
    storefrontAuthBindingId: randomUUID(),
    storefrontPrincipalId: randomUUID(),
    tenantId,
  };
  yield* sql.withTransaction(
    Effect.gen(function* counterpartyRows() {
      yield* sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`;
      yield* sql`insert into commerce_customer_context.customer_profiles
        (customer_profile_id, tenant_id, legal_entity_id, profile_kind, lifecycle, revision)
        values (${realm.counterpartyPurchasingProfileId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, 'COUNTERPARTY', 'ACTIVE', 1)`;
      yield* sql`insert into commerce_customer_context.counterparty_purchasing_profiles
        (counterparty_purchasing_profile_id, tenant_id, legal_entity_id, counterparty_resource_id)
        values (${realm.counterpartyPurchasingProfileId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, ${realm.counterpartyResourceId})`;
      yield* sql`insert into commerce_customer_context.counterparty_commerce_access_grants
        (tenant_id, legal_entity_id, counterparty_purchasing_profile_id, lifecycle, permission_code,
         principal_id, revision, action_invocation_id, actor_principal_id)
        values (${tenantId}::uuid, ${legalEntityId}::uuid, ${realm.counterpartyPurchasingProfileId}::uuid, 'ACTIVE',
                'counterparty.access.manage', ${realm.inviterPrincipalId}::uuid, 1, ${randomUUID()}::uuid, ${realm.inviterPrincipalId}::uuid)`;
    }),
  );

  const capture = makeCapturingCounterpartyInvitationProofSealer();
  const inviting = yield* counterpartyAccessOwnerRun(realm, w.runtimeConnectionString);
  /** One committed invitation of the company, to one person of its own. */
  const invite = Effect.fn('L2.invite')(function* invited(address: string) {
    // the invitee's e-mail Contact Point in Party Registry, which only Party Registry may answer with
    const partyId = randomUUID();
    const contactPointId = randomUUID();
    yield* sql`insert into party.parties (party_id, tenant_id, current_type) values (${partyId}::uuid, ${tenantId}::uuid, 'PERSON')`;
    // the person as the Counterparty's contact person: why Create admitted this contact
    yield* sql`insert into party.party_relationships (tenant_id, from_party_id, to_party_id, relationship_type, valid_from, provenance_source, provenance_method, accepted_by_action_invocation_id, accepted_by_principal_id, policy_version)
    values (${tenantId}::uuid, ${partyId}::uuid, ${organizationId}::uuid, 'CONTACT_PERSON_OF', now() - interval '10 days', 'USER_ASSERTION', 'MANUAL_CONFIRMATION', ${randomUUID()}::uuid, ${w.adminPrincipal}::uuid, 'party-relationship.v1')`;
    yield* sql`insert into party.party_contact_points (contact_point_id, tenant_id, party_id, contact_point_type, display_value, normalized_value, normalization_version, privacy_classification, provenance_method, provenance_source, policy_version, accepted_by_action_invocation_id, accepted_by_principal_id, valid_from)
    values (${contactPointId}::uuid, ${tenantId}::uuid, ${partyId}::uuid, 'EMAIL', ${address}, ${address}, 'v1', 'PERSONAL', 'MANUAL_CONFIRMATION', 'USER_ASSERTION', 'party-contact-point.v1', ${randomUUID()}::uuid, ${w.adminPrincipal}::uuid, now() - interval '1 day')`;
    const issueInvocation = yield* w
      .invocation(w.adminPrincipal, CREATE_INVITATION_ACTION, { company: legalEntityId })
      .pipe(Effect.provide(w.admin));
    const expiresAt = Schema.decodeUnknownSync(AccessInstantSchema)(yield* inviting.expiryInOneDay);
    const created = yield* inviting.run((transaction) =>
      withCounterpartyAccessPort(realm, transaction, capture.live, (port) =>
        port.createInvitation({
          ...counterpartyInvitationOwnerRequest(realm),
          actionInvocationId: issueInvocation,
          deliveryMethod: 'VERIFIED_CONTACT_POINT',
          deliveryReference: `${contactPointId}:1`,
          expiresAt,
          intendedPermissions: ['counterparty.purchase.submit'],
          reason: 'FICTIONAL invitation chain',
        }),
      ).pipe(Effect.orDie),
    );
    const sealed = capture.staged.at(-1);
    if (sealed === undefined || created.deliveryRequest === undefined) {
      return yield* Effect.die('The owner sealed no proof');
    }
    const { invitation } = created;
    const delivery = invitationDeliveryRequestedPayload({
      deliveryRequest: created.deliveryRequest,
      invitation,
      issueActionInvocationId: issueInvocation,
      legalEntityId,
    });
    const subject = {
      moduleKey: CUSTOMER_CONTEXT_MODULE,
      resourceId: invitation.invitationRef.resourceId,
      resourceType: INVITATION_RESOURCE_TYPE,
    };
    const wire = Schema.decodeUnknownSync(Schema.Json)(delivery);
    yield* w
      .record({ origin: issueInvocation, payload: wire, subject, topic: DELIVERY_REQUESTED_TOPIC })
      .pipe(Effect.provide(w.admin));

    /** The relay Action's message of one reference, claimed by the source worker. */
    const sourceDeliveryOf = (relayed: Schema.Json) =>
      Effect.gen(function* relayedDelivery() {
        const relay = yield* w.invocation(w.invitationRelay, INVITATION_RELAY_ACTION);
        const message = yield* w.record({
          origin: relay,
          payload: { delivery: relayed },
          subject,
          topic: COMMUNICATION_REQUESTED_TOPIC,
        });
        return yield* w.deliver(message, CUSTOMER_CONTEXT_APP, INVITATION_SOURCE_WORKER_KEY);
      }).pipe(Effect.provide(w.admin));

    const assessmentInput = Schema.decodeUnknownSync(CounterpartyInvitationAssessmentRequestSchema)({
      contactProofReference: sealed.binding.proofReference,
      counterpartyId: sealed.binding.counterpartyResourceId,
      invitationId: sealed.binding.invitationId,
      issueActionInvocationId: sealed.binding.issueActionInvocationId,
      proofReference: sealed.binding.proofReference,
    });
    return {
      assessmentInput,
      contactPointId,
      delivery: wire,
      personId: partyId,
      reference: Schema.decodeUnknownSync(DeliveryReferenceSchema)(wire),
      /** The release Communications asks for in the handoff of one of its intents. */
      releaseInputFor: (intentId: string) =>
        Schema.decodeUnknownSync(CounterpartyInvitationReleaseRequestSchema)({
          ...assessmentInput,
          binding: { attemptId: 'attempt-1', intentId, templateContentDigest: 'digest-1' },
        }),
      secret: sealed.secret,
      source: yield* sourceDeliveryOf(wire),
      sourceDeliveryOf,
      subject,
    };
  });

  return { ...(yield* invite(INVITEE_ADDRESS)), capture, invite, otherCompany, w };
});

describe('The company invitation chain (#1405, owner decision OD-5 option B)', () => {
  it.live(
    'issues exactly the reviewed company calls for the company that issued the invitation, and the owners answer them',
    () =>
      Effect.gen(function* invitationCompanyChain() {
        const c = yield* invitationChain;
        const { w } = c;
        const company = w.legalEntityId;
        // everything logged or traced while the chain runs, scanned at the end
        const logged: string[] = [];
        const spans: Tracer.NativeSpan[] = [];
        // Party Registry is the owner of the address: its own Read is traced apart
        const ownerSpans: Tracer.NativeSpan[] = [];
        const recording = recordingInto(spans);
        // the marker proves the capture is attached around each step, whatever the chain itself chooses to log
        const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.logInfo(CAPTURE_MARKER).pipe(
            Effect.andThen(effect),
            Effect.provide(
              Logger.layer([
                Logger.formatStructured.pipe(
                  Logger.map((entry) => logged.push(Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(entry))),
                ),
              ]),
            ),
            Effect.provideService(Tracer.Tracer, recording),
          );

        const sourceAsk = (declarationKey: string, requirementKey: string, extra: Record<string, string> = {}) => ({
          ...w.workerSubject(c.source, declarationKey, requirementKey),
          legalEntityId: company,
          ...extra,
        });
        const submitAsk = (extra: Record<string, string> = {}) =>
          sourceAsk(SUBMIT_DECLARATION, INVITATION_SOURCE_REQUIREMENT.key, extra);
        const bindAsk = (extra: Record<string, string> = {}) =>
          sourceAsk(BIND_DECLARATION, INVITATION_BIND_REQUIREMENT.key, extra);

        // the source worker: bind, then submit, in the company of the invitation
        const request = yield* counterpartyInvitationCommunicationRequest(c.reference);
        const bindPayload = Option.getOrThrow(preVerificationBindPayloadOfRequest(request));
        const bindContext = yield* observed(w.issue(CUSTOMER_CONTEXT_APP, PRIVACY_APP, bindAsk()));
        const binder = yield* w.received(PRIVACY_APP, bindContext.token);
        // the system principal stays Tenant-local: the company is the Shell's signed workload scope
        expect(companyOf(binder)).toBe(company);
        const bind = (payload: typeof bindPayload) =>
          Effect.gen(function* run() {
            const actions = yield* ActionRuntime;
            return yield* actions.runAction({
              payload: Schema.decodeUnknownSync(bindPreVerificationSubjectAction.descriptor.payloadSchema)(payload),
              principal: binder,
              registration: bindPreVerificationSubjectAction,
              transport: { ...transport(PRIVACY_MODULE), idempotencyKey: randomUUID() },
            });
          }).pipe(
            Effect.provide(w.privacy),
            Effect.provideService(ConfigProvider.ConfigProvider, w.privacyConfiguration),
          );
        const bound = yield* observed(bind(bindPayload));
        const submitContext = yield* observed(w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, submitAsk()));
        const submitter = yield* w.received(COMMUNICATIONS_APP, submitContext.token);
        expect([companyOf(submitter), submitter.principalId]).toEqual([company, w.sourceSystem]);
        expect(yield* w.submitGate(submitter)).toEqual(ALLOWED_BY_WORKLOAD);

        // no other company, Tenant, caller or route, from the very delivery that was just admitted
        yield* refusedByShell(
          'another company',
          w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, submitAsk({ legalEntityId: c.otherCompany })),
        );
        yield* refusedByShell(
          'another company for the bind',
          w.issue(CUSTOMER_CONTEXT_APP, PRIVACY_APP, bindAsk({ legalEntityId: c.otherCompany })),
        );
        yield* refusedByShell(
          'another Tenant',
          w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, submitAsk({ tenantId: randomUUID() })),
        );
        yield* refusedByShell('another calling module', w.issue(COMMUNICATIONS_APP, PRIVACY_APP, bindAsk()));
        yield* refusedByShell(
          'a call outside the reviewed routes',
          w.issue(
            CUSTOMER_CONTEXT_APP,
            CUSTOMER_CONTEXT_APP,
            sourceAsk(OWNER_CALLS.invitationAssessment.declarationKey, INVITATION_SOURCE_REQUIREMENT.key),
          ),
        );
        yield* refusedByShell(
          'the Portal Auth source worker naming a company',
          w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, {
            ...w.workerSubject(
              w.claimed.source,
              SUBMIT_DECLARATION,
              PORTAL_AUTH_SOURCE_REQUIREMENTS.SUBMIT_REQUEST.key,
            ),
            legalEntityId: company,
          }),
        );
        // a relayed reference is only a claim: the company Core recorded on the issuing Action decides
        const forged = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(c.delivery);
        for (const [why, relayed, named] of [
          [
            'a relayed reference claiming another company',
            { ...forged, legalEntityId: c.otherCompany },
            c.otherCompany,
          ],
          ['a relayed reference naming another proof', { ...forged, proofReference: randomUUID() }, company],
          ['a relayed reference with a later expiry', { ...forged, expiresAt: FAR_FUTURE }, company],
          ['a relayed reference with another issue instant', { ...forged, issuedAt: FAR_FUTURE }, company],
          [
            'a relayed reference naming an unknown issue',
            { ...forged, issueActionInvocationId: randomUUID() },
            company,
          ],
        ] as const) {
          const claimed = yield* c.sourceDeliveryOf(relayed);
          yield* refusedByShell(
            why,
            w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, {
              ...w.workerSubject(claimed, SUBMIT_DECLARATION, INVITATION_SOURCE_REQUIREMENT.key),
              legalEntityId: named,
            }),
          );
        }

        // the invitation owner's Read with the deployment's own suppliers; the Shell and Party Registry are one loopback
        // HTTP peer (labelled) that runs the real issuance and the real Party Read
        const readParty = (principal: TrustedPrincipalContext, input: ContactPointOriginalEmailRequest) =>
          Effect.gen(function* run() {
            const reads = yield* ReadRuntime;
            return yield* reads.runRead({
              input,
              principal,
              registration: contactPointOriginalEmailRead,
              transport: transport(PARTY_MODULE),
            });
          }).pipe(Effect.provide(w.party), Effect.provideService(Tracer.Tracer, recordingInto(ownerSpans)));
        const readLink = (principal: TrustedPrincipalContext, input: ContactPointCounterpartyLinkRequest) =>
          Effect.gen(function* run() {
            const reads = yield* ReadRuntime;
            return yield* reads.runRead({
              input,
              principal,
              registration: contactPointCounterpartyLinkRead,
              transport: transport(PARTY_MODULE),
            });
          }).pipe(Effect.provide(w.party), Effect.provideService(Tracer.Tracer, recordingInto(ownerSpans)));
        const partyAsked: TrustedPrincipalContext[] = [];
        const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
        yield* server.serve(
          HttpServerRequest.HttpServerRequest.use((incoming) =>
            observed(
              Effect.gen(function* respond() {
                const { pathname } = new URL(incoming.url, 'http://l2.test');
                const body = yield* incoming.json;
                if (pathname === SHELL_ISSUE_PATH) {
                  // the wire form the production transport sent, which the issuance decodes itself
                  const payload = yield* Schema.decodeUnknownEffect(
                    Schema.toEncoded(GatewayDelegatedContextRequestSchema),
                  )(body);
                  const issued = yield* w.issue(CUSTOMER_CONTEXT_APP, PARTY_APP, payload.subject);
                  return yield* HttpServerResponse.json({
                    // the Shell answers a path, resolved against its own origin by the caller
                    apiBaseUrl: '/party-registry-api',
                    compositionRevision: w.snapshotRevision,
                    expiresAt: 4_070_908_800,
                    token: issued.token,
                  });
                }
                if (pathname === PARTY_READ_PATH) {
                  const token = (incoming.headers['authorization'] ?? '').replace(/^Bearer /u, '');
                  const principal = yield* w.received(PARTY_APP, token);
                  partyAsked.push(principal);
                  const input = yield* Schema.decodeUnknownEffect(ContactPointOriginalEmailRequestSchema)(body);
                  const answer = yield* readParty(principal, input);
                  return yield* HttpServerResponse.json(
                    yield* Schema.encodeEffect(ContactPointOriginalEmailResponseSchema)(answer),
                  );
                }
                if (pathname === PARTY_LINK_PATH) {
                  const token = (incoming.headers['authorization'] ?? '').replace(/^Bearer /u, '');
                  const principal = yield* w.received(PARTY_APP, token);
                  partyAsked.push(principal);
                  const input = yield* Schema.decodeUnknownEffect(ContactPointCounterpartyLinkRequestSchema)(body);
                  const answer = yield* readLink(principal, input);
                  return yield* HttpServerResponse.json(
                    yield* Schema.encodeEffect(ContactPointCounterpartyLinkResponseSchema)(answer),
                  );
                }
                return HttpServerResponse.empty({ status: 404 });
              }),
            ).pipe(Effect.orDie),
          ),
        );
        if (!NetAddress.isInetAddress(server.address)) {
          return yield* Effect.die('The loopback Shell and Party peer must bind one TCP server');
        }
        const environment = ConfigProvider.fromUnknown({
          [INVITATION_CLAIM_LINK_TEMPLATES_VARIABLE]: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))([
            {
              legalEntityId: company,
              template: `${CLAIM_PAGE}/{invitationId}#reference={proofReference}&proof={proof}`,
              tenantId: w.tenantId,
            },
          ]),
          [INVITATION_COMPANY_NAMES_VARIABLE]: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))([
            { displayName: COMPANY_DISPLAY_NAME, legalEntityId: company, tenantId: w.tenantId },
          ]),
          ONTOS_GATEWAY_MODULE_API_KEY: 'l2-customer-context-module-api-key',
          ONTOS_SHELL_GATEWAY_BASE_URL: `http://127.0.0.1:${server.address.port}/shell-super-app-api`,
        });
        // the release records the recipient digest with the owner's SHA-256, as the deployment's platform crypto gives it
        const facts = yield* Layer.build(
          Layer.merge(counterpartyInvitationMessageFactsLive, commerceAuthSha256Live).pipe(
            Layer.provide(NodeCrypto.layer),
          ),
        );
        const invitationServices = w.customerContext.pipe(
          Context.merge(yield* Layer.build(c.capture.live)),
          Context.merge(facts),
        );
        const owned = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          observed(effect).pipe(
            Effect.provide(invitationServices),
            Effect.provideService(ConfigProvider.ConfigProvider, environment),
          );
        const assess = (principal: TrustedPrincipalContext) =>
          owned(
            Effect.gen(function* run() {
              const reads = yield* ReadRuntime;
              return yield* reads.runRead({
                input: c.assessmentInput,
                principal,
                registration: counterpartyInvitationAssessmentRead,
                transport: transport(CUSTOMER_CONTEXT_MODULE),
              });
            }),
          );
        const releaseInvitation = (
          principal: TrustedPrincipalContext,
          input: typeof CounterpartyInvitationReleaseRequestSchema.Type,
        ) =>
          owned(
            Effect.gen(function* run() {
              const reads = yield* ReadRuntime;
              return yield* reads.runRead({
                input,
                principal,
                registration: counterpartyInvitationReleaseRead,
                transport: transport(CUSTOMER_CONTEXT_MODULE),
              });
            }),
          );
        const askEligibility = (
          principal: TrustedPrincipalContext,
          bindingRef: string,
          recipient: typeof bindPayload,
        ) =>
          Effect.gen(function* run() {
            const reads = yield* ReadRuntime;
            return yield* reads.runRead({
              input: Schema.decodeUnknownSync(preVerificationEligibilityRead.descriptor.inputSchema)({
                bindingRef,
                channel: 'email',
                consumerModuleId: COMMUNICATIONS_MODULE,
                intendedUse: INVITEE_POLICY,
                recipientRef: recipient.source,
                sourcePurposeRef: INVITATION.purpose,
              }),
              principal,
              registration: preVerificationEligibilityRead,
              transport: transport(PRIVACY_MODULE),
            });
          }).pipe(
            Effect.provide(w.privacy),
            Effect.provideService(ConfigProvider.ConfigProvider, w.privacyConfiguration),
          );

        // intake: the company travels with the assertion of the admitted submit
        const intakeAssessment = yield* observed(w.intakeAsk('invitationAssessment', submitContext.token));
        const intakeAssessor = yield* w.received(CUSTOMER_CONTEXT_APP, intakeAssessment.token);
        expect(companyOf(intakeAssessor)).toBe(company);
        const assessed = yield* assess(intakeAssessor);
        expect(assessed).toMatchObject({
          claimLinkTemplate: 'CONFIGURED',
          endpointMask: 'i***@example.test',
          invitingCompanyName: { kind: 'APPROVED', name: COMPANY_DISPLAY_NAME },
          kind: 'CURRENT',
        });
        // the disclosure's evidence names the Contact Point, and the workload is admitted all the same (it answered)
        expect(
          yield* Effect.gen(function* targets() {
            const sql = yield* PgClient.PgClient;
            return yield* sql`select distinct target_module_key, target_resource_id from core.data_access_events
              where tenant_id = ${w.tenantId}::uuid and serving_module_key = ${PARTY_MODULE}`;
          }).pipe(Effect.provide(w.admin)),
        ).toEqual([{ target_module_key: PARTY_MODULE, target_resource_id: c.contactPointId }]);
        // the address, and whether the contact still belongs to the Counterparty's company: both of the one invitation system
        expect(partyAsked.map((asked) => [companyOf(asked), asked.principalId])).toEqual([
          [company, w.handoffSystem],
          [company, w.handoffSystem],
        ]);
        const intakeEligibility = yield* w.intakeAsk('eligibility', submitContext.token);
        expect(
          yield* askEligibility(yield* w.received(PRIVACY_APP, intakeEligibility.token), bound.bindingRef, bindPayload),
        ).toMatchObject({ outcome: 'ALLOWED' });

        // Communications accepts the intent under the very run the Shell issued, then its relay queues the handoff.
        // LABELLED: the two invocations and messages are written as Core writes them
        const handoffOf = (acceptedRun: string, namedCompany: string) =>
          Effect.gen(function* handoffDelivery() {
            const intentId = randomUUID();
            const intent = {
              moduleKey: COMMUNICATIONS_MODULE,
              resourceId: intentId,
              resourceType: 'communications.core.message-intent',
            };
            const accepted = yield* w.invocation(w.sourceSystem, SUBMIT_ACTION, {
              authContextRef: acceptedRun,
              company,
            });
            const requestId = randomUUID();
            yield* w.record({
              origin: accepted,
              payload: { intentId, requestId },
              subject: intent,
              topic: INTENT_PREPARED_TOPIC,
            });
            const relay = yield* w.invocation(w.handoffRelay, HANDOFF_RELAY_ACTION);
            const message = yield* w.record({
              origin: relay,
              payload: { intentId, legalEntityId: namedCompany, requestId },
              subject: intent,
              topic: HANDOFF_REQUESTED_TOPIC,
            });
            return {
              intentId,
              prepare: yield* w.deliver(message, COMMUNICATIONS_APP, PREPARE_WORKER),
              reconcile: yield* w.deliver(message, COMMUNICATIONS_APP, RECONCILE_WORKER),
            };
          }).pipe(Effect.provide(w.admin));
        if (submitter.authContextRef === undefined) {
          return yield* Effect.die('The Shell issued no run reference');
        }
        const handoff = yield* handoffOf(submitter.authContextRef, company);
        const inCompany = { legalEntityId: company };

        const handoffAssessment = yield* observed(w.handoffAsk('invitationAssessment', handoff.prepare, inCompany));
        expect(yield* assess(yield* w.received(CUSTOMER_CONTEXT_APP, handoffAssessment.token))).toMatchObject({
          kind: 'CURRENT',
        });
        const releaseContext = yield* observed(w.handoffAsk('invitationRelease', handoff.prepare, inCompany));
        const releaser = yield* w.received(CUSTOMER_CONTEXT_APP, releaseContext.token);
        const released = yield* releaseInvitation(releaser, c.releaseInputFor(handoff.intentId));
        if (released.kind !== 'RELEASED') {
          return yield* Effect.die('The Current proof was not released');
        }
        expect(Redacted.value(released.endpoint)).toBe(INVITEE_ADDRESS);
        expect(Redacted.value(released.claimLink)).toBe(
          `${CLAIM_PAGE}/${c.assessmentInput.invitationId}#reference=${c.assessmentInput.proofReference}&proof=${encodeURIComponent(c.secret)}`,
        );
        expect(released.invitingCompanyName).toBe(COMPANY_DISPLAY_NAME);
        // the release recorded the recipient digest a signed-in customer's acceptance is compared with (8 December 2026)
        const recorded = yield* Effect.gen(function* storedRecipient() {
          const sql = yield* PgClient.PgClient;
          return yield* sql<{ readonly recipient_digest: string | null }>`select recipient_digest
            from commerce_customer_context.counterparty_invitation_claim_proofs
            where invitation_id = ${c.assessmentInput.invitationId}
              and proof_reference = ${c.assessmentInput.proofReference}`;
        }).pipe(Effect.provide(w.admin));
        const invitee = yield* CommerceAuthSha256.pipe(
          Effect.flatMap((digest) =>
            invitationRecipientDigest(digest, Redacted.make(c.secret), Redacted.make(INVITEE_ADDRESS)),
          ),
          Effect.provide(facts),
        );
        expect(recorded.map(({ recipient_digest }) => recipient_digest)).toStrictEqual([invitee]);
        const handoffEligibility = yield* observed(w.handoffAsk('eligibility', handoff.prepare, inCompany));
        const eligible = yield* w.received(PRIVACY_APP, handoffEligibility.token);
        expect(yield* askEligibility(eligible, bound.bindingRef, bindPayload)).toMatchObject({ outcome: 'ALLOWED' });

        // #2380: a second Current invitation of the same company, to another person
        const second = yield* c.invite(OTHER_INVITEE_ADDRESS);
        const secondSubmit = yield* w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, {
          ...w.workerSubject(second.source, SUBMIT_DECLARATION, INVITATION_SOURCE_REQUIREMENT.key),
          legalEntityId: company,
        });
        const secondRun = (yield* w.received(COMMUNICATIONS_APP, secondSubmit.token)).authContextRef;
        if (secondRun === undefined) {
          return yield* Effect.die('The Shell issued no run reference');
        }
        const secondHandoff = yield* handoffOf(secondRun, company);
        const releaseUnder = Effect.fn('L2.releaseUnder')(function* releaseIn(
          asking: typeof handoff,
          input: typeof CounterpartyInvitationReleaseRequestSchema.Type,
          shell?: typeof w.unsignedConfiguration,
        ) {
          const signed = yield* observed(w.handoffAsk('invitationRelease', asking.prepare, inCompany, shell));
          const principal = yield* w.received(CUSTOMER_CONTEXT_APP, signed.token);
          return { answer: yield* releaseInvitation(principal, input), handoff: handoffOfWorkload(principal) };
        });
        const recipientDigestOf = (proofReference: string) =>
          Effect.gen(function* storedDigest() {
            const sql = yield* PgClient.PgClient;
            return yield* sql<{ readonly recipient_digest: string | null }>`select recipient_digest
              from commerce_customer_context.counterparty_invitation_claim_proofs
              where proof_reference = ${proofReference}`;
          }).pipe(
            Effect.provide(w.admin),
            Effect.map((rows) => rows.map(({ recipient_digest }) => recipient_digest)),
          );
        const mismatch = { kind: 'REFUSED', reason: 'BINDING_MISMATCH' };
        const own = c.releaseInputFor(handoff.intentId);
        const others = second.releaseInputFor(handoff.intentId);
        // the Shell signs what Core recorded of the handoff; what the caller asks for changes nothing of it
        expect(handoffOfWorkload(releaser)).toEqual({
          intentId: handoff.intentId,
          issueActionInvocationId: c.assessmentInput.issueActionInvocationId,
          proofReference: c.assessmentInput.proofReference,
        });
        for (const [why, asking, input] of [
          ['the complete other invitation', handoff, others],
          [
            'the first invitation from the handoff of the second',
            secondHandoff,
            c.releaseInputFor(secondHandoff.intentId),
          ],
          [
            'the other proof',
            handoff,
            { ...own, contactProofReference: others.proofReference, proofReference: others.proofReference },
          ],
          ['the other issuing operation', handoff, { ...own, issueActionInvocationId: others.issueActionInvocationId }],
          ['the intent of the other handoff', handoff, c.releaseInputFor(secondHandoff.intentId)],
        ] as const) {
          expect([why, (yield* releaseUnder(asking, input)).answer]).toEqual([why, mismatch]);
        }
        // nothing was opened for the second invitation: no recipient is recorded until its own handoff releases it
        expect(yield* recipientDigestOf(second.assessmentInput.proofReference)).toEqual([null]);
        const secondRelease = yield* releaseUnder(secondHandoff, second.releaseInputFor(secondHandoff.intentId));
        if (secondRelease.answer.kind !== 'RELEASED') {
          return yield* Effect.die('The second Current proof was not released');
        }
        expect(Redacted.value(secondRelease.answer.endpoint)).toBe(OTHER_INVITEE_ADDRESS);
        expect(Redacted.value(secondRelease.answer.claimLink)).toContain(encodeURIComponent(second.secret));
        expect((yield* releaseUnder(handoff, own)).answer.kind).toBe('RELEASED');
        // only the release carries the trace: not the other handoff asks, and not the owner's follow-up to Party Registry
        for (const [name, audience] of [
          ['invitationAssessment', CUSTOMER_CONTEXT_APP],
          ['eligibility', PRIVACY_APP],
        ] as const) {
          const asked = yield* w.handoffAsk(name, handoff.prepare, inCompany);
          expect([name, handoffOfWorkload(yield* w.received(audience, asked.token))]).toEqual([name, undefined]);
        }
        expect(partyAsked.filter((asked) => handoffOfWorkload(asked) !== undefined)).toEqual([]);
        // rollout: a Shell that does not sign yet states nothing and breaks no release, but closes no swap either
        const unsigned = yield* releaseUnder(handoff, own, w.unsignedConfiguration);
        expect([unsigned.answer.kind, unsigned.handoff]).toEqual(['RELEASED', undefined]);
        expect((yield* releaseUnder(handoff, others, w.unsignedConfiguration)).answer.kind).toBe('RELEASED');

        // refusals of the handoff hop: another company, Tenant, worker, caller, route, and an intent of another source
        const names = ['invitationAssessment', 'invitationRelease', 'eligibility'] as const;
        const unrelatedSource = yield* handoffOf(
          `job:${PORTAL_AUTH_SOURCE_WORKER_KEY}:run:${w.claimed.source.deliveryId}`,
          company,
        );
        const unprovenRun = yield* handoffOf(`job:${PORTAL_AUTH_SOURCE_WORKER_KEY}:run:${randomUUID()}`, company);
        const otherNamed = yield* handoffOf(submitter.authContextRef, c.otherCompany);
        for (const name of names) {
          yield* refusedByShell(
            `${name}: another company`,
            w.handoffAsk(name, handoff.prepare, { legalEntityId: c.otherCompany }),
          );
          yield* refusedByShell(
            `${name}: a relayed message claiming another company`,
            w.handoffAsk(name, otherNamed.prepare, { legalEntityId: c.otherCompany }),
          );
          yield* refusedByShell(
            `${name}: another Tenant`,
            w.handoffAsk(name, handoff.prepare, { ...inCompany, tenantId: randomUUID() }),
          );
          yield* refusedByShell(`${name}: the reconcile worker`, w.handoffAsk(name, handoff.reconcile, inCompany));
          yield* refusedByShell(
            `${name}: an intent another source submitted`,
            w.handoffAsk(name, unrelatedSource.prepare, inCompany),
          );
          yield* refusedByShell(
            `${name}: an intent no source delivery submitted`,
            w.handoffAsk(name, unprovenRun.prepare, inCompany),
          );
        }
        yield* refusedByShell(
          'another calling module',
          w.issue(CUSTOMER_CONTEXT_APP, CUSTOMER_CONTEXT_APP, {
            ...w.workerSubject(handoff.prepare, OWNER_CALLS.invitationRelease.declarationKey),
            legalEntityId: company,
          }),
        );
        yield* refusedByShell(
          'a Portal Auth release in a company',
          w.handoffAsk('release', handoff.prepare, inCompany),
        );
        yield* refusedByShell(
          'a Portal Auth assessment in a company',
          w.handoffAsk('assessment', handoff.prepare, inCompany),
        );

        // Party Registry answers only the invitation owner's registered call
        const partyInput = Schema.decodeUnknownSync(ContactPointOriginalEmailRequestSchema)({
          contactPointRef: {
            moduleId: PARTY_MODULE,
            resourceId: c.contactPointId,
            resourceType: 'party.registry.party-contact-point',
            tenantId: w.tenantId,
          },
          revision: 1,
        });
        const relayItself = trustVerifiedGatewayPrincipalContext(
          Schema.decodeSync(TrustedPrincipalContextSchema)({
            authBindingId: w.handoffRelayKey,
            authContextRef: 'better-auth-api-key:l2-handoff-relay-key',
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'api_key',
            principalId: w.handoffRelay,
            tenantId: w.tenantId,
          }),
          w.snapshotRevision,
        );
        expect(yield* refusalTagOf(readParty(relayItself, partyInput))).toMatch(OWNER_REFUSAL);
        // another Customer Context Read's assertion, asked for a Portal Auth message, carries no original-address call
        const otherIncoming = yield* w.handoffAsk('assessment', w.claimed.prepare);
        yield* refusedByShell(
          'a follow-up Customer Context does not declare for its incoming call',
          w.issue(CUSTOMER_CONTEXT_APP, PARTY_APP, {
            _tag: 'RegisteredAssertion',
            declarationKey: PARTY_DECLARATION,
            operationRequirementKey: INVITATION_ORIGINAL_ADDRESS_REQUIREMENTS[ASSESSMENT_READ_KEY].key,
            sourceAssertion: otherIncoming.token,
          }),
        );

        // N4: the link Read is Customer Context's alone, whatever a principal holds
        const linkInput = Schema.decodeUnknownSync(ContactPointCounterpartyLinkRequestSchema)({
          contactPointRef: partyInput.contactPointRef,
          counterpartyRef: {
            moduleId: PARTY_MODULE,
            resourceId: c.assessmentInput.counterpartyId,
            resourceType: 'party.registry.counterparty',
            tenantId: w.tenantId,
          },
        });
        expect(yield* refusalTagOf(readLink(relayItself, linkInput))).toMatch(OWNER_REFUSAL);

        // N1: the person leaves the company after the invitation was created, and nothing is released
        const leave = (leaves: boolean) =>
          Effect.gen(function* contactPersonOf() {
            const sql = yield* PgClient.PgClient;
            yield* sql`update party.party_relationships
              set valid_to = ${leaves ? sql`now() - interval '1 hour'` : null}
              where tenant_id = ${w.tenantId}::uuid and from_party_id = ${c.personId}::uuid`;
          }).pipe(Effect.provide(w.admin));
        yield* leave(true);
        const untied = { kind: 'REFUSED', reason: 'CONTACT_NOT_TIED' };
        const untiedRelease = yield* observed(w.handoffAsk('invitationRelease', handoff.prepare, inCompany));
        expect(
          yield* releaseInvitation(
            yield* w.received(CUSTOMER_CONTEXT_APP, untiedRelease.token),
            c.releaseInputFor(handoff.intentId),
          ),
        ).toEqual(untied);
        const untiedAssessment = yield* observed(w.handoffAsk('invitationAssessment', handoff.prepare, inCompany));
        expect(yield* assess(yield* w.received(CUSTOMER_CONTEXT_APP, untiedAssessment.token))).toEqual(untied);
        // and still tied, it sends: the relationship back, the same invitation is released again
        yield* leave(false);
        const tiedAgain = yield* observed(w.handoffAsk('invitationRelease', handoff.prepare, inCompany));
        expect(
          yield* releaseInvitation(
            yield* w.received(CUSTOMER_CONTEXT_APP, tiedAgain.token),
            c.releaseInputFor(handoff.intentId),
          ),
        ).toMatchObject({
          kind: 'RELEASED',
        });

        // a replaced revision is no longer the original address: refused for good, and no other address stands in
        yield* Effect.gen(function* replaced() {
          const sql = yield* PgClient.PgClient;
          yield* sql`update party.party_contact_points set revision = 2 where contact_point_id = ${c.contactPointId}::uuid`;
        }).pipe(Effect.provide(w.admin));
        const again = yield* observed(w.handoffAsk('invitationRelease', handoff.prepare, inCompany));
        const gone = { kind: 'REFUSED', reason: 'CONTACT_NOT_CURRENT' };
        expect(
          yield* releaseInvitation(
            yield* w.received(CUSTOMER_CONTEXT_APP, again.token),
            c.releaseInputFor(handoff.intentId),
          ),
        ).toEqual(gone);
        const judged = yield* observed(w.handoffAsk('invitationAssessment', handoff.prepare, inCompany));
        expect(yield* assess(yield* w.received(CUSTOMER_CONTEXT_APP, judged.token))).toEqual(gone);

        // Privacy's withdrawal is per invitation: the withdrawn one stays refused, a new invitation starts without it
        // (LABELLED: the withdrawal is written as Privacy's withdraw Action records it)
        yield* Effect.gen(function* withdrawn() {
          const sql = yield* PgClient.PgClient;
          yield* sql`update privacy.pre_verification_bindings set status = 'WITHDRAWN', revision = revision + 1,
            binding_record = binding_record || jsonb_build_object('status', 'WITHDRAWN', 'revision', (binding_record->>'revision')::int + 1,
              'withdrawal', jsonb_build_object('evidenceRef', 'fictional-objection', 'withdrawnAt', binding_record->>'updatedAt', 'withdrawnBy', ${w.adminPrincipal}::text))
            where binding_id = ${bound.bindingRef}::uuid`;
        }).pipe(Effect.provide(w.admin));
        const after = yield* w.handoffAsk('eligibility', handoff.prepare, inCompany);
        expect(
          yield* askEligibility(yield* w.received(PRIVACY_APP, after.token), bound.bindingRef, bindPayload),
        ).toMatchObject({ eligibility: { outcome: 'NOT_ALLOWED' } });
        const newInvitation = {
          ...bindPayload,
          source: { ...bindPayload.source, resourceId: randomUUID() },
        };
        const rebound = yield* bind(newInvitation);
        expect([rebound.status, rebound.bindingRef === bound.bindingRef]).toEqual(['ACTIVE', false]);

        // the claim secret, the link and the address: in no row of Core, the invitation owner or Privacy, in no log or span
        const stored = yield* Effect.gen(function* rows() {
          const sql = yield* PgClient.PgClient;
          const tables = yield* sql<{ readonly name: string; readonly schema: string }>`
            select table_schema as schema, table_name as name from information_schema.columns
            where table_schema in ('core', 'commerce_customer_context', 'privacy') and column_name = 'tenant_id'
            order by 1, 2`;
          const found = yield* Effect.forEach(
            tables,
            ({ name, schema }) =>
              sql.unsafe<{ readonly stored: string }>(
                `select coalesce(json_agg(row_to_json(t))::text, '') as stored from "${schema}"."${name}" t where t.tenant_id = '${w.tenantId}'`,
              ),
            { concurrency: 1 },
          );
          return found
            .flat()
            .map((row) => row.stored)
            .join('\n');
        }).pipe(Effect.provide(w.admin));
        const traced = spans.map((span) => `${exportedOf(span)}${endOf(span)}`).join('\n');
        const ownerTraced = ownerSpans.map((span) => exportedOf(span)).join('\n');
        // the scan reads what the chain really wrote, logged and traced
        expect(stored).toContain(c.subject.resourceId);
        expect(stored).toContain('counterparty-invitation-release');
        expect(stored).toContain('contact-point-original-email');
        expect(stored).toContain(c.contactPointId);
        expect(traced).toContain('CounterpartyInvitationOwnerAnswers.release');
        expect(traced).toContain('CounterpartyInvitationMessageFacts');
        expect(logged.join('\n')).toContain(CAPTURE_MARKER);
        expect(ownerTraced).toContain('PartyContactPointPersistenceService.findPartyContactPointRecord');
        for (const secret of [
          c.secret,
          encodeURIComponent(c.secret),
          second.secret,
          encodeURIComponent(second.secret),
          CLAIM_PAGE,
          INVITEE_ADDRESS,
          OTHER_INVITEE_ADDRESS,
        ]) {
          expect(stored).not.toContain(secret);
          expect(traced).not.toContain(secret);
          expect(ownerTraced).not.toContain(secret);
          expect(logged.join('\n')).not.toContain(secret);
        }
        return yield* Effect.void;
      }).pipe(Effect.scoped, Effect.provide(platform)),
    600_000,
  );

  it.live(
    '#1405 INV-COM-12: the outcome observer reads the outcome feed for the invitation company only, in its own observation delivery',
    () =>
      Effect.gen(function* outcomeObserver() {
        const c = yield* invitationChain;
        const { w } = c;
        const company = w.legalEntityId;
        /** The relay Action's debt-free observation message of one reference, claimed by the outcome observer. */
        const observationOf = (relayed: Schema.Json, topic: string = OBSERVATION_REQUESTED_TOPIC) =>
          Effect.gen(function* observationDelivery() {
            const relay = yield* w.invocation(w.invitationRelay, INVITATION_RELAY_ACTION);
            const message = yield* w.record({
              origin: relay,
              payload: { delivery: relayed },
              subject: c.subject,
              topic,
            });
            return yield* w.deliver(message, CUSTOMER_CONTEXT_APP, INVITATION_OUTCOME_WORKER_KEY);
          }).pipe(Effect.provide(w.admin));
        const outcomeAsk = (
          delivery: Effect.Success<ReturnType<typeof observationOf>>,
          extra: Record<string, string> = {},
        ) => ({
          ...w.workerSubject(delivery, OUTCOME_FEED_DECLARATION, INVITATION_OUTCOME_REQUIREMENT.key),
          legalEntityId: company,
          ...extra,
        });

        const observed = yield* observationOf(c.delivery);
        const asked = yield* w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, outcomeAsk(observed));
        const asker = yield* w.received(COMMUNICATIONS_APP, asked.token);
        expect([companyOf(asker), asker.principalId]).toEqual([company, w.sourceSystem]);

        yield* refusedByShell(
          'another company',
          w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, outcomeAsk(observed, { legalEntityId: c.otherCompany })),
        );
        yield* refusedByShell(
          'the outcome observer submitting a request',
          w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, {
            ...w.workerSubject(observed, SUBMIT_DECLARATION, INVITATION_OUTCOME_REQUIREMENT.key),
            legalEntityId: company,
          }),
        );
        // the request message holds completion debt and belongs to the source worker: a delivery of it to the observer
        // proves nothing, and neither does the source worker's own delivery
        yield* refusedByShell(
          'the request message delivered to the observer',
          w.issue(
            CUSTOMER_CONTEXT_APP,
            COMMUNICATIONS_APP,
            outcomeAsk(yield* observationOf(c.delivery, COMMUNICATION_REQUESTED_TOPIC)),
          ),
        );
        yield* refusedByShell(
          'the source worker reading the outcome feed',
          w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, outcomeAsk(c.source)),
        );
        // a relayed reference is only a claim: the company Core recorded on the issuing Action decides
        const forged = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(c.delivery);
        for (const [why, relayed, named] of [
          ['an observation claiming another company', { ...forged, legalEntityId: c.otherCompany }, c.otherCompany],
          ['an observation naming another proof', { ...forged, proofReference: randomUUID() }, company],
          ['an observation naming an unknown issue', { ...forged, issueActionInvocationId: randomUUID() }, company],
        ] as const) {
          const claimed = yield* observationOf(relayed);
          yield* refusedByShell(
            why,
            w.issue(CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, outcomeAsk(claimed, { legalEntityId: named })),
          );
        }
        return yield* Effect.void;
      }).pipe(Effect.scoped, Effect.provide(platform)),
    600_000,
  );
});

describe('Catalog receives the document disclosure ask of the Communications handoff (#1791)', () => {
  it.live(
    'the Shell issues the ask to Catalog, Catalog verifies it, Core admits the workload and Catalog approves its own document',
    () =>
      Effect.gen(function* documentOwnerAsk() {
        const w = yield* world;
        const document = { assetId: randomUUID(), documentId: randomUUID() };

        const asked = yield* w.handoffAsk('documentDisclosure', w.claimed.prepare);
        const principal = yield* w.received(CATALOG_APP, asked.token);
        // the workload the Read's barrier reads is the one the Shell signed for this exact delivery
        expect(readVerifiedGatewayWorkload(principal)).toMatchObject({
          sourceAppId: COMMUNICATIONS_APP,
          sourceMode: 'worker',
          workerKey: PREPARE_WORKER,
          workloadKey: DOCUMENT_DISCLOSURE_KEY,
        });
        expect(principal.principalId).toBe(w.handoffSystem);
        expect(yield* w.disclosureGate(principal)).toEqual(ALLOWED_BY_WORKLOAD);

        expect(yield* w.discloseDocument(principal, { ...document, readable: true })).toMatchObject({
          result: {
            assetRef: { resourceId: document.assetId, tenantId: w.tenantId },
            link: `https://shell.example.test/shell-super-app-api/core/media/assets/${document.assetId}/content`,
            status: 'APPROVED',
          },
        });
        // Core Media says it cannot read the asset now: nothing is approved
        expect((yield* w.discloseDocument(principal, { ...document, readable: false })).result).toEqual({
          status: 'MEDIA_UNAVAILABLE',
        });
        // a document Catalog does not hold is the refusal an ended one gets
        expect(
          (yield* w.discloseDocument(principal, { ...document, askedDocumentId: randomUUID(), readable: true })).result,
        ).toEqual({ status: 'FORBIDDEN' });

        // no other asker: another delivery of the Communications reconcile worker, and another module's credential
        expect(yield* issuanceOf(w.handoffAsk('documentDisclosure', w.claimed.reconcile))).not.toBe('issued');
        expect(
          yield* issuanceOf(
            w.issue(
              PRIVACY_APP,
              CATALOG_APP,
              w.workerSubject(w.claimed.prepare, 'commerce.catalog.catalog-document-disclosure.read'),
            ),
          ),
        ).not.toBe('issued');
        // the relay principal, acting for itself, holds no such workload
        const acting = yield* w.actingForRelay(CATALOG_APP);
        expect(yield* w.disclosureGate(yield* w.received(CATALOG_APP, acting.token))).not.toEqual(ALLOWED_BY_WORKLOAD);
      }).pipe(Effect.scoped, Effect.provide(platform)),
    300_000,
  );
});
