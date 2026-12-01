import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  ActionAuthorizationPreflightDatabaseLive,
  ActionRuntime,
  ContextAccessLive,
  GatewayScopeGrantRegistrar,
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
import type { GatewayAssertionRedemptionInput, TrustedPrincipalContext } from '@app/core-runtime';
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
import { AccessScopeIdSchema, PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { preserveSystemPrincipalContextTrust } from '@app/core-runtime/auth/system-principal-context-provenance';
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
import { GatewayDelegatedContextRequestSchema } from '@app/shared-contracts';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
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
  Option,
  Predicate,
  Redacted,
  Schema,
} from 'effect';
import { FetchHttpClient } from 'effect/http';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair } from 'jose';

import { makeAuthDatabase, AuthDatabase } from '../../apps/shell-super-app/api/auth/db/client.ts';
import {
  GatewayDelegationExchangeLedger,
  makeGatewayDelegationExchangeLedger,
} from '../../apps/shell-super-app/api/auth/gateway-delegation-exchanges.service.ts';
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
  PORTAL_AUTH_SOURCE_REQUIREMENTS,
  PORTAL_AUTH_SOURCE_WORKER_KEY,
} from '../../verticals/commerce-customer-context/src/portal-auth/communications/requirement-keys.ts';
import { portalAuthCommunicationRequest } from '../../verticals/commerce-customer-context/src/portal-auth/communications/request.ts';
import { CommercePortalAuthTrustedScope } from '../../verticals/commerce-customer-context/src/portal-auth/communications/trusted-scope.ts';
import {
  communicationStoreLayers,
  makeCommunicationStoreDouble,
} from '../../verticals/commerce-customer-context/tests/support/portal-auth-communication-store.double.ts';
import { commerceCustomerContextRegistration } from '../../verticals/commerce-customer-context/vertical.registration.ts';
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
 * deliveries, Auth's issuance store double, and every Privacy value (FICTIONAL). NOT RUN: HTTP between the processes.
 */

const ASSESS_KEY = 'commerce.customer-context.communications-source-assessment';
const RELEASE_KEY = 'commerce.customer-context.communications-protected-release';
const PRIVACY_ASK_KEY = 'privacy.core.communications-pre-verification-check';
// the invitation owner's two Reads (#1405): company-scoped, so their admission is proven at the receiver's own gate (L1)
const INVITATION_ASSESS_KEY = 'commerce.customer-context.communications-invitation-assessment';
const INVITATION_RELEASE_KEY = 'commerce.customer-context.communications-invitation-release';
const HANDOFF_RELAY_KEY = 'communications.core.handoff-relay';
const REQUEST_SOURCE = 'communications.core.request-source';
const BIND_SOURCE = 'privacy.core.pre-verification-subject-source';
const PORTAL_RELAY_KEY = 'commerce.customer-context.portal-auth-communication-relay';
const INVITATION_RELAY_KEY = 'commerce.customer-context.counterparty-invitation-communication-relay';
const HANDOFF_JOB = 'communications.core.message-handoff';
const PREPARE_WORKER = OWNER_ASK_CONSUMERS.PREPARE_HANDOFF;
const RECONCILE_WORKER = OWNER_ASK_CONSUMERS.RECONCILE_EVIDENCE;
const HANDOFF_RELAY_ACTION = 'communications.core.relay-message-handoff';
const PORTAL_RELAY_ACTION = 'commerce.customer-context.relay-portal-auth-communication-request';
const INVITATION_RELAY_ACTION = 'commerce.customer-context.relay-counterparty-invitation-communication';
const SUBMIT_ACTION = 'communications.core.submit-communication-request';
const ISSUANCE = Schema.decodeSync(PortalAuthIssuanceRefSchema)('pa-l2-1');
const SUBJECT = 'fictional-provider-subject-l2';
const PURPOSE = 'fictional.source.verify';
const ACCOUNT_TYPE = 'fictional.portal-account';

