import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  ActiveApplicationCompositionSnapshotSchema,
  OntosModuleDeploymentContractSchema,
  OntosShellRuntimeContractSchema,
  applicationCompositionContentRevision,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { assert, expect, it, rstest } from 'effect-rstest';
import { Config, Duration, Effect, FileSystem, Layer, Option, Redacted, Schema, Stream } from 'effect';
import { FetchHttpClient, HttpBody, HttpClient } from 'effect/http';
import type { HttpClientResponse } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { parseS3ObjectStorageConfig } from '../../packages/core-runtime/src/media/s3-config.ts';
import { makeS3ObjectStorage } from '../../packages/core-runtime/src/media/s3-object-storage.ts';
import { deriveMediaStorageKey } from '../../packages/core-runtime/src/media/storage-key.ts';
import { startS3FaultProxy } from '../../packages/core-runtime/tests/support/s3-fault-proxy.ts';
import { startCoreMediaGatewayRelay } from './support/core-media-gateway-relay.mts';
import type { CurrentFault } from './support/core-media-gateway-relay.mts';
import { observeOutcome, observeOutcomes } from './support/core-media-observations.mts';

import {
  buildProductOwner,
  c14AppRoot,
  nativePortList,
  startProductOwner,
} from './support/symmy-c14-product-runtime.mts';

/*
 * D20 acceptance statement 7 of #1428 (#1446 D.12): Catalog's existing document Current read gets its answer from Core.
 *
 * Real, each in its own process: the compiled Catalog server (its own read, owner adapter, assignment tables, module
 * credential and delegation client), the production Shell (session upload routes, the delegated gateway route, the hosted
 * `asset-current` receiver and Core's Current read), PostgreSQL, SpiceDB, and the S3 adapter against an S3-compatible
 * EMULATOR (not a real provider). Nothing of Catalog or the Shell is imported: this test speaks their HTTP routes.
 * The Product and its Product and Variant assignments are written by Catalog's own Actions.
 *
 * Fixtures, not a claim: identities, grants, module activation and API-key bindings are seeded as an install would, and
 * the requester's Catalog assertion comes from the Shell fixture's setup key. The second company and the company of one
 * asset are rows written by SQL.
 *
 * CONTROLLED FAULT INJECTION, in the second half: Catalog reaches the Shell through a relay that can withhold, change or
 * delay Core's answer, the Shell reaches the emulator through a relay that can cut one object's stat, and one stored
 * object is overwritten outside every Core path. Outside a fault both relays forward unchanged. None of it is a real
 * incident or a statement about a real provider, and neither relay accepts a store that is not on loopback.
 *
 * Not run without an emulator (`CORE_MEDIA_S3_*`): it is skipped, or fails under `D20_E2E_REQUIRED=1`. It needs the
 * built Catalog, Market Catalog and Shell artifacts. Market Catalog is only the Shell fixture's second enrolled module
 * credential; its server is not started.
 */

const catalogApp = 'catalog';
const marketApp = 'commerce-market-catalog';
const catalogModule = 'commerce.catalog';
const currentCapabilityKey = 'core.media.asset-current.read';
/** Everything the person needs but the right to ask Core for Current, which is granted after its refusal was read. */
const capabilityKeys = [
  'commerce.catalog.product.create',
  'commerce.catalog.catalog-media.assign',
  'commerce.catalog.catalog-media.remove',
  'commerce.catalog.catalog-document-current.read',
  'core.media.asset.upload',
  'core.media.asset.confirm',
];

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

class HandoffStepRefused extends Schema.TaggedError<HandoffStepRefused>()('HandoffStepRefused', {
  message: Schema.String,
}) {}

const ModuleIdSchema = Schema.String.pipe(Schema.brand('ModuleId'));
const ResourceIdSchema = Schema.String.pipe(Schema.brand('ResourceId'));
const TenantIdSchema = Schema.String.pipe(Schema.brand('TenantId'));
const VariantIdSchema = Schema.String.pipe(Schema.brand('VariantId'));
const RevisionIdSchema = Schema.String.pipe(Schema.brand('RevisionId'));
const AssetRefSchema = Schema.Struct({
  moduleId: ModuleIdSchema,
  resourceId: ResourceIdSchema,
  resourceType: Schema.String,
  tenantId: TenantIdSchema,
});
/** A ref as it goes on the wire. */
type WireRef = typeof AssetRefSchema.Encoded;
const ReservationSchema = Schema.Struct({ mediaAssetRef: AssetRefSchema });
const UploadedSchema = Schema.Struct({ processingStatus: Schema.Literal('ready') });
const CreatedProductSchema = Schema.Struct({
  product: Schema.Struct({ productRef: AssetRefSchema }),
  variantId: VariantIdSchema,
});
const AssignedSchema = Schema.Struct({ setRevision: Schema.Int });
/** What Catalog's history keeps of one assignment, oldest first. */
const AssignmentHistorySchema = Schema.Array(Schema.Struct({ resource: Schema.String, state: Schema.String }));
const CurrentAnswerSchema = Schema.Struct({
  assignments: Schema.Array(
    Schema.Struct({
      assignment: Schema.Struct({ resourceRef: AssetRefSchema, target: AssetRefSchema }),
      current: Schema.optionalKey(
        Schema.Struct({
          resourceRef: AssetRefSchema,
          revision: Schema.Int,
          revisionId: Schema.optionalKey(RevisionIdSchema),
        }),
      ),
      kind: Schema.String,
    }),
  ),
  setRevision: Schema.Int,
});

