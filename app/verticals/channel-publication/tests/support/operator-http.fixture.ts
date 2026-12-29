import { generateKeyPairSync, hash, randomUUID, sign } from 'node:crypto';

import {
  applicationCompositionContentRevision,
  DATABASE_POOLS,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
  lockApplicationCompositionPublication,
  ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY,
  OntosModuleDeploymentContractSchema,
  publishApplicationCompositionAuthority,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import type { ApplicationComposition, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { installOperationalScope, makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { NodeHttpServer } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, FileSystem, Layer, Redacted, Schema } from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { Reactivity } from 'effect/reactivity';
import { rs } from 'effect-rstest';

import { RecordKeySchema, TenantIdSchema } from '../../../../packages/core-runtime/src/access/ids.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  insertAssignment,
  insertRoleWithCells,
  tenantScopeIdOf,
} from '../../../../packages/core-runtime/tests/support/access-scenarios/scenario.ts';
import {
  layerTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { makeChannelPublicationApiRuntime } from '../../api/index.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { scopeFor } from './lifecycle-world.fixture.ts';

/*
 * The production assembly of Channel Publication behind its HTTP routes, over this environment's PostgreSQL and SpiceDB,
 * with Current access written by Core's own writers. The only substitute is the test gateway key; every owner port stays
 * unbound exactly as in production.
 */

const ORIGIN = 'http://channel-publication.operator-http.test';
const ISSUER = 'https://shell.channel-publication-operator-http.test';
const KEY_ID = 'channel-publication-operator-http';
const MODULE_KEY = 'commerce.channel-publication';

const READ_CAPABILITIES = [
  'list-targets',
  'target-detail',
  'status-summary',
  'problem-groups',
  'item-explanation',
  'operation-outcome',
].map((name) => `${MODULE_KEY}.${name}.read`);

const OPERATOR_CAPABILITIES = [
  'target.create',
  'target.recover',
  'feed.activate',
  'feed.deactivate',
  'manual-refresh.request',
  'refresh-interval.set',
  'category-mapping.set',
  'offer-override.set',
  'exclusion.change',
  'configuration.update',
  'registration-release.attest',
].map((name) => `${MODULE_KEY}.${name}`);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const base64url = (value: string) => Buffer.from(value).toString('base64url');
const ContractDocumentSchema = Schema.fromJsonString(OntosModuleDeploymentContractSchema);
const digest = (value: string) => hash('sha256', value, 'hex');

/** The Core database as the administrator role, the owner of composition publication in native suites. */
class AdministratorCore extends Context.Service<AdministratorCore, TestDatabaseFromClient<typeof coreRelations>>()(
  '@app/channel-publication/tests/support/AdministratorCore',
) {}

/** The deployment contract this package's `test:integration` script generates, published as the active composition. */
const publishComposition = Effect.fnUntraced(function* publishComposition() {
  const base = yield* makeApplicationCompositionSnapshotFixture([], ultramodernDeliveryUnit.buildMarker);
  const filesystem = yield* FileSystem.FileSystem;
  const generated = yield* Schema.decodeUnknownEffect(ContractDocumentSchema)(
    yield* filesystem.readFileString(
      new URL('../../dist/public/.well-known/ontos-module-manifest.json', import.meta.url).pathname,
    ),
  );
  const contract = {
    ...generated,
    deployment: { ...generated.deployment, buildMarker: ultramodernDeliveryUnit.buildMarker },
  };
  const document = yield* Schema.encodeEffect(ContractDocumentSchema)(contract);
  const origin = `https://${contract.deployment.appId}.native-tests.example`;
  const owner = {
    allowedContributions: [],
    backend: { baseUrl: `${origin}/`, transport: 'node-http' },
    contract: { sha256: digest(document), url: `${origin}/.well-known/ontos-module-manifest.json` },
    contractDocument: document,
    dependencies: [],
    deployment: contract.deployment,
    federation: { execution: 'server' },
    moduleId: contract.manifest.module.id,
    publicContract: { id: contract.manifest.module.id, sha256: digest(document), version: contract.schemaVersion },
    requiredCoreCapabilities: contract.manifest.requirements?.coreCapabilities ?? [],
    requiredShellAbi: base.composition.shell.contributionAbi,
    sharedSingletons: [],
  } satisfies ApplicationComposition['modules'][number];
  const shell = { ...base.composition.shell, coreCapabilities: [ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY] };
  const input = { ...base.composition, modules: [...base.composition.modules, owner], shell };
  const composition = { ...input, revision: yield* applicationCompositionContentRevision(input) };
  const { admin } = yield* testDatabaseClients;
  const core = Context.get(
    yield* Layer.build(layerTestDatabaseFromClient(AdministratorCore, admin, coreRelations)),
    AdministratorCore,
  );
  const snapshot = yield* core.transaction(
    Effect.fnUntraced(function* publishUnderLock(transaction) {
      yield* lockApplicationCompositionPublication(transaction);
      // Read under the lock: test files share one database, and published freshness must never regress.
      const current = yield* makeApplicationCompositionSnapshotFixture([], ultramodernDeliveryUnit.buildMarker);
      const validated = yield* validateActiveApplicationCompositionSnapshot({
        composition,
        observedAt: current.observedAt,
        validUntil: current.validUntil,
      });
      yield* publishApplicationCompositionAuthority(transaction, validated);
      return validated;
    }),
  );
  const served = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    snapshot,
  );
  return { document: served, revision: snapshot.composition.revision };
});

const serveComposition = Effect.fnUntraced(function* serveComposition(document: string) {
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* server.serve(
    HttpServerRequest.HttpServerRequest.use((request) =>
      Effect.succeed(
        request.url === '/active'
          ? HttpServerResponse.text(document, {
              contentType: 'application/json',
              headers: { 'cache-control': 'no-store' },
            })
          : HttpServerResponse.empty({ status: 404 }),
      ),
    ),
  );
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('The composition source must bind one loopback TCP server');
  }
  return `http://127.0.0.1:${server.address.port}/active`;
});

