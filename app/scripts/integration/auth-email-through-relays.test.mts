import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  DATABASE_POOLS,
  GatewayScopeGrantRegistrar,
  loadDatabaseConfig,
  makePrincipalResolver,
  makeTenantModuleStateService,
  makeOperationalScopeRepository,
  makeOperationalScopeResolver,
  ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY,
  LegalEntityContext,
  makeLegalEntityContext,
  makeDatabaseIdentityEnrollmentLive,
  OperationalScopeResolver,
  PrincipalResolver,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  TenantModuleStateService,
  TrustedPrincipalContextSchema,
  withTrustedClock,
} from '@app/core-runtime';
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
import { AccessScopeIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import {
  STAFF_AUTHENTICATION_NAMESPACE_ID,
  staffAuthenticationNamespaceRegistryLayer,
} from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import {
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionSnapshotSchema,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { inertAccessEnforcementPorts, makeTestOperationalScopeAccess } from '@app/core-runtime/testing/access-gate';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { makeGatewayScopeGrantRegistrar } from '@app/core-runtime/testing/gateway-scope-grant';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { CoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { GatewayContextRequestSchema, GatewayDelegatedContextRequestSchema } from '@app/shared-contracts';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import {
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  Exit,
  Layer,
  Option,
  Redacted,
  Ref,
  Schedule,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { Reactivity } from 'effect/reactivity';
import { exportJWK, generateKeyPair } from 'jose';

import { AuthDatabase, makeAuthDatabase } from '../../apps/shell-super-app/api/auth/db/client.ts';
import {
  GatewayDelegationExchangeLedger,
  makeGatewayDelegationExchangeLedger,
} from '../../apps/shell-super-app/api/auth/gateway-delegation-exchanges.service.ts';
import { issueDelegatedGatewayContextAssertion } from '../../apps/shell-super-app/api/auth/gateway-delegation-issuer.ts';
import { GatewayDelegationVerificationLive } from '../../apps/shell-super-app/api/auth/gateway-delegation-verification.ts';
import { parseGatewayIssuerConfig } from '../../apps/shell-super-app/api/auth/gateway-issuer-config.ts';
import {
  issueGatewayContextAssertion,
  makeGatewayIssuerLayer,
} from '../../apps/shell-super-app/api/auth/gateway-issuer.ts';
import { GatewayOriginatorEvidenceLive } from '../../apps/shell-super-app/api/auth/gateway-originator-evidence.service.ts';
import {
  makeInstalledModuleCatalogLoader,
  ShellInstalledModuleCatalog,
} from '../../apps/shell-super-app/api/modules/installed-module-catalog.ts';
import { PORTAL_AUTH_RESOURCE_TYPE } from '../../packages/portal-auth-contracts/src/portal-auth-issuance.ts';
import { ultramodernDeliveryUnit as shellUnit } from '../../apps/shell-super-app/shared/ultramodern-build.ts';
import { accessCatalogOwnerPin } from '../../packages/core-runtime/src/access/catalog/approval.ts';
import {
  changeCommunicationsHandoffRelayEnrollment,
  changePortalAuthRelayEnrollment,
} from '../../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { relayJobIdentity } from './support/communications-relay-identities.mts';
import { publishedOwnerContracts } from './support/symmy-c14-product-runtime.mts';
import { enrolledModuleCredentials } from '../../apps/shell-super-app/tests/support/module-credential-enrolment.ts';
import { GatewayNativeEvidenceLive } from '../../apps/shell-super-app/api/auth/gateway-native-evidence.service.ts';
import { GatewayNativeRoutePolicy } from '../../apps/shell-super-app/api/auth/gateway-native-route-policy.ts';
import { symmyNativeRoutePolicy } from '../../apps/shell-super-app/api/symmy/native-evidence-policy.ts';
import { makeOutboxRepository } from '../../packages/core-runtime/src/outbox/repository.ts';
import { makeOutboxRuntime } from '../../packages/core-runtime/src/outbox/runtime.ts';
import { loadSpiceDbConfig } from '../../packages/core-runtime/src/permissions/config.ts';
import { ultramodernDeliveryUnit as customerContextUnit } from '../../verticals/commerce-customer-context/shared/ultramodern-build.ts';
import { PORTAL_AUTH_SOURCE_WORKER_KEY } from '../../verticals/commerce-customer-context/src/portal-auth/communications/requirement-keys.ts';
import { ultramodernDeliveryUnit as communicationsUnit } from '../../verticals/communications/shared/ultramodern-build.ts';
import { postgresTemplateRevisionPort } from '../../verticals/communications/src/services/template-revision.service.ts';
import { approvedDraft, domainFor } from '../../verticals/communications/tests/support/template-fixtures.ts';
import { ultramodernDeliveryUnit as privacyUnit } from '../../verticals/privacy/shared/ultramodern-build.ts';
import { ensureApprovedTestCatalog } from './support/approved-test-catalog.mts';
import { tokenFromLink } from './support/auth-communications-checks.spec.mts';
import { makeOwnerBundles, startOwnerProcess } from './support/owner-processes.spec.mts';

/**
 * #2379 exercises public resend, the relay Actions, both outboxes, Shell assertion issuance and delegation,
 * the workload gate and the Resend adapter. The three owner APIs and two worker hosts run in separate
 * processes bundled from source against this test's own PostgreSQL database.
 *
 * The loopback peer substitutes provider HTTP and raw key verification. Shell access scope and decision
 * logging are fixtures. Principals, keys, applicable system bindings, accounts and their enrollment pins
 * are seeded. The relay bindings use the Core writer. Policy, copy and credentials are fictional.
 */

const CUSTOMER_CONTEXT = 'commerce-customer-context';
const COMMUNICATIONS = 'communications';
const PRIVACY = 'privacy';
const CUSTOMER_CONTEXT_MODULE = 'commerce.customer-context';
const APPS = [
  { appId: CUSTOMER_CONTEXT, marker: customerContextUnit.buildMarker, moduleId: CUSTOMER_CONTEXT_MODULE },
  { appId: COMMUNICATIONS, marker: communicationsUnit.buildMarker, moduleId: 'communications.core' },
  { appId: PRIVACY, marker: privacyUnit.buildMarker, moduleId: 'privacy.core' },
] as const;
type AppId = (typeof APPS)[number]['appId'];

const HANDOFF_JOB = 'communications.core.message-handoff';
const PROVIDER_ORIGIN = 'https://api.resend.com';
const PORTAL_ORIGIN = 'https://portal.relay-path.test';
const API_ORIGIN = 'https://owner.relay-path.test';
const ISSUER = 'https://shell.relay-path.test';
const RUN = 'relay-path';
const PORTAL_RELAY_KEY = 'FICTIONAL-PORTAL-RELAY-KEY';
const PORTAL_RELAY_KEY_ID = 'relay-path-portal-relay';
const HANDOFF_RELAY_KEY = 'FICTIONAL-HANDOFF-RELAY-KEY';
const PROVIDER_KEY = 're_fictional_relay_path';
const DIRECT_KEY = 're_fictional_direct_sender';
const DIGEST_KEY = 'FICTIONAL-relay-digest-key-of-at-least-32-bytes';
const PORTAL_SECRET = 'FICTIONAL-portal-secret-'.repeat(3);
const OWNER_CALL = /^\/(?<owner>commerce-customer-context|communications|privacy)-api(?<route>\/.+)$/u;
const SHELL_CALL = /^\/shell-super-app-api\/auth\/(?<kind>api-key|delegated)\/gateway-context$/u;
const RELAY_AUTH_REQUEST = '/actions/relay-portal-auth-communication-request';
const RELAY_HANDOFF = '/actions/relay-message-handoff';
const SUBMIT = '/actions/submit-communication-request';
const RELEASE = '/reads/portal-auth-protected-release';
const FROM = 'no-reply@relay-path.example.test';
const DIRECT = 'DIRECT';
const ROUTE = 'COMMUNICATIONS';
type Route = typeof DIRECT | typeof ROUTE;
const UNSENT = 'A requested Portal Auth verification e-mail was not sent';

const workspaceRoot = path.resolve(import.meta.dirname, '../..');
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const readJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const SentSchema = Schema.Struct({ from: Schema.String, text: Schema.String, to: Schema.Array(Schema.String) });
const decodeSent = Schema.decodeUnknownOption(Schema.fromJsonString(SentSchema));

const connect = (url: string) =>
  Layer.build(PgClient.layer({ url: Redacted.make(url) }).pipe(Layer.provideMerge(Reactivity.layer)));

/** The deployment contracts a release publishes for the three owners, at the build their processes run. */
const publishedContracts = Effect.gen(function* contracts() {
  const derived = yield* publishedOwnerContracts(APPS.map(({ appId }) => appId));
  return derived.map((contract) => {
    const app = APPS.find(({ appId }) => appId === contract.deployment.appId);
    return { ...contract, deployment: { ...contract.deployment, buildMarker: app?.marker ?? '' } };
  });
});

/** Core's real decision over the stored workload bindings; a decision that would need a grant fails the case. */
const accessPorts = Layer.mergeAll(
  Layer.succeed(AccessIntent, {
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
  }),
  Layer.succeed(AccessDecisionLog, { record: () => Effect.void, recordAll: () => Effect.void }),
  Layer.succeed(LegalEntityCandidates, { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) }),
  Layer.succeed(DecisionCheck, { checkBulk: () => Effect.die('No decision of the Shell here asks for a grant') }),
  AccessPrincipalKindSourceLive,
  AccessWorkloadBindingSourceLive,
);

/** The FICTIONAL Privacy policy of the verification e-mail. */
const fictionalPolicy = (tenantId: string) => ({
  channelRefs: ['email'],
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  legalBasisRef: 'fictional-legal-basis:contract',
  policyRef: 'fictional-policy:verify-email',
  revision: 'fictional-r1',
  scope: {
    controllerRef: 'fictional-controller',
    dataCategoryRefs: ['fictional:contact'],
    operation: 'FICTIONAL_SEND_AUTH_MESSAGE',
    processingScopeRef: { scopeId: 'fictional-scope', scopeType: 'privacy.processing-scope' },
    purposeRef: 'fictional-purpose',
    purposeVersionId: 'fictional-purpose-v1',
    recipientRefs: ['fictional.communications'],
  },
  sourceModuleId: CUSTOMER_CONTEXT_MODULE,
  sourcePurposeRef: 'commerce.customer-context.portal-auth.verify-email',
  sourceResourceType: PORTAL_AUTH_RESOURCE_TYPE.account,
  tenantId,
  validUntil: '2099-01-01T00:00:00.000Z',
});

const complete = ({ status }: { readonly status: string }) => status === 'done';

const publicResend = Effect.fn('RelayPath.resend')(function* resend(email: string, origin: string) {
  const response = yield* Effect.promise(
    async () =>
      await fetch(`${origin}/api/portal-auth/send-verification-email`, {
        body: json({ email }),
        headers: { 'content-type': 'application/json', origin: PORTAL_ORIGIN },
        method: 'POST',
        redirect: 'error',
      }),
  );
  const said = yield* Effect.promise(async () => await response.text());
  expect(response.status).toBe(200);
  expect(isDeepStrictEqual(Option.getOrNull(readJson(said)), { outcome: 'EMAIL_VERIFICATION_REQUESTED' })).toBe(true);
});

const moduleKey = (appId: AppId) => `FICTIONAL-MODULE-KEY-${appId}`;

const world = Effect.gen(function* relayPathWorld() {
  const contracts = yield* publishedContracts;
  const shellDeployment = { appId: 'shell-super-app', buildMarker: shellUnit.buildMarker } as const;
  const { accessCatalogSha256 } = yield* accessCatalogOwnerPin(workspaceRoot, shellDeployment.appId);
  const snapshot = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: contracts,
    publishedShellRuntime: {
      document: json({
        accessCatalogSha256,
        contributionAbi: { id: 'ontos.shell-contributions', version: '1' },
        coreCapabilities: [ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY],
        deployment: shellDeployment,
        schemaVersion: '2',
      }),
      receiverDeployment: shellDeployment,
    },
    validityMs: 3_600_000,
  });
  const { revision } = snapshot.composition;
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
    mode: 'schema-only',
    purpose: 'implementation-1618-owner-admission',
  });
  const { admin, runtime } = isolated.connections;
  const adminClient = Context.get(yield* connect(admin.connectionString), PgClient.PgClient);
  yield* ensureApprovedTestCatalog(adminClient, contracts, snapshot);
  const core = yield* makeCoreDatabase(admin, DATABASE_POOLS.operator);
  const { executor } = yield* makeCoreDatabase(runtime, DATABASE_POOLS.ownerRequest);
  const issuerRole = yield* loadDatabaseConfig({ envPath: '/dev/null', identity: SHELL_GATEWAY_ISSUER_IDENTITY });
  const issuerUrl = new URL(runtime.connectionString);
  ({ password: issuerUrl.password, username: issuerUrl.username } = new URL(issuerRole.connectionString));
  const issuerClient = Context.get(yield* connect(issuerUrl.href), PgClient.PgClient);
  const auth = yield* makeAuthDatabase(runtime);

  // SEEDED: the Tenant, its Principals with their API keys, and the two system Principals with Core's derived sets
  const tenantId = randomUUID();
  const operator = randomUUID();
  const relays = { handoff: randomUUID(), portalAuth: randomUUID() };
  const moduleKeys = new Map(APPS.map(({ appId }) => [moduleKey(appId), `relay-path-${appId}`] as const));
  const providerKeys = new Map([
    ...moduleKeys,
    [PORTAL_RELAY_KEY, PORTAL_RELAY_KEY_ID],
    [HANDOFF_RELAY_KEY, 'relay-path-handoff-relay'],
  ]);
  const sql = adminClient;
  const tenantSlug = `relay-path-${tenantId}`;
  yield* sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
    values (${tenantId}::uuid, ${tenantSlug}, 'FICTIONAL relay Tenant', 'active', 'cs')`;
  for (const { moduleId } of APPS) {
    yield* sql`insert into core.tenant_module_states (tenant_id, module_key, state)
      values (${tenantId}::uuid, ${moduleId}, 'active')`;
  }
  const principal = (principalId: string, kind: string, systemWorkloadKey: string | null = null) =>
    sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key)
      values (${principalId}::uuid, ${tenantId}::uuid, ${kind}, 'FICTIONAL', 'active', ${systemWorkloadKey})`;
  const apiKey = (principalId: string, providerKeyId: string) =>
    sql`insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id,
        authentication_namespace_id, provider, subject_type, provider_subject_id, status)
      values (${randomUUID()}::uuid, ${tenantId}::uuid, ${principalId}::uuid, ${STAFF_AUTHENTICATION_NAMESPACE_ID},
        'better_auth', 'api_key', ${providerKeyId}, 'active')`;
  yield* principal(operator, 'human');
  yield* principal(relays.handoff, 'integration');
  yield* apiKey(relays.handoff, 'relay-path-handoff-relay');
  yield* principal(relays.portalAuth, 'integration');
  yield* apiKey(relays.portalAuth, PORTAL_RELAY_KEY_ID);
  for (const providerKeyId of moduleKeys.values()) {
    const modulePrincipal = randomUUID();
    yield* principal(modulePrincipal, 'service');
    yield* apiKey(modulePrincipal, providerKeyId);
  }
  for (const workloadKey of [HANDOFF_JOB, PORTAL_AUTH_SOURCE_WORKER_KEY]) {
    const system = randomUUID();
    yield* principal(system, 'system', workloadKey);
    const { bindable } = relayJobIdentity(contracts, workloadKey);
    for (const key of new Set([workloadKey, ...bindable])) {
      yield* sql`insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
        values (${randomUUID()}::uuid, ${tenantId}::uuid, ${system}::uuid, ${key}, ${randomUUID()}::uuid, 'active')`;
    }
  }
  const scopeId = randomUUID();
  yield* sql`insert into core.access_scopes (scope_id, tenant_id, tenant_context_id)
    values (${scopeId}::uuid, ${tenantId}::uuid, ${tenantId}::uuid)`;
  yield* sql`insert into core.access_scope_fences (tenant_id, scope_id, state, revision)
    values (${tenantId}::uuid, ${scopeId}::uuid, 'Ready', 1)`;

  // the Shell's real issuance, signing with this run's key
  const { privateKey, publicKey } = yield* Effect.promise(
    async () => await generateKeyPair('Ed25519', { extractable: true }),
  );
  const privateJwk = yield* Effect.promise(async () => await exportJWK(privateKey));
  const publicJwk = yield* Effect.promise(async () => await exportJWK(publicKey));
  const keyEnvironment = {
    ONTOS_GATEWAY_ISSUER: ISSUER,
    ONTOS_GATEWAY_PUBLIC_JWKS: json({ keys: [{ ...publicJwk, alg: 'EdDSA', kid: RUN, use: 'sig' }] }),
  };
  const signing = yield* parseGatewayIssuerConfig({
    ONTOS_GATEWAY_ISSUER: ISSUER,
    ONTOS_GATEWAY_PRIVATE_JWK: json({ ...privateJwk, alg: 'EdDSA', kid: RUN, use: 'sig' }),
  });
  const signer = makeGatewayIssuerLayer({
    currentTimeSeconds: DateTime.now.pipe(Effect.map((now) => Math.floor(DateTime.toEpochMillis(now) / 1000))),
    generateJti: Effect.sync(randomUUID),
    loadAdmission: Effect.succeed({
      audiences: new Map(APPS.map(({ appId, marker }) => [appId, marker])),
      revision,
    }),
    loadConfig: Effect.succeed(signing),
  }).pipe(
    Layer.provide(
      Layer.succeed(
        GatewayScopeGrantRegistrar,
        makeGatewayScopeGrantRegistrar(issuerClient, APP_DATABASE_IDENTITY_ENROLLMENT),
      ),
    ),
  );
  const persistence = Layer.succeed(CoreDatabase, { executor });
  const access = yield* Layer.build(
    AccessDecisionLive.pipe(Layer.provideMerge(accessPorts), Layer.provide(persistence)),
  );
  const resolver = makePrincipalResolver(
    { executor },
    { authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID },
  );
  const shell = yield* Layer.build(
    Layer.merge(GatewayDelegationVerificationLive, GatewayOriginatorEvidenceLive).pipe(
      Layer.provideMerge(signer),
      Layer.provideMerge(
        Layer.mergeAll(
          persistence,
          Layer.succeed(GatewayNativeRoutePolicy, symmyNativeRoutePolicy),
          Layer.succeed(LegalEntityContext, makeLegalEntityContext({ executor })),
          GatewayNativeEvidenceLive.pipe(Layer.provide(persistence)),
          enrolledModuleCredentials(
            APPS.map(({ appId, marker }) => ({
              appId,
              providerKeyId: `relay-path-${appId}`,
              release: { buildMarker: marker, compositionRevision: revision },
            })),
          ),
          Layer.succeed(
            ActiveApplicationCompositionService,
            makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
          ),
          Layer.succeed(AccessDecisionGate, Context.get(access, AccessDecisionGate)),
          Layer.succeed(AuthDatabase, auth),
          Layer.succeed(PrincipalResolver, resolver),
          Layer.succeed(TenantModuleStateService, makeTenantModuleStateService({ executor })),
          Layer.succeed(ShellInstalledModuleCatalog, {
            load: Effect.succeed(yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot))),
          }),
          Layer.succeed(GatewayDelegationExchangeLedger, makeGatewayDelegationExchangeLedger(auth.executor)),
          Layer.succeed(
            OperationalScopeResolver,
            yield* makeOperationalScopeResolver(
              makeOperationalScopeRepository({ executor }, APP_DATABASE_IDENTITY_ENROLLMENT),
              makeTestOperationalScopeAccess({ decision: 'denied' }),
            ),
          ),
          staffAuthenticationNamespaceRegistryLayer(['shell-super-app', ...APPS.map(({ appId }) => appId)]),
          NodeCrypto.layer,
        ),
      ),
    ),
  );
  const shellConfiguration = ConfigProvider.fromUnknown(keyEnvironment);
  const decodeKeyRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(GatewayContextRequestSchema));
  const decodeDelegatedRequest = Schema.decodeUnknownEffect(
    Schema.fromJsonString(GatewayDelegatedContextRequestSchema),
  );
  /** The Shell's own issuance for the holder of one key; which provider key a raw key is, is its one LABELLED answer. */
  const issue = Effect.fn('RelayPath.issue')(function* issued(
    kind: 'api-key' | 'delegated',
    providerKeyId: string,
    text: string,
  ) {
    if (kind === 'delegated') {
      return yield* issueDelegatedGatewayContextAssertion({
        payload: yield* decodeDelegatedRequest(text),
        requestCorrelation: RUN,
        verifiedProviderKeyId: providerKeyId,
      });
    }
    const { audience, compositionRevision } = yield* decodeKeyRequest(text);
    const identity = yield* resolver.resolveBetterAuthApiKey(providerKeyId);
    return yield* issueGatewayContextAssertion({
      audience,
      compositionRevision,
      principal: {
        authBindingId: identity.authBindingId,
        authContextRef: `better-auth-api-key:${providerKeyId}`,
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
        principalId: identity.principalId,
        tenantId: identity.tenantId,
      },
    });
  });

  // the one loopback peer: the composition, the Shell, the way to each owner's process, and the provider double
  const document = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    snapshot,
  );
  const owners = yield* Ref.make(new Map<string, string>());
  // Only operation counts and status codes reach the timeout. Compare sensitive fields in memory.
  const calls = new Map<string, number>();
  const observe = (operation: string, status: number) => {
    const key = `${operation} ${status}`;
    calls.set(key, (calls.get(key) ?? 0) + 1);
  };
  const recipients = new Map<string, number>();
  const provider: {
    readonly adapter: boolean;
    readonly link: boolean;
    readonly post: boolean;
    readonly recipient: number | undefined;
  }[] = [];
  const recordMail = (request: HttpServerRequest.HttpServerRequest, text: string) => {
    const message = Option.getOrUndefined(decodeSent(text));
    const recipient = message?.to.length === 1 ? message.to[0] : undefined;
    provider.push({
      adapter: request.headers['authorization'] === `Bearer ${PROVIDER_KEY}` && message?.from === FROM,
      link:
        message !== undefined && message.text.includes('/verify-email?') && Option.isSome(tokenFromLink(message.text)),
      post: request.method === 'POST',
      recipient: recipient === undefined ? undefined : recipients.get(recipient),
    });
    observe('provider', 200);
  };
  const refusals = new Set<string>();
  const refused = ({ key }: { readonly key: string }) => refusals.has(key);
  const denied = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        code: Schema.Literal('action_permission_denied'),
        reasons: Schema.Array(Schema.String),
      }),
    ),
  );
  const lost = { key: '', successes: 0 };
  const forward = Effect.fn('RelayPath.forward')(function* forwardOwner(
    request: HttpServerRequest.HttpServerRequest,
    owner: string,
    route: string,
    text: string,
  ) {
    const headers = new Headers(Object.entries(request.headers));
    headers.delete('host');
    headers.delete('content-length');
    const response = yield* Effect.promise(
      async () =>
        await fetch(`${owner}${route}`, {
          body: text,
          headers,
          method: request.method,
          redirect: 'error',
        }),
    );
    const operation = [RELAY_AUTH_REQUEST, RELAY_HANDOFF, SUBMIT, RELEASE].find((suffix) => route.endsWith(suffix));
    observe(operation ?? 'other owner', response.status);
    const key = request.headers['idempotency-key'];
    if (
      key !== undefined &&
      response.status === 403 &&
      (operation === RELAY_AUTH_REQUEST || operation === RELAY_HANDOFF)
    ) {
      const problem = denied(yield* Effect.promise(async () => await response.clone().text()));
      if (Option.isSome(problem) && problem.value.reasons.includes('deny.workload_unbound')) {
        refusals.add(key);
        observe('unbound', 403);
      }
    }
    // Lose only the first successful D21 response for this issuance, after its transaction committed.
    if (operation === SUBMIT && key === lost.key && response.ok) {
      lost.successes += 1;
      if (lost.successes === 1) {
        yield* Effect.promise(async () => await response.arrayBuffer());
        return HttpServerResponse.empty({ status: 503 });
      }
    }
    return HttpServerResponse.fromWeb(response);
  });
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* server.serve(
    HttpServerRequest.HttpServerRequest.use((request) =>
      Effect.gen(function* answer() {
        const { pathname } = new URL(request.url, 'http://peer.test');
        if (pathname === '/active') {
          return HttpServerResponse.text(document, {
            contentType: 'application/json',
            headers: { 'cache-control': 'no-store' },
          });
        }
        const text = request.method === 'POST' ? yield* request.text : '';
        if (pathname === '/emails') {
          recordMail(request, text);
          return yield* HttpServerResponse.json({ id: `provider-message-${randomUUID()}` });
        }
        const call = OWNER_CALL.exec(pathname)?.groups;
        const owner = (yield* Ref.get(owners)).get(call?.['owner'] ?? '');
        if (owner !== undefined) {
          return yield* forward(request, owner, call?.['route'] ?? '', text);
        }
        const providerKeyId = providerKeys.get(request.headers['x-api-key'] ?? '');
        const kind = SHELL_CALL.exec(pathname)?.groups?.['kind'];
        if (providerKeyId === undefined || (kind !== 'api-key' && kind !== 'delegated')) {
          return HttpServerResponse.empty({ status: 404 });
        }
        const issued = yield* issue(kind, providerKeyId, text).pipe(
          Effect.provide(shell),
          Effect.provideService(ConfigProvider.ConfigProvider, shellConfiguration),
          Effect.exit,
        );
        const status = Exit.isSuccess(issued) ? 200 : 403;
        observe(kind, status);
        return Exit.isSuccess(issued)
          ? yield* HttpServerResponse.json(issued.value)
          : HttpServerResponse.empty({ status });
      }).pipe(Effect.orDie),
    ),
  );
  const address = yield* Option.match(Option.liftPredicate(server.address, NetAddress.isInetAddress), {
    onNone: () => Effect.die('the peer must bind one loopback TCP server'),
    onSome: Effect.succeed,
  });
  const peer = `http://127.0.0.1:${address.port}`;

  const spiceDb = yield* loadSpiceDbConfig({ envPath: '/dev/null' });
  const shared = {
    ...keyEnvironment,
    DATABASE_ADMIN_URL: admin.connectionString,
    DATABASE_URL: runtime.connectionString,
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `${peer}/active`,
    ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: `${peer}/${CUSTOMER_CONTEXT}-api`,
    ONTOS_COMMUNICATIONS_API_BASE_URL: `${peer}/${COMMUNICATIONS}-api`,
    ONTOS_PRIVACY_API_BASE_URL: `${peer}/${PRIVACY}-api`,
    ONTOS_SHELL_GATEWAY_BASE_URL: `${peer}/shell-super-app-api`,
    OUTBOX_WORKER_POLL_INTERVAL_MS: '100',
    SPICEDB_CA_CERT: spiceDb.caCertificate ?? '',
    SPICEDB_ENDPOINT: spiceDb.endpoint,
    SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
  };
  const portalAuth = {
    COMMERCE_PORTAL_AUTH_DATABASE_URL: runtime.connectionString,
    COMMERCE_PORTAL_AUTH_SECRET: PORTAL_SECRET,
    COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID: tenantId,
    COMMERCE_PORTAL_AUTH_URL: PORTAL_ORIGIN,
    // the realm requires the direct sender's variables on either route; a direct send would reach the provider double too
    RESEND_API_KEY: DIRECT_KEY,
    RESEND_FROM_EMAIL: 'direct@relay-path.example.test',
  };
  const leaked = new Set<string>();
  const canaries = {
    address: '@example.test',
    assertion: 'eyJ',
    database: runtime.connectionString,
    digest: DIGEST_KEY,
    direct: DIRECT_KEY,
    handoff: HANDOFF_RELAY_KEY,
    link: '/verify-email?',
    module: 'FICTIONAL-MODULE-KEY-',
    portal: PORTAL_SECRET,
    provider: PROVIDER_KEY,
    relay: PORTAL_RELAY_KEY,
    sender: '@relay-path.example.test',
    spice: spiceDb.preSharedKey,
  };
  const start = Effect.fn('RelayPath.start')(function* started(
    bundle: Parameters<typeof startOwnerProcess>[0],
    env: Readonly<Record<string, string>>,
  ) {
    let unsent = false;
    const running = yield* startOwnerProcess(bundle, env, (text) => {
      unsent ||= text.includes(UNSENT);
      for (const [field, value] of Object.entries(canaries)) {
        if (value.length > 0 && text.includes(value)) {
          leaked.add(field);
        }
      }
    });
    return { ...running, unsent: Effect.sync(() => unsent) };
  });
  const bundles = yield* makeOwnerBundles(
    new Map([
      [PROVIDER_ORIGIN, peer],
      // the Shell answers a module with the backend the composition approves; here every owner is behind the peer
      ...snapshot.composition.modules.map(({ backend }) => [new URL(backend.baseUrl).origin, peer] as const),
    ]),
  );
  const serve = Effect.fn('RelayPath.serve')(function* served(
    appId: AppId,
    bundle: Parameters<typeof startOwnerProcess>[0],
    extra: Readonly<Record<string, string>> = {},
  ) {
    const running = yield* start(bundle, { ...shared, ...extra });
    const origin = yield* running.origin;
    yield* Ref.update(owners, (all) => new Map(all).set(appId, origin));
    return { ...running, origin };
  });
  const portalBundle = yield* bundles.api(CUSTOMER_CONTEXT, PORTAL_ORIGIN, moduleKey(CUSTOMER_CONTEXT));
  const api = (route: Route) =>
    serve(CUSTOMER_CONTEXT, portalBundle, {
      ...portalAuth,
      COMMERCE_PORTAL_AUTH_EMAIL_ROUTE: route,
    });
  const portal = yield* api(ROUTE);
  const communications = yield* serve(
    COMMUNICATIONS,
    yield* bundles.api(COMMUNICATIONS, API_ORIGIN, moduleKey(COMMUNICATIONS)),
  );
  const privacyBundle = yield* bundles.api(PRIVACY, API_ORIGIN, moduleKey(PRIVACY));
  const privacy = yield* serve(PRIVACY, privacyBundle);
  const authBundle = yield* bundles.workerHost(CUSTOMER_CONTEXT, moduleKey(CUSTOMER_CONTEXT));
  const authWorker = (route: Route, credential: boolean) => {
    const env = { ...shared, ...portalAuth, COMMERCE_PORTAL_AUTH_EMAIL_ROUTE: route };
    return start(
      authBundle,
      credential ? { ...env, COMMERCE_PORTAL_AUTH_COMMUNICATION_RELAY_API_KEY: PORTAL_RELAY_KEY } : env,
    );
  };
  const handoffBundle = yield* bundles.workerHost(COMMUNICATIONS, moduleKey(COMMUNICATIONS));
  const handoffWorker = () =>
    start(handoffBundle, {
      ...shared,
      ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY: json({ key: DIGEST_KEY, ref: 'digest-relay-path' }),
      ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS: json([{ apiKey: HANDOFF_RELAY_KEY, tenantId }]),
      ONTOS_COMMUNICATIONS_PROVIDER_SENDERS: json([
        {
          accountRef: 'account-relay-path',
          apiKey: PROVIDER_KEY,
          configurationRef: 'sender-relay-path',
          environment: 'production',
          from: FROM,
          tenantId,
        },
      ]),
    });
  // matching a committed message to its workers is the Shell's own loop in a deployment; it runs here
  const matcher = makeOutboxRuntime(makeOutboxRepository(executor, yield* SecureRandom.SecureRandom));
  yield* matcher
    .matchMessages({ compositionRevision: revision })
    .pipe(Effect.repeat(Schedule.spaced('200 millis')), Effect.forkScoped);

  const enroll = Effect.fn('RelayPath.enroll')(function* enrolled(
    relay: 'handoff' | 'portalAuth',
    step: 'register' | 'rebind' | 'revoke',
  ) {
    const change = relay === 'handoff' ? changeCommunicationsHandoffRelayEnrollment : changePortalAuthRelayEnrollment;
    const subject = {
      operator,
      principalId: relays[relay],
      reason: 'FICTIONAL enrollment of the relay path test',
      tenantId,
    };
    return yield* change(
      core.executor,
      step === 'revoke'
        ? { ...subject, action: 'revoke' }
        : { ...subject, action: 'register', rebindRevoked: step === 'rebind' },
    );
  });

  const until = <Value, Failure, Requirements>(
    label: string,
    read: Effect.Effect<Value, Failure, Requirements>,
    done: (value: Value) => boolean,
  ) =>
    read.pipe(
      Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: done }),
      Effect.timeoutOrElse({
        duration: '90 seconds',
        orElse: () => Effect.die(new Error(`Timed out waiting for ${label}. Calls ${json([...calls])}`)),
      }),
    );

  /** The enrollment pin and owner invocation are seeded. The public resend must honor them on each API build. */
  const account = Effect.fn('RelayPath.account')(function* seeded(route: Route = ROUTE) {
    const email = `relay-${randomUUID()}@example.test`;
    const accountId = `relay-path-${randomUUID()}`;
    const recipient = recipients.size;
    recipients.set(email, recipient);
    yield* sql`insert into commerce_auth."user" (id, name, email, email_verified, enrollment_owner_invocation_id, email_route)
      values (${accountId}, 'FICTIONAL account', ${email}, false, ${randomUUID()}, ${route})`.pipe(
      Effect.catchCause(() => Effect.die(new Error('Could not seed a pinned account'))),
    );
    const request = (origin: string) => publicResend(email, origin);
    const outbox = sql<{
      readonly attempts: number;
      readonly failure: string | null;
      readonly pinned: boolean;
      readonly sealed: boolean;
      readonly state: string;
    }>`
      select o.state, o.attempts, o.last_failure as failure, i.protected_value is not null as sealed,
          o.submitted_request is not null as pinned
      from commerce_auth.communication_issuance i left join commerce_auth.communication_request_outbox o using (issuance_ref)
      where i.provider_subject_id = ${accountId}`;
    const intents = sql<{ readonly matches: boolean; readonly reason: string | null; readonly status: string }>`
      select m.status, m.reason, r.occurrence_id = i.issuance_ref and o.outcome::jsonb->>'requestId' = m.request_id::text
          and o.outcome::jsonb->>'decisionId' = m.decision_id::text
          and o.outcome::jsonb #>> '{decision,intents,0,intentId}' = m.intent_id::text as matches
      from communications.message_intents m join communications.communication_requests r using (tenant_id, request_id)
      left join commerce_auth.communication_issuance i on i.issuance_ref = r.occurrence_id and i.provider_subject_id = m.recipient_id
      left join commerce_auth.communication_request_outbox o on o.issuance_ref = i.issuance_ref
      where m.tenant_id = ${tenantId}::uuid and m.recipient_id = ${accountId}`;
    const attempts = sql<{ readonly state: string }>`select state from communications.delivery_attempts
        join communications.message_intents using (tenant_id, intent_id)
        where tenant_id = ${tenantId}::uuid and recipient_id = ${accountId}`;
    // Join the two relay invocations and the intake to their actual messages and deliveries.
    const deliveries = sql<{
      readonly attempts: number;
      readonly origin: boolean;
      readonly status: string;
      readonly worker: string;
    }>`
      select d.worker_key as worker, d.status, d.attempts_count as attempts,
        a.status = 'succeeded' and case a.action_key
          when 'commerce.customer-context.relay-portal-auth-communication-request' then
            a.principal_id = ${relays.portalAuth}::uuid and a.idempotency_key = o.request::jsonb #>> '{idempotency,key}'
          when 'communications.core.relay-message-handoff' then a.principal_id = ${relays.handoff}::uuid
          when 'communications.core.submit-communication-request' then a.action_invocation_id = r.action_invocation_id
          else false end as origin
      from commerce_auth.communication_issuance i join commerce_auth.communication_request_outbox o using (issuance_ref)
      left join communications.communication_requests r on r.tenant_id = o.tenant_id::uuid and r.occurrence_id = i.issuance_ref
      left join communications.message_intents m on m.tenant_id = r.tenant_id and m.request_id = r.request_id
      join core.domain_events e on e.tenant_id = o.tenant_id::uuid and e.subject_resource_id in (i.issuance_ref, m.intent_id::text)
      join core.action_invocations a on a.action_invocation_id = e.action_invocation_id
      join core.outbox_messages b on b.domain_event_id = e.domain_event_id
      left join core.outbox_deliveries d on d.outbox_message_id = b.outbox_message_id
      where i.provider_subject_id = ${accountId} order by d.worker_key`;
    const permissionDenied = (relay: 'portalAuth' | 'handoff') =>
      sql<{ readonly key: string }>`
      select a.idempotency_key as key
      from commerce_auth.communication_issuance i join commerce_auth.communication_request_outbox o using (issuance_ref)
      left join communications.message_intents m on m.tenant_id = o.tenant_id::uuid and m.recipient_id = i.provider_subject_id
      join core.action_invocations a on a.tenant_id = o.tenant_id::uuid and a.principal_id = ${relays[relay]}::uuid
        and ((a.action_key = 'commerce.customer-context.relay-portal-auth-communication-request'
          and a.idempotency_key = o.request::jsonb #>> '{idempotency,key}')
        or (a.action_key = 'communications.core.relay-message-handoff'
          and a.idempotency_key like 'handoff-request:' || m.intent_id::text || ':%'))
      join core.audit_events x on x.action_invocation_id = a.action_invocation_id
      where i.provider_subject_id = ${accountId} and a.status = 'received' and x.event_type = 'action.rejected'
        and x.outcome_stage = 'authz'`.pipe(Effect.map((rows) => rows.some(refused)));
    const expire = sql`update commerce_auth.communication_issuance set expires_at = now() - interval '1 second'
      where provider_subject_id = ${accountId}`;
    const loseResponse = Effect.gen(function* loseSubmissionResponse() {
      const [row] = yield* sql<{ readonly key: string }>`select o.request::jsonb #>> '{idempotency,key}' as key
        from commerce_auth.communication_request_outbox o join commerce_auth.communication_issuance i using (issuance_ref)
        where i.provider_subject_id = ${accountId}`;
      lost.key = row?.key ?? (yield* Effect.die('Missing request to replay'));
    });
    const decided = until('Auth decision', outbox, ([row]) => row?.state === 'DECIDED');
    const drained = (count: number) =>
      until('Core deliveries', deliveries, (rows) => rows.length >= count && rows.every(complete));
    const accepted = Effect.gen(function* acceptedOnce() {
      expect(yield* decided).toMatchObject([{ pinned: true }]);
      expect(yield* intents).toEqual([{ matches: true, reason: null, status: 'PENDING_HANDOFF' }]);
      const rows = yield* drained(3);
      expect(rows.map(({ origin, worker }) => ({ origin, worker }))).toEqual([
        { origin: true, worker: PORTAL_AUTH_SOURCE_WORKER_KEY },
        { origin: true, worker: 'communications.core.prepare-message-handoff' },
        { origin: true, worker: 'communications.core.request-message-handoff' },
      ]);
      expect(yield* attempts).toEqual([{ state: 'ACCEPTED' }]);
      expect(provider.filter((mail) => mail.recipient === recipient)).toEqual([
        { adapter: true, link: true, post: true, recipient },
      ]);
      return rows;
    });
    return {
      accepted,
      attempts,
      decided,
      deliveries,
      drained,
      expire,
      intents,
      loseResponse,
      outbox,
      permissionDenied,
      request,
    };
  });
  const requestMail = Effect.gen(function* requestMail() {
    const mail = yield* account();
    yield* mail.request(portal.origin);
    return mail;
  });
  const activateTemplates = Effect.gen(function* activate() {
    const principalContext = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authContextRef: 'job:relay-path:run:1',
      authMethod: 'system',
      principalId: operator,
      tenantId,
    });
    yield* executor.transaction((transaction) =>
      Effect.gen(function* inTenant() {
        const scoped = yield* installOperationalScope(
          transaction,
          {
            ...principalContext,
            correlationId: RUN,
          },
          APP_DATABASE_IDENTITY_ENROLLMENT,
        );
        const domain = domainFor(postgresTemplateRevisionPort(scoped, { tenantId }));
        const prepared = yield* domain.prepare(approvedDraft({ language: 'cs' }));
        yield* domain.approve(prepared.revision.revisionId);
      }).pipe(withTrustedClock(transaction)),
    );
  });
  const approvePrivacy = Effect.gen(function* approve() {
    yield* privacy.stop;
    return yield* serve(PRIVACY, privacyBundle, {
      ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES: json([fictionalPolicy(tenantId)]),
    });
  });
  return {
    account,
    activateTemplates,
    api,
    approvePrivacy,
    authWorker,
    communications,
    enroll,
    handoffWorker,
    leaked,
    lost,
    portal,
    provider,
    requestMail,
    until,
  };
});

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    makeDatabaseIdentityEnrollmentLive(APP_DATABASE_IDENTITY_ENROLLMENT),
  ),
  { excludeTestServices: true },
)('one Auth e-mail through the relays an operator enrolled (#2379)', (suite) => {
  suite.effect(
    'drains only current pinned work, once, across key loss, route changes and a lost D21 reply',
    () =>
      Effect.gen(function* relayPath() {
        const run = yield* world;
        const { enroll, provider, requestMail, until } = run;
        const source = yield* run.authWorker(ROUTE, true);
        const handoff = yield* run.handoffWorker();

        const unenrolled = yield* requestMail;
        yield* until('unenrolled relay refusal', unenrolled.permissionDenied('portalAuth'), Boolean);
        expect(
          yield* until('pending retry', unenrolled.outbox, ([row]) => row?.failure === 'INTAKE_UNAVAILABLE'),
        ).toMatchObject([{ state: 'PENDING' }]);
        expect(yield* unenrolled.intents).toEqual([]);

        // The same Principal and key replay the recorded denial even after enrollment.
        yield* enroll('portalAuth', 'register');
        yield* enroll('handoff', 'register');
        const [before] = yield* unenrolled.outbox;
        yield* until(
          'same request retried',
          unenrolled.outbox,
          ([row]) =>
            row !== undefined && row.attempts > (before?.attempts ?? 0) && row.failure === 'INTAKE_UNAVAILABLE',
        );
        yield* unenrolled.expire;
        yield* until('unsubmitted expiry', unenrolled.outbox, ([row]) => row?.state === 'EXPIRED');
        expect(yield* unenrolled.deliveries).toEqual([]);

        const unapproved = yield* requestMail;
        expect(yield* unapproved.decided).toMatchObject([{ sealed: false }]);
        expect(yield* unapproved.intents).toEqual([
          { matches: true, reason: 'PRIVACY_CONTEXT_AMBIGUOUS', status: 'SUPPRESSED' },
        ]);
        const privacy = yield* run.approvePrivacy;
        const untexted = yield* requestMail;
        expect(yield* untexted.decided).toMatchObject([{ sealed: false }]);
        expect(yield* untexted.intents).toEqual([
          { matches: true, reason: 'CZECH_REVISION_UNAVAILABLE', status: 'NOT_SENT' },
        ]);
        for (const mail of [unapproved, untexted]) {
          expect(yield* mail.drained(1)).toMatchObject([{ origin: true, worker: PORTAL_AUTH_SOURCE_WORKER_KEY }]);
          expect(yield* mail.attempts).toEqual([]);
        }
        expect(provider).toHaveLength(0);

        yield* run.activateTemplates;
        const sent = yield* requestMail;
        yield* sent.accepted;
        expect(provider).toHaveLength(1);

        // Revocation under valid policy and copy. Only a fresh handoff claim after rebind can proceed.
        yield* enroll('handoff', 'revoke');
        const held = yield* requestMail;
        yield* until('handoff refusal', held.permissionDenied('handoff'), Boolean);
        yield* held.decided;
        expect(yield* held.intents).toEqual([{ matches: true, reason: null, status: 'PENDING_HANDOFF' }]);
        expect(yield* held.attempts).toEqual([]);
        expect(provider).toHaveLength(1);
        yield* enroll('handoff', 'rebind');
        yield* held.accepted;

        yield* enroll('portalAuth', 'revoke');
        const revoked = yield* requestMail;
        yield* until('revoked relay refusal', revoked.permissionDenied('portalAuth'), Boolean);
        expect(yield* revoked.outbox).toMatchObject([{ state: 'PENDING' }]);
        expect(yield* revoked.intents).toEqual([]);
        expect(yield* revoked.deliveries).toEqual([]);
        expect(provider).toHaveLength(2);
        yield* source.stop;
        yield* handoff.stop;

        // Both workers paused. The API still commits requests. Stop the API only after both commits.
        const live = yield* requestMail;
        const stale = yield* requestMail;
        for (const mail of [live, stale]) {
          expect(yield* until('Auth commit', mail.outbox, (rows) => rows.length > 0)).toMatchObject([
            { attempts: 0, sealed: true, state: 'PENDING' },
          ]);
        }
        yield* run.portal.stop;
        const direct = yield* run.api(DIRECT);
        yield* live.request(direct.origin);
        // The public 200 precedes the detached operation. Wait for its actual refusal.
        yield* until('COMMUNICATIONS pin on DIRECT', direct.unsent, Boolean);
        const directAccount = yield* run.account(DIRECT);
        yield* stale.expire;
        yield* revoked.expire;
        const sweep = yield* run.authWorker(DIRECT, false);
        yield* until('keyless sweep', stale.outbox, ([row]) => row?.sealed === false);
        expect(yield* live.outbox).toMatchObject([{ attempts: 0, sealed: true, state: 'PENDING' }]);
        expect(yield* stale.outbox).toMatchObject([{ attempts: 0, state: 'PENDING' }]);
        yield* sweep.stop;
        expect(provider).toHaveLength(2);

        // Drain under DIRECT. The source worker must reclaim after the lost answer, before any handoff.
        yield* enroll('portalAuth', 'rebind');
        yield* live.loseResponse;
        const drain = yield* run.authWorker(DIRECT, true);
        yield* live.decided;
        expect(run.lost.successes).toBe(2);
        expect(yield* live.attempts).toEqual([]);
        for (const mail of [revoked, stale]) {
          yield* until('closed without submission', mail.outbox, ([row]) => row?.state === 'EXPIRED');
          expect(yield* mail.intents).toEqual([]);
          expect(yield* mail.deliveries).toEqual([]);
        }
        const resumed = yield* run.handoffWorker();
        const [submission] = yield* live.accepted;
        expect(submission?.attempts).toBeGreaterThanOrEqual(2);
        yield* direct.stop;
        const restored = yield* run.api(ROUTE);
        yield* directAccount.request(restored.origin);
        yield* until('DIRECT pin on COMMUNICATIONS', restored.unsent, Boolean);
        yield* restored.stop;
        yield* drain.stop;
        yield* resumed.stop;
        yield* privacy.stop;
        yield* run.communications.stop;

        expect(yield* directAccount.outbox).toEqual([]);
        for (const mail of [sent, held, live]) {
          yield* mail.accepted;
        }
        expect(provider).toHaveLength(3);
        expect([...run.leaked]).toEqual([]);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    420_000,
  );
});