const CUSTOMER_CONTEXT_MODULE = 'commerce.customer-context';
const COMMUNICATIONS_MODULE = 'communications.core';
const PRIVACY_MODULE = 'privacy.core';
const CUSTOMER_CONTEXT_APP = 'commerce-customer-context';
const COMMUNICATIONS_APP = 'communications';
const PRIVACY_APP = 'privacy';
const APP_IDS = [CUSTOMER_CONTEXT_APP, COMMUNICATIONS_APP, PRIVACY_APP] as const;
type AppId = (typeof APP_IDS)[number];
const APPS = {
  [COMMUNICATIONS_APP]: { moduleId: COMMUNICATIONS_MODULE, providerKey: 'l2-communications-module-credential' },
  [CUSTOMER_CONTEXT_APP]: {
    moduleId: CUSTOMER_CONTEXT_MODULE,
    providerKey: 'l2-customer-context-module-credential',
  },
  [PRIVACY_APP]: { moduleId: PRIVACY_MODULE, providerKey: 'l2-privacy-module-credential' },
} as const;

/** The owner calls Communications makes: the declaration its adapter names and the receiving deployment. */
const OWNER_CALLS = {
  assessment: {
    ask: 'AUTH_ISSUANCE_SOURCE',
    audience: CUSTOMER_CONTEXT_APP,
    declarationKey: 'commerce.customer-context.portal-auth-issuance-source.read',
  },
  eligibility: {
    ask: 'PRIVACY_PRE_VERIFICATION',
    audience: PRIVACY_APP,
    declarationKey: 'privacy.core.pre-verification-eligibility.read',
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
const roleUrl = (connectionString: string, role: string) => {
  const url = new URL(connectionString);
  url.username = role;
  url.password = role;
  return url.href;
};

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

/** Core's real access decision over the PostgreSQL principal kinds and workload bindings; the grant engine says "has". */
const accessPorts = Layer.mergeAll(
  scopeOnlyIntent,
  Layer.succeed(AccessDecisionLog, { record: () => Effect.void }),
  Layer.succeed(LegalEntityCandidates, { listCandidateIds: () => Effect.succeed([]) }),
  Layer.succeed(DecisionCheck, {
    checkBulk: (items) => Effect.succeed(items.map(() => ({ permissionship: 'has' as const }))),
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
  const shellDocument = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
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
  const executor = yield* testCoreDatabase.pipe(
    Effect.provide(yield* connect(isolated.connections.runtime.connectionString)),
  );
  const issuerClient = yield* connect(roleUrl(isolated.connections.runtime.connectionString, 'shell_gateway_issuer'));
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
      [adminPrincipal, 'human'],
      [handoffSystem, 'system'],
      [sourceSystem, 'system'],
      [handoffRelay, 'integration'],
      [sourceRelay, 'integration'],
      [invitationRelay, 'integration'],
    ] as const;
    for (const [principalId, kind] of principals) {
      yield* sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
        values (${principalId}::uuid, ${tenantId}::uuid, ${kind}, 'FICTIONAL', 'active')`;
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
    [handoffRelay, [HANDOFF_RELAY_KEY, ASSESS_KEY, RELEASE_KEY, PRIVACY_ASK_KEY]],
    [sourceRelay, [PORTAL_RELAY_KEY, REQUEST_SOURCE, BIND_SOURCE, ASSESS_KEY, PRIVACY_ASK_KEY]],
    [invitationRelay, [INVITATION_RELAY_KEY, REQUEST_SOURCE]],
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
  const invocation = Effect.fn('L2.invocation')(function* invoked(principalId: string, actionKey: string) {
    const sql = yield* PgClient.PgClient;
    const actionInvocationId = randomUUID();
    const system = principalId === sourceSystem || principalId === handoffSystem;
    const apiKey = [
      [handoffRelay, handoffRelayKey, 'l2-handoff-relay-key'],
      [sourceRelay, sourceRelayKey, 'l2-portal-relay-key'],
      [invitationRelay, invitationRelayKey, 'l2-invitation-relay-key'],
    ].find(([owner]) => owner === principalId);
    const authBindingId = apiKey?.[1] ?? null;
    const authContextRef = apiKey === undefined ? `fixture:${actionInvocationId}` : `better-auth-api-key:${apiKey[2]}`;
    yield* sql`insert into core.action_invocations (action_invocation_id, tenant_id, principal_id, auth_method, auth_binding_id, auth_context_ref, action_key, status, request_hash, started_at, completed_at)
      values (${actionInvocationId}::uuid, ${tenantId}::uuid, ${principalId}::uuid, ${system ? 'system' : 'api_key'}, ${authBindingId}::uuid, ${authContextRef}, ${actionKey}, 'succeeded', ${'a'.repeat(64)}, now(), now())`;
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
  const configuration = ConfigProvider.fromUnknown({
    ...keyEnvironment,
    ONTOS_GATEWAY_MODULE_BINDINGS: json(
      APP_IDS.map((sourceAppId) => ({
        compositionRevision: snapshot.composition.revision,
        providerKeyId: APPS[sourceAppId].providerKey,
        sourceAppId,
        sourceBuildMarker: markerOf(sourceAppId),
      })),
    ),
  });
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
  const issue = (caller: AppId, audience: AppId, subject: Subject) =>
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
      Effect.provideService(ConfigProvider.ConfigProvider, configuration),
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
  const handoffAsk = (name: OwnerCallName, delivery: Delivery, extra: Record<string, string> = {}) => {
    const call = OWNER_CALLS[name];
    const consumer = delivery.workerKey === PREPARE_WORKER ? PREPARE_WORKER : RECONCILE_WORKER;
    return issue(COMMUNICATIONS_APP, call.audience, {
      ...workerSubject(delivery, call.declarationKey, ownerAskRequirementKey(consumer, call.ask)),
      ...extra,
    });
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
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        legalBasisRef: 'fictional-legal-basis:contract',
        policyRef: 'fictional-policy:l2',
        revision: 'fictional-r1',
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
        validUntil: '2099-01-01T00:00:00.000Z',
      },
    ]),
  );
  const privacyConfiguration = ConfigProvider.fromUnknown({
    ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES: policies,
  });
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
          occurrence: { occurrenceId: ISSUANCE, validUntil: '2099-01-01T00:00:00.000Z' },
          source: account,
          sourcePurposeRef: PURPOSE,
        },
        principal,
        registration: bindPreVerificationSubjectAction,
        transport: { ...transport(PRIVACY_MODULE), idempotencyKey: randomUUID() },
      });
    }).pipe(Effect.provide(privacy), Effect.provideService(ConfigProvider.ConfigProvider, privacyConfiguration));
  const eligibility = (principal: TrustedPrincipalContext, bindingRef: string) =>
    Effect.gen(function* run() {
      const reads = yield* ReadRuntime;
      return yield* reads.runRead({
        input: {
          bindingRef,
          channel: 'email',
          consumerModuleId: COMMUNICATIONS_MODULE,
          intendedUse: { ref: 'fictional-policy:l2', version: 'fictional-r1' },
          recipientRef: account,
          sourcePurposeRef: PURPOSE,
        },
        principal,
        registration: preVerificationEligibilityRead,
        transport: transport(PRIVACY_MODULE),
      });
    }).pipe(Effect.provide(privacy), Effect.provideService(ConfigProvider.ConfigProvider, privacyConfiguration));

  /** Core's gate of the Communications submit Action over the received principal. */
  const submitGate = (principal: TrustedPrincipalContext) =>
    Effect.gen(function* decide() {
      const decisions = yield* AccessDecisionGate;
      const decision = yield* decisions.decide({
        carrier: submitCommunicationRequestAction.descriptor,
        legalEntityScope: submitCommunicationRequestAction.descriptor.legalEntityScope,
        now: DateTime.toDateUtc(yield* DateTime.now),
        // the seal Core's verifier put on the principal (workload, actor) must survive, or the gate judges a bare one
        scope: preserveSystemPrincipalContextTrust(principal, { ...principal, correlationId: 'l2-submit' }),
      });
      return [decision.outcome, ...decision.reasons.map(({ code }) => code)];
    }).pipe(Effect.provide(gate));

  return {
    actingForInvitationRelay,
    actingForPortalRelay,
    actingForRelay,
    assess,
    bind,
    claimed: relayed,
    eligibility,
    handoffAsk,
    handoffIdentity,
    handoffSystem,
    intakeAsk,
    issue,
    legalEntityId,
    received,
    release,
    sourceIdentity,
    sourceSystem,
    submitGate,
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
            PRIVACY_ASK_KEY,
          ].toSorted(),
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
        expect(yield* w.submitGate(submitter)).toEqual(['ALLOWED', 'allow.workload']);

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