const currentPath = '/reads/catalog-document-current';
const inCompany = (legalEntityId?: string) => (legalEntityId === undefined ? {} : { legalEntityId });
/** Catalog's published problem for a Current read it cannot answer. */
const RefusalSchema = Schema.Struct({ _tag: Schema.String, retryable: Schema.Boolean });

/** One request that must succeed; a refusal fails the test with the step, the status and the answered body. */
const accepted = Effect.fn('CoreMediaHandoff.accepted')(function* accepted<A, I, E, R>(
  step: string,
  schema: Schema.Codec<A, I>,
  request: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>,
) {
  const response = yield* request;
  const body = yield* response.text;
  if (response.status !== 200) {
    return yield* new HandoffStepRefused({ message: `${step} answered ${response.status}: ${body.slice(0, 600)}` });
  }
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body);
});

/** A sealed composition of the published deployment documents; no owner's runtime source is read. */
const publishedComposition = Effect.fn('CoreMediaHandoff.composition')(function* publishedComposition(
  catalogOrigin: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const contracts = yield* Effect.forEach(
    [catalogApp, marketApp],
    (vertical) =>
      fs
        .readFileString(`${c14AppRoot}/verticals/${vertical}/dist/public/.well-known/ontos-module-manifest.json`)
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema)))),
    { concurrency: 2 },
  );
  const runtimeDocument = yield* fs.readFileString(
    `${c14AppRoot}/apps/shell-super-app/dist/public/.well-known/ontos-shell-runtime.json`,
  );
  const runtime = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OntosShellRuntimeContractSchema))(
    runtimeDocument,
  );
  const base = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: contracts,
    publishedShellRuntime: { document: runtimeDocument, receiverDeployment: runtime.deployment },
    validityMs: Duration.toMillis(Duration.minutes(30)),
  });
  const composition = {
    ...base.composition,
    modules: base.composition.modules.map((module) => ({
      ...module,
      backend: {
        baseUrl:
          module.deployment.appId === catalogApp ? catalogOrigin : `https://${module.deployment.appId}.example.test/`,
        transport: 'node-http' as const,
      },
    })),
  };
  const snapshot = yield* validateActiveApplicationCompositionSnapshot({
    ...base,
    composition: { ...composition, revision: yield* applicationCompositionContentRevision(composition) },
  });
  const catalog = contracts.find(({ deployment }) => deployment.appId === catalogApp);
  assert.isOk(catalog);
  return { catalog, snapshot };
});

const seedPrincipal = Effect.fn('CoreMediaHandoff.principal')(function* seedPrincipal(
  admin: PgClient.PgClient,
  tenantId: string,
  kind: 'human' | 'integration' | 'service',
  providerUserId?: string,
) {
  const principalId = randomUUID();
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name) values(${principalId},${tenantId},${kind},'active','D20 handoff fixture')`;
  if (providerUserId !== undefined) {
    yield* admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
      values(${randomUUID()},${tenantId},${principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth','user',${providerUserId},'active')`;
  }
  return { principalId, tenantId };
});