export interface Caller {
  readonly authBindingId: string;
  readonly authContextRef: string;
  readonly authMethod: string;
  /** The company the caller has selected, when the request carries one. */
  readonly legalEntityId?: string;
  readonly principalId: string;
  readonly tenantId: string;
}

export const mountChannelPublication = Effect.fnUntraced(function* mountChannelPublication(
  makeRuntime: typeof makeChannelPublicationApiRuntime,
) {
  const { document, revision } = yield* publishComposition();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const access = yield* environmentTestAccessTarget;
  yield* Effect.addFinalizer(() => Effect.sync(() => rs.unstubAllEnvs()));
  rs.stubEnv('ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL', yield* serveComposition(document));
  rs.stubEnv('ONTOS_GATEWAY_ISSUER', ISSUER);
  rs.stubEnv(
    'ONTOS_GATEWAY_PUBLIC_JWKS',
    encodeJson({ keys: [{ ...publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid: KEY_ID, use: 'sig' }] }),
  );
  const acquireRuntime = Effect.acquireRelease(
    Effect.sync(() => makeRuntime().createHandler()),
    (handler) => Effect.promise(async () => await handler.dispose()).pipe(Effect.orDie),
  );
  const runtime = yield* acquireRuntime;
  const administrator = Context.get(
    yield* Layer.build(
      PgClient.layer({ url: Redacted.make(connections.admin.connectionString) }).pipe(Layer.provide(Reactivity.layer)),
    ),
    PgClient.PgClient,
  );
  const core = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);

  /**
   * A Tenant with the module active and three Principals: every operator capability, the Reads only, and `denied`,
   * which holds exactly the capabilities a test names for it and by default none. A capability named in `proposeOnly`
   * is held by `denied` in every mode but running it.
   */
  const newTenantGranting = Effect.fnUntraced(function* newTenantGranting(
    narrow: readonly string[],
    proposeOnly: readonly string[] = [],
  ) {
    const fixture = yield* Effect.acquireRelease(
      makeLiveOperationFixture({
        adminConnectionString: Redacted.make(connections.admin.connectionString),
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        compositionRevision: revision,
        moduleKeys: [MODULE_KEY],
        runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
      }),
      (value) => value.close().pipe(Effect.orDie),
    );
    yield* grantTestTenantRoleAccess({
      ...access,
      holders: [
        {
          capabilityKeys: [...OPERATOR_CAPABILITIES, ...READ_CAPABILITIES],
          principalId: fixture.manager.principalId,
        },
        { capabilityKeys: READ_CAPABILITIES, principalId: fixture.reader.principalId },
        ...(narrow.length === 0 && proposeOnly.length === 0
          ? []
          : [
              {
                capabilityKeys: [...narrow, ...proposeOnly],
                principalId: fixture.denied.principalId,
                withoutRun: proposeOnly,
              },
            ]),
      ],
      legalEntityIds: [fixture.legalEntityId],
      tenantId: fixture.tenantId,
    });
    const { denied, legalEntityId, manager, reader, tenantId } = fixture;
    return { denied, legalEntityId, manager, reader, tenantId };
  }, Effect.orDie);

  /**
   * Gives a Principal the capabilities on the named targets only, written as the access-admin API stores a restricted
   * role. A later role change of the Tenant projects it, so one that grants nothing about targets is made at once.
   */
  const restrictToTargets = Effect.fnUntraced(function* restrictToTargets(input: {
    readonly capabilityKeys: readonly [string, ...string[]];
    readonly legalEntityId: string;
    readonly principalId: string;
    readonly targetIds: readonly [string, ...string[]];
    readonly tenantId: string;
  }) {
    const tenantId = TenantIdSchema.make(input.tenantId);
    const scopeId = yield* tenantScopeIdOf(administrator, tenantId);
    const [catalog] = yield* administrator<{ readonly catalog_snapshot_id: string }>`
      select catalog_snapshot_id from core.access_role_revisions where tenant_id = ${input.tenantId} limit 1`;
    const [roleId, roleRevisionId, incarnationId] = [randomUUID(), randomUUID(), randomUUID()];
    const [first, ...others] = input.targetIds;
    yield* insertRoleWithCells(administrator, tenantId, {
      capabilityKeys: input.capabilityKeys,
      catalogSnapshotId: catalog?.catalog_snapshot_id ?? '',
      createdBy: input.principalId,
      roleId,
      roleRevisionId,
      scopeId,
      selector: {
        _tag: 'targets',
        recordKeys: [RecordKeySchema.make(first), ...others.map((key) => RecordKeySchema.make(key))],
      },
    });
    yield* insertAssignment(administrator, tenantId, {
      assignedBy: input.principalId,
      incarnationId,
      principalId: input.principalId,
      roleId,
      roleRevisionId,
      scopeId,
    });
    yield* grantTestTenantRoleAccess({
      ...access,
      holders: [{ capabilityKeys: [`${MODULE_KEY}.target.create`], principalId: input.principalId }],
      legalEntityIds: [input.legalEntityId],
      tenantId: input.tenantId,
    });
  }, Effect.orDie);

  /** A fresh single-use assertion for exactly this Principal, then one request under it. */
  const send = Effect.fnUntraced(function* send(
    assembly: typeof runtime,
    caller: Caller,
    path: string,
    body: Schema.Json,
    idempotencyKey: string | null,
  ) {
    const issuedAt = Math.floor((yield* DateTime.nowAsDate).getTime() / 1000);
    const { authBindingId, authContextRef, authMethod, legalEntityId, principalId, tenantId } = caller;
    const signed = [
      { alg: 'EdDSA', kid: KEY_ID, typ: 'JWT' },
      {
        aud: 'channel-publication',
        compositionRevision: revision,
        exp: issuedAt + GATEWAY_ASSERTION_TTL_SECONDS,
        iat: issuedAt,
        iss: ISSUER,
        jti: randomUUID(),
        principal: {
          authBindingId,
          authContextRef,
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          authMethod,
          principalId,
          // Left out of the encoded claims when the caller selected no company.
          legalEntityId,
          tenantId,
        },
        sub: principalId,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
      },
    ]
      .map((part) => base64url(encodeJson(part)))
      .join('.');
    const headers = new Headers({
      authorization: `Bearer ${signed}.${sign(null, Buffer.from(signed), privateKey).toString('base64url')}`,
      'content-type': 'application/json',
      origin: ORIGIN,
      'x-correlation-id': `channel-publication-operator-http-${randomUUID()}`,
    });
    if (idempotencyKey !== null) {
      headers.set('idempotency-key', idempotencyKey);
    }
    const response = yield* Effect.promise(
      async () =>
        await assembly.handler(new Request(`${ORIGIN}${path}`, { body: encodeJson(body), headers, method: 'POST' })),
    );
    const text = yield* Effect.promise(async () => await response.text());
    const decoded = text === '' ? null : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(text);
    return { body: decoded, status: response.status, text };
  });

  const postTo =
    (assembly: typeof runtime) =>
    (caller: Caller, action: string, body: Schema.Json, idempotencyKey: string = randomUUID()) =>
      send(assembly, caller, `/channel-publication/actions/${action}`, body, idempotencyKey).pipe(Effect.orDie);
  const readFrom = (assembly: typeof runtime) => (caller: Caller, name: string, body: Schema.Json) =>
    send(assembly, caller, `/reads/${name}`, body, null).pipe(Effect.orDie);

  return {
    administrator,
    /** The web handler of the composed routes, for what a test sends without an assertion. */
    handler: runtime.handler,
    /** The revision of the composition published and served for this mount. */
    compositionRevision: revision,
    /** One transaction of a Tenant over the same database, to set up what only a bound owner could. */
    inTenant: <Value, Failure, Requirements>(
      tenantId: string,
      program: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
    ) =>
      core.executor.transaction(
        Effect.fn('OperatorHttp.inTenant')(function* inTenantTransaction(raw) {
          return yield* program(
            yield* installOperationalScope(raw, yield* scopeFor(tenantId), defineDatabaseIdentityEnrollment([])),
          );
        }),
      ),
    newTenant: newTenantGranting([]),
    newTenantGranting,
    post: postTo(runtime),
    read: readFrom(runtime),
    restrictToTargets,
    setModuleState: (tenantId: string, state: string) =>
      administrator`update core.tenant_module_states set state = ${state}
        where tenant_id = ${tenantId} and module_key = ${MODULE_KEY}`.pipe(Effect.asVoid, Effect.orDie),
    /**
     * A second assembly of the same routes whose authorization service is out of reach: nothing listens at the address
     * it is configured with. Ask the first one something before this, so it keeps the address that answers.
     */
    withoutAuthorization: Effect.gen(function* cutAuthorization() {
      rs.stubEnv('SPICEDB_ENDPOINT', '127.0.0.1:1');
      const cut = yield* acquireRuntime;
      return { post: postTo(cut), read: readFrom(cut) };
    }),
  };
});
