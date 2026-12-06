/*
 * The composed world of D23 Content's acceptance (#1462).
 *
 * Real, each as itself: the built Content server (`.output`), the built Privacy server and the built Storefront
 * Registry server, each in its own process; the Shell's production runtime in a process of its own (the Core Media proof's fixture), which authenticates the API key
 * of the person and of the storefront client, issues every assertion, delegates to Content's own module credential and
 * serves Core Media's routes and current-asset read; PostgreSQL (a clone of the migrated schema, with the deployment
 * roles and RLS); SpiceDB; an S3-compatible object store EMULATOR (MinIO, not a real provider); and Core's Outbox
 * runtime.
 *
 * The person's own API keys come from the Shell's self-service route in their signed-in session. A browser session's
 * assertion names the selected company, which Tenant-level operations refuse, so it is not the carrier here.
 *
 * Fixtures, not a claim: the Tenants, Principals, sign-in bindings, module credentials, grants and module states are
 * seeded as an installation would; Storefront registrations are written through the Registry's own database routines,
 * because it serves no Action route; the Application Composition is sealed from the published deployment documents; and
 * the one Outbox consumer is a reference consumer of this suite. Nothing stands in for another owner's answer.
 */
import { randomUUID } from 'node:crypto';

import {
  ActiveApplicationCompositionSnapshotSchema,
  OntosShellRuntimeContractSchema,
  applicationCompositionContentRevision,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import {
  makeModuleContractFixture,
  makePublishedApplicationCompositionSnapshotFixture,
} from '@app/core-runtime/testing/module-contract';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { issueGatewayContext } from '@app/shared-contracts';
import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { PgClient } from '@effect/sql-pg';
import { Config, Context, DateTime, Duration, Effect, FileSystem, Layer, Redacted, Ref, Schema } from 'effect';
import { Cookies, HttpBody, HttpClient } from 'effect/http';

import { PrincipalIdSchema, TenantIdSchema } from '../../../packages/core-runtime/src/access/ids.ts';
import { AccessWorkloadBindingStoreLive } from '../../../packages/core-runtime/src/access/workloads/binding-store.ts';
import {
  AccessWorkloadBindingIdSchema,
  AccessWorkloadBindingStore,
} from '../../../packages/core-runtime/src/access/workloads/store.ts';
import { WorkloadKeySchema } from '../../../packages/core-runtime/src/authorization/access-declaration.ts';
import { CoreDatabase, makeCoreDatabase } from '../../../packages/core-runtime/src/db/client.ts';
import { makeTestTenantRoleAccess } from '../../../packages/core-runtime/src/testing/tenant-access-roles.ts';
import { CONTENT_CAPABILITIES } from '../../../verticals/content/tests/support/roles.fixture.ts';
import { cuttableRelay } from '../../../verticals/content/tests/support/cuttable-relay.fixture.ts';

import {
  makeReferenceDispatcher,
  makeReferenceWorkers,
  referenceConsumerModule,
} from './content-acceptance-outbox.spec.mts';
import {
  ContentAcceptanceUnavailable,
  answerLosingRelay,
  publishedContract,
  startCompiledOwner,
} from './content-acceptance-processes.spec.mts';
import { c14AppRoot, nativePortList } from './symmy-c14-product-runtime.mts';

const contentModule = 'commerce.content';
const privacyModule = 'privacy.core';
const storefrontModule = 'commerce.storefront-registry';
const STOREFRONT_WORKLOAD = 'commerce.storefront-client';
/** When the Storefront fixtures were written and from when they apply: long before any run. */
const STOREFRONT_SINCE = '2026-01-01T00:00:00.000Z';
/** What the one staff person may do: Content, an API key of their own, reserving a file and one Privacy Action. */
export const EDITOR_CAPABILITIES = [
  ...CONTENT_CAPABILITIES,
  'core.identity.self-api-key.bind',
  'core.media.asset.confirm',
  'core.media.asset.upload',
  'privacy.core.notice-version.create',
] as const;

/** The module credentials of the composition: the Shell fixture's own relay source, and Content, which calls Core. */
const RELAY_SOURCE_APP = 'commerce-customer-context';
const CONTENT_APP = 'content';

/** The deployments the composition names beside Content: Privacy and the owners its manifest requires operations of. */
const privacyDeployments = [
  'privacy',
  'party-registry',
  'commerce-customer-context',
  'symmy-integration',
  'communications',
] as const;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** The cookies of one `name=value; …` header, as a jar. */
const cookiePairs = (header: string) =>
  Object.fromEntries(
    header
      .split('; ')
      .filter((pair) => pair.includes('='))
      .map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
  );

/**
 * `editor` and `outsider` are the same staff person with their own API key in each Tenant; `browser` is that person's
 * signed-in session itself.
 */
export const ActorSchema = Schema.Literals(['browser', 'editor', 'outsider', 'storefront']);
export type Actor = typeof ActorSchema.Type;
export const ApplicationSchema = Schema.Literals(['content', 'privacy']);
export type Application = typeof ApplicationSchema.Type;

export interface StorefrontRevision {
  readonly allowedChannels: readonly ('B2B' | 'B2C')[];
  readonly effectiveTo?: string;
  readonly lifecycle: 'ACTIVE' | 'SUSPENDED';
}

export interface Exchange {
  readonly body: unknown;
  readonly status: number;
  readonly text: string;
}

export interface CallOptions {
  /** Another address of the same server, to inject a transport fault. */
  readonly baseUrl?: string;
  /** Ask the Shell for the assertion of this company of the Tenant. */
  readonly company?: string;
  readonly idempotencyKey?: string;
  /** Ask the Shell for the assertion of the Tenant's company. */
  readonly legalEntity?: boolean;
}

const seedWorld = Effect.fn('ContentAcceptance.world')(function* seedWorld() {
  const fs = yield* FileSystem.FileSystem;
  // The Shell reaches the object store emulator only through a relay of this suite, so a case can cut it.
  const objectStore = yield* Config.all({
    port: Config.Port('ONTOS_CI_MINIO_PORT'),
    relayPort: Config.Port('ONTOS_CI_CORE_MEDIA_S3_RELAY_PORT'),
  }).pipe(
    Effect.mapError(
      () => new ContentAcceptanceUnavailable({ reason: 'Run this suite through scripts/ci/run-content-acceptance.sh' }),
    ),
  );
  const objectStoreRelay = yield* cuttableRelay(objectStore.port, objectStore.relayPort);
  const [contentPort, privacyPort, registryPort] = yield* nativePortList(3);
  if (contentPort === undefined || privacyPort === undefined || registryPort === undefined) {
    return yield* new ContentAcceptanceUnavailable({ reason: 'No loopback ports' });
  }

  const contract = yield* publishedContract('content');
  const registryContract = yield* publishedContract('storefront-registry');
  // Content reaches the Registry only at the address the composition names, so a case can cut that way.
  const storefrontRelay = yield* cuttableRelay(registryPort);
  const privacyContracts = yield* Effect.forEach(privacyDeployments, publishedContract, { concurrency: 5 });
  const [privacyContract] = privacyContracts;
  if (privacyContract === undefined) {
    return yield* new ContentAcceptanceUnavailable({ reason: 'Privacy is not built' });
  }
  const workers = yield* makeReferenceWorkers();
  const consumerContract = makeModuleContractFixture({
    appId: 'reference-consumer',
    moduleId: referenceConsumerModule,
    outboxSubscriptions: workers.subscriptions,
  });
  const runtimeDocument = yield* fs.readFileString(
    `${c14AppRoot}/apps/shell-super-app/dist/public/.well-known/ontos-shell-runtime.json`,
  );
  const shellRuntime = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OntosShellRuntimeContractSchema))(
    runtimeDocument,
  );
  const sealed = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: [contract, registryContract, ...privacyContracts, consumerContract],
    publishedShellRuntime: { document: runtimeDocument, receiverDeployment: shellRuntime.deployment },
    validityMs: Duration.toMillis(Duration.minutes(30)),
  });
  const backends = new Map([
    ['content', `http://127.0.0.1:${contentPort}/`],
    ['privacy', `http://127.0.0.1:${privacyPort}/`],
    ['storefront-registry', `http://127.0.0.1:${storefrontRelay.port}/`],
  ]);
  const composed = {
    ...sealed.composition,
    modules: sealed.composition.modules.map((module) => {
      const baseUrl = backends.get(module.deployment.appId);
      return baseUrl === undefined ? module : { ...module, backend: { baseUrl, transport: 'node-http' as const } };
    }),
  };
  const snapshot = yield* validateActiveApplicationCompositionSnapshot({
    ...sealed,
    composition: { ...composed, revision: yield* applicationCompositionContentRevision(composed) },
  });
  const compositionRevision = snapshot.composition.revision;

  const database = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'implementation-1096-registered-workload-gateway',
  });
  const adminUrl = Redacted.make(database.connections.admin.connectionString);
  const admin = yield* PgClient.make({ url: adminUrl });
  const shell = yield* makeApiKeyGatewayNativeFixture({
    additionalRelaySources: [{ sourceAppId: CONTENT_APP }],
    ownedDatabase: database,
    productionGate: true,
    relaySource: { sourceAppId: RELAY_SOURCE_APP },
    snapshotJson: yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
      snapshot,
    ),
  });

  const tenantId = randomUUID();
  const outsideTenantId = randomUUID();
  const legalEntityId = randomUUID();
  const outsideLegalEntityId = randomUUID();
  for (const [tenant, company, label] of [
    [tenantId, legalEntityId, 'A'],
    [outsideTenantId, outsideLegalEntityId, 'B'],
  ] as const) {
    const name = `D23 acceptance Tenant ${label}`;
    const slug = `d23-acceptance-${tenant}`;
    const companyName = `D23 company ${label}`;
    const registration = `D23-${label}`;
    yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale)
      values(${tenant},${name},${slug},'active','cs')`;
    yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
      values(${company},${tenant},${companyName},'CZ',${registration},'active')`;
    for (const moduleKey of [
      contentModule,
      privacyModule,
      referenceConsumerModule,
      storefrontModule,
      'core.identity',
      'core.media',
    ]) {
      yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenant},${moduleKey},'active')`;
    }
  }

  const seedPrincipal = Effect.fn('ContentAcceptance.principal')(function* seedPrincipal(
    tenant: string,
    kind: 'human' | 'integration' | 'service',
  ) {
    const principalId = randomUUID();
    yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name)
      values(${principalId},${tenant},${kind},'active','D23 acceptance')`;
    return { principalId, tenantId: tenant };
  });
  const bindProvider = (
    principal: { readonly principalId: string; readonly tenantId: string },
    subjectType: 'api_key' | 'user',
    providerSubjectId: string,
  ) => {
    const authBindingId = randomUUID();
    return admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
      values(${authBindingId},${principal.tenantId},${principal.principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth',${subjectType},${providerSubjectId},'active')`.pipe(
      Effect.as(authBindingId),
    );
  };

  // The person signs in while the first Tenant is the only one they belong to.
  const editor = yield* seedPrincipal(tenantId, 'human');
  const editorBindingId = yield* bindProvider(editor, 'user', shell.providerUserId);
  const storefront = yield* seedPrincipal(tenantId, 'integration');
  const storefrontKey = yield* shell.issueFixtureProviderKey({ ...storefront, issuerPrincipalId: editor.principalId });
  yield* bindProvider(storefront, 'api_key', storefrontKey.providerKeyId);
  yield* storefrontKey.acknowledgeBinding;

  // One module credential per source, each a service Principal's own key; the Shell serves once both are bound.
  const moduleSource = Effect.fn('ContentAcceptance.moduleSource')(function* moduleSource(providerUserId?: string) {
    if (providerUserId === undefined) {
      return yield* new ContentAcceptanceUnavailable({ reason: 'The Shell fixture created no module key issuer' });
    }
    const issuer = yield* seedPrincipal(tenantId, 'human');
    yield* bindProvider(issuer, 'user', providerUserId);
    const principal = yield* seedPrincipal(tenantId, 'service');
    return { ...principal, issuerPrincipalId: issuer.principalId };
  });
  const relayPrincipal = yield* moduleSource(shell.relaySourceProviderUserId);
  const relayKey = yield* shell.issueFixtureRelaySourceProviderKey(relayPrincipal);
  yield* bindProvider(relayPrincipal, 'api_key', relayKey.providerKeyId);
  yield* relayKey.acknowledgeBinding;
  const [contentUser] = shell.additionalRelaySourceProviderUsers;
  const contentPrincipal = yield* moduleSource(contentUser?.providerUserId);
  const contentKey = yield* shell.issueFixtureModuleProviderKey({ ...contentPrincipal, sourceAppId: CONTENT_APP });
  yield* bindProvider(contentPrincipal, 'api_key', contentKey.providerKeyId);
  yield* contentKey.acknowledgeBinding;
  const session = yield* shell.fixtureHumanSession();
  const outsider = yield* seedPrincipal(outsideTenantId, 'human');
  yield* bindProvider(outsider, 'user', shell.providerUserId);

  const spiceConfig = yield* Config.all({
    SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
    SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
    SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
  });
  const spiceDb = yield* liveFixtureSpiceDb(spiceConfig);
  yield* grantTestTenantRoleAccess({
    adminConnectionString: adminUrl,
    holders: [{ capabilityKeys: EDITOR_CAPABILITIES, principalId: editor.principalId }],
    legalEntityIds: [legalEntityId],
    spiceDb,
    tenantId,
  });
  yield* grantTestTenantRoleAccess({
    adminConnectionString: adminUrl,
    holders: [{ capabilityKeys: EDITOR_CAPABILITIES, principalId: outsider.principalId }],
    legalEntityIds: [outsideLegalEntityId],
    spiceDb,
    tenantId: outsideTenantId,
  });
  const editorRoles = yield* makeTestTenantRoleAccess({
    adminConnectionString: adminUrl,
    legalEntityIds: [legalEntityId],
    principalId: editor.principalId,
    spiceDb,
    tenantId,
  });

  const core = yield* makeCoreDatabase(database.connections.admin);
  const workloadBindings = Context.get(
    yield* Layer.build(AccessWorkloadBindingStoreLive.pipe(Layer.provide(Layer.succeed(CoreDatabase, core)))),
    AccessWorkloadBindingStore,
  );
  /** Binds the storefront client to its workload, as an operator who registers the client does. */
  const registerStorefrontClient = Effect.gen(function* registerStorefront() {
    yield* workloadBindings.registerBindings(
      {
        authBindingId: editorBindingId,
        authContextRef: `better-auth-session:${randomUUID()}`,
        authMethod: 'session',
        correlationId: 'd23-acceptance-workload',
        principalId: editor.principalId,
        tenantId,
      },
      {
        bindings: [
          {
            bindingId: AccessWorkloadBindingIdSchema.make(randomUUID()),
            createdAt: yield* DateTime.nowAsDate,
            incarnation: AccessWorkloadBindingIdSchema.make(randomUUID()),
            principalId: PrincipalIdSchema.make(storefront.principalId),
            tenantId: TenantIdSchema.make(tenantId),
            workloadKey: WorkloadKeySchema.make(STOREFRONT_WORKLOAD),
          },
        ],
      },
    );
  });
  yield* registerStorefrontClient;
  const revokeStorefrontClient = admin`update core.access_workload_bindings
    set status = 'revoked', revoked_at = now()
    where tenant_id = ${tenantId} and principal_id = ${storefront.principalId} and status = 'active'`.pipe(
    Effect.asVoid,
  );

  // The Shell runs its production runtime, gate included, in the fixture's own process.
  const shellApi = `${shell.baseUrl}/shell-super-app-api`;

  // Content reaches its database and the authorization engine through relays, so a case can cut either one.
  const runtimeUrl = new URL(database.connections.runtime.connectionString);
  const databaseRelay = yield* cuttableRelay(Number(runtimeUrl.port));
  runtimeUrl.port = String(databaseRelay.port);
  const [engineHost, enginePort] = spiceConfig.SPICEDB_ENDPOINT.split(':');
  const engineRelay = yield* cuttableRelay(Number(enginePort));
  // Content reaches the Shell's delegation through a relay too: a case can cut the way to Core Media there.
  const shellUrl = new URL(shellApi);
  const gatewayRelay = yield* cuttableRelay(Number(shellUrl.port));
  shellUrl.port = String(gatewayRelay.port);
  const ownerEnvironment = {
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
    ONTOS_GATEWAY_ISSUER: shell.issuer,
    ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
    SPICEDB_CA_CERT: spiceConfig.SPICEDB_CA_CERT,
    SPICEDB_PRESHARED_KEY: Redacted.value(spiceConfig.SPICEDB_PRESHARED_KEY),
  };
  const content = yield* startCompiledOwner({
    contract,
    environment: {
      ...ownerEnvironment,
      DATABASE_URL: runtimeUrl.href,
      // Content holds no object store: it can only learn about a stored file by asking Core Media.
      ONTOS_GATEWAY_MODULE_API_KEY: Redacted.value(contentKey.secret),
      ONTOS_SHELL_GATEWAY_BASE_URL: shellUrl.href,
      SPICEDB_ENDPOINT: `${engineHost}:${engineRelay.port}`,
    },
    port: contentPort,
  });
  const privacy = yield* startCompiledOwner({
    contract: privacyContract,
    environment: {
      ...ownerEnvironment,
      DATABASE_URL: database.connections.runtime.connectionString,
      ONTOS_SHELL_GATEWAY_BASE_URL: shellApi,
      SPICEDB_ENDPOINT: spiceConfig.SPICEDB_ENDPOINT,
    },
    port: privacyPort,
  });
  yield* startCompiledOwner({
    contract: registryContract,
    environment: {
      ...ownerEnvironment,
      DATABASE_URL: database.connections.runtime.connectionString,
      ONTOS_SHELL_GATEWAY_BASE_URL: shellApi,
      SPICEDB_ENDPOINT: spiceConfig.SPICEDB_ENDPOINT,
    },
    port: registryPort,
  });
  const losingContent = yield* answerLosingRelay(contentPort);
  const losingPrivacy = yield* answerLosingRelay(privacyPort);

  const client = yield* HttpClient.HttpClient;
  const cookies = yield* Ref.make<Readonly<Record<string, string>>>(cookiePairs(Redacted.value(session.cookie)));
  const cookieHeader = Ref.get(cookies).pipe(
    Effect.map((jar) =>
      Object.entries(jar)
        .map(([name, value]) => `${name}=${value}`)
        .join('; '),
    ),
  );
  /** A browser route of the Shell in the person's session. */
  const sessionSend = Effect.fn('ContentAcceptance.sessionSend')(function* sessionSend(
    path: string,
    body: HttpBody.HttpBody,
    headers: Readonly<Record<string, string>>,
  ) {
    const response = yield* client.post(`${shellApi}${path}`, {
      body,
      headers: { ...headers, cookie: yield* cookieHeader, origin: session.origin },
    });
    // The Shell may reissue the session cookie, for example when the Tenant or company changes.
    yield* Ref.update(cookies, (jar) => ({ ...jar, ...cookiePairs(Cookies.toCookieHeader(response.cookies)) }));
    return response;
  });
  const sessionPost = <Input,>(path: string, input: Input, headers: Readonly<Record<string, string>> = {}) =>
    HttpBody.json(input).pipe(Effect.flatMap((body) => sessionSend(path, body, headers)));
  const switchTenant = (tenant: string) =>
    sessionPost('/auth/tenant/switch', { tenantId: tenant }).pipe(
      Effect.flatMap((response) =>
        response.status === 200
          ? Effect.void
          : new ContentAcceptanceUnavailable({ reason: `Tenant switch answered ${response.status}` }),
      ),
    );
  /** The person issues an API key of their own through the Shell's self-service route, in their session. */
  const personalKey = Effect.gen(function* issuePersonalKey() {
    const response = yield* sessionPost(
      '/auth/identity/api-keys/self',
      { name: 'd23-acceptance' },
      { 'idempotency-key': randomUUID() },
    );
    const text = yield* response.text;
    if (response.status !== 200) {
      return yield* new ContentAcceptanceUnavailable({
        reason: `Personal API key issuance answered ${response.status}: ${text}`,
      });
    }
    const issued = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Struct({ secret: Schema.RedactedFromValue(Schema.String) })),
    )(text);
    return issued.secret;
  });
  const editorKey = yield* personalKey;
  yield* switchTenant(outsideTenantId);
  const outsiderKey = yield* personalKey;
  yield* switchTenant(tenantId);

  const keys = { editor: editorKey, outsider: outsiderKey, storefront: storefrontKey.secret } as const;
  const assertionOf = (actor: Actor, application: Application, company?: string) => {
    const request = { audience: application, compositionRevision };
    const scoped = company === undefined ? request : { ...request, legalEntityId: company };
    if (actor === 'browser') {
      return cookieHeader.pipe(Effect.flatMap((cookie) => issueGatewayContext(scoped, { baseUrl: shellApi, cookie })));
    }
    return issueApiKeyGatewayContext(scoped, {
      apiKey: keys[actor],
      baseUrl: new URL(shellApi),
      requestCorrelation: `d23-acceptance-${randomUUID()}`,
    });
  };

  const artifacts = yield* Config.String('CONTENT_ACCEPTANCE_EVIDENCE_DIR').pipe(
    Config.withDefault(`${c14AppRoot}/test-results/content-acceptance`),
  );
  yield* fs.makeDirectory(`${artifacts}/exchanges`, { recursive: true });
  const currentCase = yield* Ref.make('setup');
  /** One line of the running case's request and response artifact; no credential is ever part of it. */
  const record = <Entry,>(entry: Entry) =>
    Effect.all([Ref.get(currentCase), encodeJson(entry)], { concurrency: 1 }).pipe(
      Effect.flatMap(([name, line]) =>
        fs.writeFileString(`${artifacts}/exchanges/${name}.jsonl`, `${line}\n`, { flag: 'a' }),
      ),
    );
  const beginCase = (name: string) =>
    Ref.set(currentCase, name).pipe(Effect.andThen(fs.remove(`${artifacts}/exchanges/${name}.jsonl`, { force: true })));

  /** What a published Content client takes for one call: the actor's fresh authorization and the server's address. */
  const clientAccess = (actor: Actor) =>
    assertionOf(actor, 'content').pipe(
      Effect.map(({ token }) => ({
        authorization: `Bearer ${token}`,
        baseUrl: content.baseUrl,
        compositionRevision,
      })),
    );

  /** One request to a built owner server under a fresh Shell-issued assertion. */
  const send = Effect.fn('ContentAcceptance.send')(function* send(
    actor: Actor,
    application: Application,
    path: string,
    body: HttpBody.HttpBody,
    options: CallOptions,
  ) {
    const company = options.company ?? (options.legalEntity === true ? legalEntityId : undefined);
    const gateway = yield* assertionOf(actor, application, company);
    const headers = {
      authorization: `Bearer ${gateway.token}`,
      'x-correlation-id': `d23-acceptance-${randomUUID()}`,
      'x-ontos-composition-revision': compositionRevision,
    };
    const baseUrl = options.baseUrl ?? (application === 'content' ? content.baseUrl : privacy.baseUrl);
    const response = yield* client
      .post(`${baseUrl}${path}`, {
        body,
        headers:
          options.idempotencyKey === undefined ? headers : { ...headers, 'idempotency-key': options.idempotencyKey },
      })
      .pipe(Effect.timeout('30 seconds'));
    const text = yield* response.text;
    const answer = text === '' ? null : yield* decodeJson(text);
    return { body: answer, status: response.status, text } satisfies Exchange;
  });
  /** `send` with its request and its answer, or the lack of one, kept in the case's artifact. */
  const call = <Input,>(
    actor: Actor,
    application: Application,
    path: string,
    input: Input,
    options: CallOptions = {},
  ) => {
    const asked = { actor, application, idempotencyKey: options.idempotencyKey ?? null, path, request: input };
    return HttpBody.json(input).pipe(
      Effect.flatMap((body) => send(actor, application, path, body, options)),
      Effect.tapError(() => record({ ...asked, response: 'NONE' })),
      Effect.tap(({ body, status }) => record({ ...asked, response: body, status })),
    );
  };

  const dispatch = yield* makeReferenceDispatcher({
    deployment: consumerContract.deployment,
    runtimeDatabase: database.connections.runtime,
    snapshot,
    workers,
  });

  /** The Media Asset routes of the Shell in the person's session. */
  const media = {
    /** The bytes route of one asset: what a reader would have to be allowed to open. */
    download: Effect.fn('ContentAcceptance.download')(function* download(assetId: string, signedIn: boolean) {
      const response = yield* client.get(`${shellApi}/core/media/assets/${assetId}/content`, {
        headers: signedIn ? { cookie: yield* cookieHeader, origin: session.origin } : {},
      });
      const text = yield* response.text;
      const path = `/core/media/assets/${assetId}/content`;
      yield* record({
        actor: signedIn ? 'browser' : 'nobody',
        application: 'shell',
        path,
        response: text.slice(0, 600),
        status: response.status,
      });
      return { status: response.status, text };
    }),
    /** Sends the reserved bytes: Core Media verifies and seals them, and only then is the asset usable. */
    reserve: <Input,>(input: Input) =>
      sessionPost('/core/actions/upload-asset', input, { 'idempotency-key': randomUUID() }).pipe(
        Effect.flatMap((response) => response.text.pipe(Effect.map((text) => ({ status: response.status, text })))),
        Effect.tap(({ status, text }) =>
          record({
            actor: 'browser',
            application: 'shell',
            path: '/core/actions/upload-asset',
            request: input,
            response: text.slice(0, 600),
            status,
          }),
        ),
      ),
    store: Effect.fn('ContentAcceptance.store')(function* store(assetId: string, bytes: Uint8Array) {
      const path = `/core/media/assets/${assetId}/bytes`;
      const response = yield* client.put(`${shellApi}${path}`, {
        body: HttpBody.uint8Array(bytes, 'application/octet-stream'),
        headers: { cookie: yield* cookieHeader, origin: session.origin },
      });
      const text = yield* response.text;
      yield* record({
        actor: 'browser',
        application: 'shell',
        path,
        response: text.slice(0, 600),
        status: response.status,
      });
      return { status: response.status, text };
    }),
  };

  /**
   * Another company of the first Tenant that the person may act in, added when a case needs it. Its grant repeats a
   * capability the person already holds, so it opens that company and gives nothing else.
   */
  const addCompany = Effect.gen(function* addCompany() {
    const company = randomUUID();
    yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
      values(${company},${tenantId},'D23 second company','CZ','D23-A2','active')`;
    yield* grantTestTenantRoleAccess({
      adminConnectionString: adminUrl,
      holders: [{ capabilityKeys: ['commerce.content.media.read'], principalId: editor.principalId }],
      legalEntityIds: [company],
      spiceDb,
      tenantId,
    });
    return company;
  });

  /** Appends the revision of a registration through the Registry's own routine, as its revise Action does. */
  const storefrontPayload = (input: StorefrontRevision) => ({
    actionInvocationId: randomUUID(),
    allowedChannels: input.allowedChannels,
    effectiveInterval:
      input.effectiveTo === undefined
        ? { effectiveFrom: STOREFRONT_SINCE }
        : { effectiveFrom: STOREFRONT_SINCE, effectiveTo: input.effectiveTo },
    lifecycle: input.lifecycle,
    principalId: editor.principalId,
    reason: 'D23 acceptance fixture',
    recordedAt: STOREFRONT_SINCE,
  });
  /** One routine call under the Tenant it is made for, as the Registry's own transaction states it. */
  const inRegistryTenant = <Result, Failure, Services>(statement: Effect.Effect<Result, Failure, Services>) =>
    admin.withTransaction(
      admin`select set_config('ontos.tenant_id', ${tenantId}, true)`.pipe(Effect.andThen(statement)),
    );
  const storefronts = {
    /** Registers one Storefront of the first Tenant and answers the id of its registration. */
    register: Effect.fn('ContentAcceptance.registerStorefront')(function* register(
      storefrontAppId: string,
      revision: StorefrontRevision,
    ) {
      const payload = yield* encodeJson({ ...storefrontPayload(revision), storefrontAppId });
      const [row] = yield* inRegistryTenant(admin<{ id: string; tag: string }>`select
        payload->>'storefrontApplicationId' as id, payload->>'_tag' as tag
        from storefront_registry.register_storefront_application(${tenantId}, ${payload}::jsonb)`);
      if (row?.tag !== 'created') {
        return yield* new ContentAcceptanceUnavailable({ reason: `Storefront registration answered ${row?.tag}` });
      }
      return row.id;
    }),
    revise: Effect.fn('ContentAcceptance.reviseStorefront')(function* revise(
      registrationId: string,
      expectedRevision: number,
      revision: StorefrontRevision,
    ) {
      const payload = yield* encodeJson({
        ...storefrontPayload(revision),
        expectedRevision,
        storefrontApplicationRef: {
          moduleId: storefrontModule,
          resourceId: registrationId,
          resourceType: 'commerce.storefront-registry.storefront-application',
          tenantId,
        },
      });
      const [row] = yield* inRegistryTenant(admin<{ tag: string }>`select payload->>'_tag' as tag
        from storefront_registry.revise_storefront_application(${tenantId}, ${payload}::jsonb)`);
      if (row?.tag !== 'revised') {
        return yield* new ContentAcceptanceUnavailable({ reason: `Storefront revision answered ${row?.tag}` });
      }
      return yield* Effect.void;
    }),
  };
  /** Whether the Registry's module is usable by the first Tenant, as an operator sets it. */
  const setStorefrontModule = (state: 'active' | 'suspended') =>
    admin`update core.tenant_module_states set state = ${state}
      where tenant_id = ${tenantId} and module_key = ${storefrontModule}`.pipe(Effect.asVoid);

  return {
    addCompany,
    admin,
    beginCase,
    call,
    clientAccess,
    composition: snapshot.composition.modules.map(({ deployment }) => deployment),
    databaseRelay,
    dispatch,
    editor,
    editorRoles,
    engineRelay,
    gatewayDiagnostics: shell.gatewayDiagnostics,
    gatewayRelay,
    legalEntityId,
    losingContent: { ...losingContent, baseUrl: `${losingContent.origin}${new URL(content.baseUrl).pathname}` },
    losingPrivacy: { ...losingPrivacy, baseUrl: `${losingPrivacy.origin}${new URL(privacy.baseUrl).pathname}` },
    media,
    objectStoreRelay,
    outsideTenantId,
    record,
    registerStorefrontClient,
    revokeStorefrontClient,
    setStorefrontModule,
    storefrontRelay,
    storefronts,
    tenantId,
  };
});

export class ContentAcceptanceWorld extends Context.Service<
  ContentAcceptanceWorld,
  Effect.Success<ReturnType<typeof seedWorld>>
>()('scripts/integration/ContentAcceptanceWorld') {}

export const ContentAcceptanceWorldLive = Layer.effect(ContentAcceptanceWorld, seedWorld());