const bindProviderKey = (
  admin: PgClient.PgClient,
  principal: { readonly principalId: string; readonly tenantId: string },
  providerKeyId: string,
) => admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
  values(${randomUUID()},${principal.tenantId},${principal.principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth','api_key',${providerKeyId},'active')`;

type ShellFixture = Effect.Success<ReturnType<typeof makeApiKeyGatewayNativeFixture>>;

/** Enrols the tenant's person and one module credential per source app; returns Catalog's own credential. */
const enrolIdentities = Effect.fn('CoreMediaHandoff.enrol')(function* enrolIdentities(
  admin: PgClient.PgClient,
  shell: ShellFixture,
  tenantId: string,
) {
  const person = yield* seedPrincipal(admin, tenantId, 'human', shell.providerUserId);
  const integration = yield* seedPrincipal(admin, tenantId, 'integration');
  const key = yield* shell.issueFixtureProviderKey({ ...integration, issuerPrincipalId: person.principalId });
  yield* bindProviderKey(admin, integration, key.providerKeyId);
  yield* key.acknowledgeBinding;
  assert.isDefined(shell.relaySourceProviderUserId);
  assert.isTrue(shell.relaySourceProviderUserId !== shell.providerUserId);
  const marketIssuer = yield* seedPrincipal(admin, tenantId, 'human', shell.relaySourceProviderUserId);
  const marketPrincipal = yield* seedPrincipal(admin, tenantId, 'service');
  const marketKey = yield* shell.issueFixtureRelaySourceProviderKey({
    ...marketPrincipal,
    issuerPrincipalId: marketIssuer.principalId,
  });
  yield* bindProviderKey(admin, marketPrincipal, marketKey.providerKeyId);
  yield* marketKey.acknowledgeBinding;
  const [catalogUser] = shell.additionalRelaySourceProviderUsers;
  assert.isDefined(catalogUser);
  const catalogIssuer = yield* seedPrincipal(admin, tenantId, 'human', catalogUser.providerUserId);
  const catalogPrincipal = yield* seedPrincipal(admin, tenantId, 'service');
  const catalogKey = yield* shell.issueFixtureModuleProviderKey({
    ...catalogPrincipal,
    issuerPrincipalId: catalogIssuer.principalId,
    sourceAppId: catalogApp,
  });
  yield* bindProviderKey(admin, catalogPrincipal, catalogKey.providerKeyId);
  yield* catalogKey.acknowledgeBinding;
  const setupKey = yield* shell.issueFixtureSetupActorKey();
  yield* bindProviderKey(admin, person, setupKey.providerKeyId);
  yield* setupKey.acknowledgeBinding;
  return { catalogCredential: catalogKey.secret, person };
});

/** The person's own session on the Shell: reserve a Media Asset, and optionally store its bytes until `ready`. */
const mediaAssets = Effect.fn('CoreMediaHandoff.mediaAssets')(function* mediaAssets(shell: ShellFixture) {
  const session = yield* shell.fixtureHumanSession();
  const client = yield* HttpClient.HttpClient;
  const api = `${shell.baseUrl}/shell-super-app-api`;
  const headers = { cookie: Redacted.value(session.cookie), origin: session.origin };
  const reserve = Effect.fn('CoreMediaHandoff.reserve')(function* reserve(bytes: Uint8Array, name: string) {
    const body = yield* HttpBody.json({
      declaredByteSize: bytes.byteLength,
      declaredContentSha256: createHash('sha256').update(bytes).digest('hex'),
      displayFilename: `${name}.pdf`,
      ingestionSource: 'user',
      mimeType: 'application/pdf',
    });
    const reserved = yield* accepted(
      `reserve ${name}`,
      ReservationSchema,
      client.post(`${api}/core/actions/upload-asset`, {
        body,
        headers: { ...headers, 'idempotency-key': `d20-handoff-reserve-${name}` },
      }),
    );
    return reserved.mediaAssetRef;
  });
  const store = (mediaAssetId: string, bytes: Uint8Array) =>
    accepted(
      `store ${mediaAssetId}`,
      UploadedSchema,
      client.put(`${api}/core/media/assets/${mediaAssetId}/bytes`, {
        body: HttpBody.uint8Array(bytes, 'application/octet-stream'),
        headers,
      }),
    );
  return { reserve, store };
});

/** Catalog's public routes, each call under its own fresh assertion of the person. */
const catalogClient = Effect.fn('CoreMediaHandoff.catalogClient')(function* catalogClient(
  shell: ShellFixture,
  origin: string,
  compositionRevision: string,
) {
  const client = yield* HttpClient.HttpClient;
  /** The person's request, for the company they selected or, without one, for the whole tenant. */
  const send = Effect.fn('CoreMediaHandoff.catalogSend')(function* send(
    path: string,
    payload: Schema.Json,
    { idempotencyKey, legalEntityId }: { readonly idempotencyKey?: string; readonly legalEntityId?: string } = {},
  ) {
    const gateway = yield* shell.issueFixtureSetupGateway(
      legalEntityId === undefined ? { audience: catalogApp } : { audience: catalogApp, legalEntityId },
    );
    const headers = {
      authorization: `Bearer ${gateway.token}`,
      'x-correlation-id': randomUUID(),
      'x-ontos-composition-revision': compositionRevision,
    };
    return yield* client.post(`${origin}/catalog-api${path}`, {
      body: yield* HttpBody.json(payload),
      headers: idempotencyKey === undefined ? headers : { ...headers, 'idempotency-key': idempotencyKey },
    });
  });
  const post = <A, I>(
    path: string,
    schema: Schema.Codec<A, I>,
    payload: Schema.Json,
    options?: { readonly idempotencyKey?: string; readonly legalEntityId?: string },
  ) => accepted(path, schema, send(path, payload, options));
  return { post, send };
});

const available = (ref: WireRef) => ({
  assigned: ref,
  kind: 'AVAILABLE',
  revision: { resourceRef: ref, revision: 1 },
});
const without = (ref: WireRef, kind: string) => ({ assigned: ref, kind, revision: null });

/** What Catalog answered for one target, entry by entry: the kind, the revision and whether it is the assigned file. */
const observeCurrent = (
  ctx: Parameters<typeof observeOutcome>[0],
  label: string,
  expected: readonly ReturnType<typeof available | typeof without>[],
  { assignments, target }: typeof CurrentAnswerSchema.Type & { readonly target: WireRef },
) => {
  const observed = assignments.map(({ assignment, current, kind }) => ({
    assigned: assignment.resourceRef,
    kind,
    revision: current ?? null,
  }));
  observeOutcomes(
    ctx,
    `${label}, assigned to requested target`,
    expected.map(() => true),
    assignments.map(({ assignment }) => isDeepStrictEqual(assignment.target, target)),
  );
  observeOutcomes(
    ctx,
    `${label}, kind`,
    expected.map(({ kind }) => kind),
    observed.map(({ kind }) => kind),
  );
  observeOutcomes(
    ctx,
    `${label}, revision`,
    expected.map(({ revision }) => revision?.revision ?? 'none'),
    observed.map(({ revision }) => revision?.revision ?? 'none'),
  );
  observeOutcomes(
    ctx,
    `${label}, names the assigned file`,
    expected.map(() => true),
    observed.map(
      (entry, index) =>
        isDeepStrictEqual(entry.assigned, expected[index]?.assigned) &&
        (entry.revision === null || isDeepStrictEqual(entry.revision.resourceRef, entry.assigned)),
    ),
  );
  expect(observed).toEqual(expected);
};

/**
 * The object store as the Shell reaches it: through a relay that can cut one object's requests. `replace` overwrites the
 * stored bytes of an asset at the emulator itself, with an adapter that does not ask for create-only writes.
 */
const relayedStore = Effect.fn('CoreMediaHandoff.relayedStore')(function* relayedStore(tenantId: string) {
  const settings = yield* Config.all({
    CORE_MEDIA_S3_ACCESS_KEY_ID: Config.String('CORE_MEDIA_S3_ACCESS_KEY_ID'),
    CORE_MEDIA_S3_ADDRESSING_STYLE: Config.String('CORE_MEDIA_S3_ADDRESSING_STYLE'),
    CORE_MEDIA_S3_BUCKET: Config.String('CORE_MEDIA_S3_BUCKET'),
    CORE_MEDIA_S3_ENDPOINT: Config.String('CORE_MEDIA_S3_ENDPOINT'),
    CORE_MEDIA_S3_REGION: Config.String('CORE_MEDIA_S3_REGION'),
    CORE_MEDIA_S3_SECRET_ACCESS_KEY: Config.String('CORE_MEDIA_S3_SECRET_ACCESS_KEY'),
  });
  const direct = yield* parseS3ObjectStorageConfig({ ...settings, CORE_MEDIA_S3_CONDITIONAL_CREATE: 'unsupported' });
  // It refuses an upstream that is not on loopback, before anything is written.
  const relay = yield* startS3FaultProxy(direct.endpoint);
  const storage = yield* makeS3ObjectStorage(direct);
  const keyOf = (mediaAssetId: string) => deriveMediaStorageKey({ mediaAssetId, tenantId });
  return {
    keyOf,
    relay,
    replace: (mediaAssetId: string, bytes: Uint8Array) =>
      storage.put({
        body: Stream.make(bytes),
        contentType: 'application/octet-stream',
        key: keyOf(mediaAssetId),
      }),
  };
});

/** The Shell child inherits this process's settings, so the store it is configured with is stubbed around its start. */
const withShellStore = <A, FailureError, Services>(
  endpoint: URL,
  start: Effect.Effect<A, FailureError, Services>,
): Effect.Effect<A, FailureError, Services> =>
  Effect.acquireUseRelease(
    Effect.sync(() => rstest.stubEnv('CORE_MEDIA_S3_ENDPOINT', endpoint.origin)),
    () => start,
    () => Effect.sync(() => rstest.unstubAllEnvs()),
  );

it.live(
  "D20 handoff: Catalog's own document Current read is answered by Core through the real Shell receiver (CONTROLLED FAULT INJECTION: gateway relay, store relay, out-of-band replacement)",
  (ctx) =>
    Effect.scoped(
      Effect.gen(function* realCatalogHandoff() {
        const emulator = yield* Config.option(Config.String('CORE_MEDIA_S3_ENDPOINT'));
        if (Option.isNone(emulator)) {
          const required = yield* Config.option(Config.String('D20_E2E_REQUIRED'));
          assert.isFalse(Option.contains(required, '1'), 'D20_E2E_REQUIRED is set but there is no S3 emulator');
          // BLOCKED, not passed: the run is not configured with an object-store emulator.
          return yield* Effect.sync(() => ctx.skip());
        }
        const tenantId = randomUUID();
        const store = yield* relayedStore(tenantId);
        const [catalogPort, relayPort] = yield* nativePortList(2);
        assert.isDefined(catalogPort);
        assert.isDefined(relayPort);
        const catalogOrigin = `http://127.0.0.1:${catalogPort}`;
        const { catalog, snapshot } = yield* publishedComposition(`${catalogOrigin}/`);
        const database = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: 'implementation-1096-registered-workload-gateway',
        });
        const admin = yield* PgClient.make({ url: Redacted.make(database.connections.admin.connectionString) });
        const shell = yield* withShellStore(
          store.relay.origin,
          makeApiKeyGatewayNativeFixture({
            additionalRelaySources: [{ sourceAppId: catalogApp }],
            ownedDatabase: database,
            productionGate: true,
            relaySource: { sourceAppId: marketApp },
            snapshotJson: yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
              snapshot,
            ),
          }),
        );
        const gateway = yield* startCoreMediaGatewayRelay({ port: relayPort, shellOrigin: shell.baseUrl });

        const legalEntityId = randomUUID();
        const otherLegalEntityId = randomUUID();
        const slug = `d20-handoff-${tenantId}`;
        yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale) values(${tenantId},'D20 handoff fixture',${slug},'active','en')`;
        yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status) values(${legalEntityId},${tenantId},'D20 handoff company','CZ','D20-HANDOFF','active')`;
        yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status) values(${otherLegalEntityId},${tenantId},'D20 handoff other company','CZ','D20-HANDOFF-OTHER','active')`;
        for (const moduleKey of [...snapshot.composition.modules.map(({ moduleId }) => moduleId), 'core.media']) {
          yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},${moduleKey},'active')`;
        }
        const { catalogCredential, person } = yield* enrolIdentities(admin, shell, tenantId);
        // The modules are active, so the tenant's staff corpus is provisioned as an activation leaves it.
        yield* provisionFixtureStaffSearch({
          adminConnectionString: Redacted.make(database.connections.admin.connectionString),
          principalId: person.principalId,
          snapshot,
          tenantId,
        });
        const spiceDb = yield* liveFixtureSpiceDb(
          yield* Config.all({
            SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
            SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
            SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
          }),
        );
        const grant = (keys: readonly string[]) =>
          grantTestTenantRoleAccess({
            adminConnectionString: Redacted.make(database.connections.admin.connectionString),
            holders: [{ capabilityKeys: keys, principalId: person.principalId }],
            legalEntityIds: [legalEntityId, otherLegalEntityId],
            spiceDb,
            tenantId,
          });
        yield* grant(capabilityKeys);

        const owner = yield* startProductOwner({
          artifacts: yield* buildProductOwner(catalog),
          contract: catalog,
          environment: {
            APP_ENV_PATH: '/dev/null',
            // Catalog holds no object store: it can only learn about a stored file by asking Core.
            CORE_MEDIA_S3_ACCESS_KEY_ID: '',
            CORE_MEDIA_S3_BUCKET: '',
            CORE_MEDIA_S3_ENDPOINT: '',
            CORE_MEDIA_S3_SECRET_ACCESS_KEY: '',
            DATABASE_ADMIN_URL: database.connections.admin.connectionString,
            DATABASE_URL: database.connections.runtime.connectionString,
            ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
            ONTOS_C14_TRACE_PROBLEMS: 'true',
            ONTOS_GATEWAY_ISSUER: shell.issuer,
            ONTOS_GATEWAY_MODULE_API_KEY: Redacted.value(catalogCredential),
            ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
            ONTOS_SHELL_GATEWAY_BASE_URL: `${gateway.origin}/shell-super-app-api`,
          },
          port: catalogPort,
          prefix: '/catalog-api',
        });

        // Two real assets in Core: one stored until `ready`, one only reserved. The third id was never issued.
        const media = yield* mediaAssets(shell);
        const readyBytes = new TextEncoder().encode('D20 handoff: the confirmed document');
        const pendingBytes = new TextEncoder().encode('D20 handoff: the not yet confirmed document');
        const ready = yield* media.reserve(readyBytes, 'ready');
        yield* media.store(ready.resourceId, readyBytes);
        const pending = yield* media.reserve(pendingBytes, 'pending');
        const unknown = { ...ready, resourceId: randomUUID() };

        const catalogApi = yield* catalogClient(shell, catalogOrigin, snapshot.composition.revision);
        const createProduct = (name: string) =>
          catalogApi.post(
            '/catalog/actions/create-product',
            CreatedProductSchema,
            { name },
            {
              idempotencyKey: name.replaceAll(' ', '-'),
            },
          );
        const created = yield* createProduct('D20 handoff product');
        const { productRef } = created.product;
        const variantRef = {
          moduleId: catalogModule,
          resourceId: created.variantId,
          resourceType: 'commerce.catalog.variant',
          tenantId,
        };
        const assign = (
          subjectRef: WireRef,
          resourceRef: WireRef,
          order: number,
          { assignmentId = randomUUID(), expectedSetRevision = order - 1 } = {},
        ) =>
          catalogApi.post(
            '/catalog/actions/assign-catalog-media',
            AssignedSchema,
            {
              assignmentId,
              evidenceRefs: [],
              expectedSetRevision,
              order,
              purpose: `document ${order}`,
              reason: 'D20 handoff assignment',
              resourceKind: 'DOCUMENT',
              resourceRef,
              subjectRef,
            },
            { idempotencyKey: `d20-handoff-assign-${assignmentId}` },
          );
        const remove = (subjectRef: WireRef, assignmentId: string, expectedSetRevision: number) =>
          catalogApi.post(
            '/catalog/actions/remove-catalog-media',
            AssignedSchema,
            {
              assignmentId,
              evidenceRefs: [],
              expectedSetRevision,
              reason: 'D20 handoff replacement',
              subjectRef,
            },
            { idempotencyKey: `d20-handoff-remove-${assignmentId}` },
          );
        const current = (target: WireRef, selectedCompany?: string) =>
          catalogApi.post(currentPath, CurrentAnswerSchema, { target }, inCompany(selectedCompany)).pipe(
            Effect.map((answer) => ({ ...answer, target })),
            Effect.catchTag('HandoffStepRefused', (refused) =>
              owner.diagnostic.pipe(
                Effect.flatMap((diagnostic) =>
                  Effect.fail(new HandoffStepRefused({ message: `${refused.message}\n${diagnostic}` })),
                ),
              ),
            ),
          );
        const delegated = shell.gatewayDiagnostics().pipe(Effect.map((outcomes) => outcomes.length));
        const readProduct = Effect.fn('CoreMediaHandoff.readProduct')(function* readProduct(
          label: string,
          expected: readonly number[],
        ) {
          const before = yield* delegated;
          const { statuses, value } = yield* gateway.during(undefined, current(productRef));
          const issued = (yield* shell.gatewayDiagnostics()).slice(before);
          observeOutcomes(
            ctx,
            `${label}, delegation`,
            expected.map(() => 200),
            issued.map(({ status }) => status),
          );
          expect(issued).toEqual(expected.map(() => ({ problem: 'success', status: 200 })));
          observeOutcomes(ctx, `${label}, Core Current`, expected, statuses);
          return value;
        });
        // Nothing is assigned yet: Catalog has no reason to ask Core.
        observeCurrent(ctx, 'product with no assignment', [], yield* readProduct('empty set', []));

        const originalAssignmentId = randomUUID();
        yield* assign(productRef, ready, 1, { assignmentId: originalAssignmentId });
        yield* assign(productRef, pending, 2);
        yield* assign(productRef, unknown, 3);
        yield* assign(variantRef, pending, 1);

        // The person may read Catalog's assignments but not ask Core for Current: every file is forbidden, none absent.
        observeCurrent(
          ctx,
          'product without the Current right',
          [without(ready, 'FORBIDDEN'), without(pending, 'FORBIDDEN'), without(unknown, 'FORBIDDEN')],
          yield* readProduct('before Current grant', [403]),
        );
        yield* grant([currentCapabilityKey]);

        const delegatedBefore = yield* delegated;

        observeCurrent(
          ctx,
          'product before storage',
          [available(ready), without(pending, 'CURRENT_UNVERIFIED'), without(unknown, 'ABSENT')],
          yield* readProduct('after Current grant', [200]),
        );
        observeCurrent(
          ctx,
          'variant before storage',
          [without(pending, 'CURRENT_UNVERIFIED')],
          yield* current(variantRef),
        );

        // Only Core's own state changes: the same Catalog assignments now answer AVAILABLE.
        yield* media.store(pending.resourceId, pendingBytes);
        observeCurrent(ctx, 'variant after storage', [available(pending)], yield* current(variantRef));
        const stored = [available(ready), available(pending), without(unknown, 'ABSENT')];
        observeCurrent(ctx, 'product after storage', stored, yield* current(productRef));

        // Storing another file changes no assignment: the Product stays on what it was given (#1446 D.15).
        const replacementBytes = new TextEncoder().encode('D20 handoff: the replacement document');
        const replacement = yield* media.reserve(replacementBytes, 'replacement');
        yield* media.store(replacement.resourceId, replacementBytes);
        observeCurrent(ctx, 'product after storing another file', stored, yield* current(productRef));

        // Each read made Catalog fetch its own delegated credential from the Shell: nothing was answered locally.
        const outcomes = yield* shell.gatewayDiagnostics();
        const delegations = outcomes.slice(delegatedBefore);
        observeOutcomes(
          ctx,
          'delegated credential status',
          Array.from({ length: 5 }, () => 200),
          delegations.map(({ status }) => status),
        );
        expect(delegations).toEqual(Array.from({ length: 5 }, () => ({ problem: 'success', status: 200 })));

        // Replacing is Catalog's own explicit choice: remove the old assignment, then assign the new file.
        const removed = yield* remove(productRef, originalAssignmentId, 3);
        yield* assign(productRef, replacement, 1, { expectedSetRevision: removed.setRevision });
        observeCurrent(
          ctx,
          'product after the explicit replacement',
          [available(replacement), available(pending), without(unknown, 'ABSENT')],
          yield* current(productRef),
        );

        // The history still says which file the removed assignment named, and Core still holds that file.
        const history = yield* admin`select owner_resource_id::text as resource, state
          from catalog.catalog_media_assignment_revisions
          where tenant_id = ${tenantId} and assignment_id = ${originalAssignmentId}
          order by revision`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(AssignmentHistorySchema)));
        observeOutcomes(
          ctx,
          'history state of the removed assignment',
          ['ACTIVE', 'REMOVED'],
          history.map(({ state }) => state),
        );
        observeOutcome(
          ctx,
          'history still names the first file',
          true,
          history.every(({ resource }) => resource === ready.resourceId),
        );
        expect(history).toEqual([
          { resource: ready.resourceId, state: 'ACTIVE' },
          { resource: ready.resourceId, state: 'REMOVED' },
        ]);
        observeCurrent(ctx, 'variant after the replacement', [available(pending)], yield* current(variantRef));
        const kept = yield* admin`select processing_status as status from core.media_assets
          where tenant_id = ${tenantId} and media_asset_id = ${ready.resourceId}`;
        observeOutcomes(
          ctx,
          'replaced file in Core',
          ['ready'],
          kept.map((row) => String(row['status'])),
        );

        // A second Product for the other companies and the faults: one company-less file and one of the other company.
        const foreignBytes = new TextEncoder().encode('D20 handoff: the document of the other company');
        const foreign = yield* media.reserve(foreignBytes, 'other-company');
        yield* media.store(foreign.resourceId, foreignBytes);
        yield* admin`update core.media_assets set legal_entity_id = ${otherLegalEntityId}
          where tenant_id = ${tenantId} and media_asset_id = ${foreign.resourceId}`;
        const second = yield* createProduct('D20 handoff second product');
        const secondRef = second.product.productRef;
        yield* assign(secondRef, pending, 1);
        const foreignAssignmentId = randomUUID();
        yield* assign(secondRef, foreign, 2, { assignmentId: foreignAssignmentId });
        const both = [available(pending), available(foreign)];

        // The selected company narrows what Core answers: another company's file looks like one that never existed.
        observeCurrent(ctx, 'no company selected', both, yield* current(secondRef));
        observeCurrent(
          ctx,
          'the first company selected',
          [available(pending), without(foreign, 'ABSENT')],
          yield* current(secondRef, legalEntityId),
        );
        observeCurrent(ctx, 'the other company selected', both, yield* current(secondRef, otherLegalEntityId));

        // CONTROLLED FAULT INJECTION between Catalog and the Shell. Each fault must have hit exactly one Current call.
        const underFault = Effect.fn('CoreMediaHandoff.underFault')(function* underFault<A, FailureError, Services>(
          label: string,
          fault: CurrentFault,
          read: Effect.Effect<A, FailureError, Services>,
        ) {
          const { injected, originals, statuses, value } = yield* gateway.during(fault, read);
          observeOutcomes(ctx, `${label}, Core Current`, fault.kind === 'outage' ? [] : [200], statuses);
          if (fault.kind !== 'outage') {
            const entries = both.map(({ assigned, kind, revision }) => ({
              current: revision,
              kind,
              resourceRef: assigned,
            }));
            observeOutcome(ctx, `${label}, both original entries`, true, isDeepStrictEqual(originals, [entries]));
          }
          observeOutcomes(ctx, `${label}, injected fault`, [fault.kind], injected);
          return value;
        });
        /** The read is refused as a whole: Catalog's own retryable 503, and no file in the answer. */
        const observeRefused = Effect.fn('CoreMediaHandoff.observeRefused')(function* observeRefused(
          label: string,
          fault: CurrentFault,
        ) {
          const refused = yield* underFault(
            label,
            fault,
            Effect.gen(function* refusedRead() {
              const response = yield* catalogApi.send(currentPath, { target: secondRef });
              return { body: yield* response.text, status: response.status };
            }),
          );
          observeOutcome(ctx, `${label}, status`, 503, refused.status);
          const problem = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RefusalSchema))(refused.body);
          observeOutcome(ctx, `${label}, problem`, 'CatalogDocumentCurrentUnavailableProblem', problem._tag);
          observeOutcome(ctx, `${label}, retryable`, true, problem.retryable);
          observeOutcome(
            ctx,
            `${label}, names a file`,
            false,
            [ready, pending, replacement, foreign].some(({ resourceId }) => refused.body.includes(resourceId)),
          );
        });

        yield* observeRefused('Core unreachable', { kind: 'outage' });
        observeCurrent(ctx, 'after the outage', both, yield* current(secondRef));
        yield* observeRefused('one entry missing', { change: (entries) => entries.slice(0, 1), kind: 'change_answer' });
        // Keep the wire answer internally consistent, but substitute a different asset or the same id in another tenant.
        for (const [label, change] of [
          ['one entry of another file', { resourceId: ready.resourceId }],
          ['same id in another tenant', { tenantId: randomUUID() }],
        ] as const) {
          const answer = yield* underFault(
            label,
            {
              change: ([first, secondEntry]) => {
                assert.isDefined(first);
                assert.isDefined(secondEntry);
                const other = { ...secondEntry.resourceRef, ...change };
                return [
                  first,
                  { current: { resourceRef: other, revision: 1 }, kind: 'AVAILABLE' as const, resourceRef: other },
                ];
              },
              kind: 'change_answer',
            },
            current(secondRef),
          );
          observeCurrent(ctx, label, [available(pending), without(foreign, 'RESOURCE_MISMATCH')], answer);
        }

        // Catalog's own Action removes the second file after Core answered and before Catalog has the answer. That answer
        // still covers the file that is left, so only Catalog's check of the set revision can refuse the read.
        yield* observeRefused('set changed during the read', {
          kind: 'before_delivery',
          run: remove(secondRef, foreignAssignmentId, 2).pipe(Effect.orDie, Effect.asVoid),
        });
        const fresh = yield* current(secondRef);
        observeOutcome(ctx, 'after the changed set, set revision', 3, fresh.setRevision);
        observeCurrent(ctx, 'after the changed set', [available(pending)], fresh);
        yield* assign(secondRef, foreign, 2, { expectedSetRevision: 3 });

        // CONTROLLED FAULT INJECTION at the store: one object's stat is cut, then another object is overwritten.
        store.relay.setRules([
          { fault: { kind: 'reset-before' }, method: 'HEAD', pathIncludes: store.keyOf(foreign.resourceId), times: 50 },
        ]);
        const cut = yield* current(secondRef);
        store.relay.setRules([]);
        observeOutcome(
          ctx,
          'store cut for one file, injected',
          true,
          store.relay.injected().some(({ fault, method }) => fault === 'reset-before' && method === 'HEAD'),
        );
        observeCurrent(ctx, 'store cut for one file', [available(pending), without(foreign, 'UNAVAILABLE')], cut);
        observeCurrent(ctx, 'after the store cut', both, yield* current(secondRef));
        yield* store.replace(foreign.resourceId, foreignBytes.toReversed());
        observeCurrent(
          ctx,
          'stored content replaced',
          [available(pending), without(foreign, 'CURRENT_UNVERIFIED')],
          yield* current(secondRef),
        );
        return yield* Effect.void;
      }),
    ).pipe(Effect.provide(services)),
  { timeout: 600_000 },
);
