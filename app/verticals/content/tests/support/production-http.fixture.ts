import {
  DatabaseIdentityEnrollmentContext,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { CoreDatabase, DATABASE_POOLS, makeCoreDatabase } from '@app/core-runtime/db/client';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import {
  DELEGATED_GATEWAY_ASSERTION_VERSION,
  EXTERNAL_GATEWAY_ASSERTION_VERSION,
  GATEWAY_ASSERTION_TTL_SECONDS,
} from '@app/shared-contracts';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { ConfigProvider, Context, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import type { Scope } from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { Reactivity } from 'effect/reactivity';
import { expect } from 'effect-rstest';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

import { PrincipalIdSchema, TenantIdSchema } from '../../../../packages/core-runtime/src/access/ids.ts';
import { AccessWorkloadBindingStoreLive } from '../../../../packages/core-runtime/src/access/workloads/binding-store.ts';
import {
  AccessWorkloadBindingIdSchema,
  AccessWorkloadBindingStore,
} from '../../../../packages/core-runtime/src/access/workloads/store.ts';
import { WorkloadKeySchema } from '../../../../packages/core-runtime/src/authorization/access-declaration.ts';
import { loadSpiceDbConfig } from '../../../../packages/core-runtime/src/permissions/config.ts';
import type { makeContentApiRuntime } from '../../api/index.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { STOREFRONT_EDGE, STOREFRONT_EDGE_BUILD, publishComposition } from './production-composition.fixture.ts';
import { provisionContentStaffCorpus } from './staff-corpus.fixture.ts';

const ORIGIN = 'http://content.production-http.test';
const ISSUER = 'https://shell.content-production-http.test';
const KEY_ID = 'content-production-http';
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const base64url = (value: string) => Buffer.from(value).toString('base64url');
export const nativeServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

export interface Principal {
  readonly authBindingId: string;
  readonly authContextRef: string;
  readonly authMethod: string;
  /** The company the assertion selects; absent for none, as every Content operation but the media read requires. */
  readonly legalEntityId?: string;
  readonly principalId: string;
  /**
   * The module that relays this principal, as Shell names it in the `act` claim of a delegated assertion: the
   * principal is then the subject of a module call, never the caller. Absent for a call of its own.
   */
  readonly relayedBy?: string;
  readonly tenantId: string;
  /** The Storefront Shell verified the client for, as only a verified gateway assertion can name one. */
  readonly trustedStorefrontId?: string;
  /** Which Registry registration of that application id the client is bound to. */
  readonly trustedStorefrontResourceId?: string;
}

/** The storefront client as a storefront backend meets it: relayed by the edge, never calling with its own key. */
export const relayedClient = <Client extends object>(client: Client): Client & Pick<Principal, 'relayedBy'> => ({
  ...client,
  relayedBy: STOREFRONT_EDGE,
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

/** Configuration a suite adds to the assembly, such as where its stand-in gateway listens. */
export type ContentSettings = Readonly<Record<string, string>>;

// Content serves from the shared runtime database identity and enrolls no owner-specific one.
const contentDatabaseIdentities = defineDatabaseIdentityEnrollment([]);

/** The production assembly over this environment's database and SpiceDB, trusting the test gateway key. */
const mount = Effect.fnUntraced(function* mount(makeRuntime: typeof makeContentApiRuntime, settings: ContentSettings) {
  const { document, revision } = yield* publishComposition();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const spiceDb = yield* loadSpiceDbConfig({ envPath: '/dev/null' });
  const assembled = makeRuntime(
    ConfigProvider.fromUnknown({
      DATABASE_URL: connections.runtime.connectionString,
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: yield* serveComposition(document),
      ONTOS_GATEWAY_ISSUER: ISSUER,
      ONTOS_GATEWAY_PUBLIC_JWKS: encodeJson({
        keys: [{ ...publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid: KEY_ID, use: 'sig' }],
      }),
      SPICEDB_CA_CERT: yield* Effect.fromOption(Option.fromUndefinedOr(spiceDb.caCertificate)),
      SPICEDB_ENDPOINT: spiceDb.endpoint,
      SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
      ...settings,
    }),
  );
  const runtime = yield* Effect.acquireRelease(
    Effect.sync(() => assembled.createHandler()),
    (handler) => Effect.promise(async () => await handler.dispose()).pipe(Effect.orDie),
  );

  /** A Tenant of its own with its Principals, served by this same assembly. */
  const newTenant = Effect.acquireRelease(
    makeLiveOperationFixture({
      adminConnectionString: Redacted.make(connections.admin.connectionString),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: revision,
      moduleKeys: ['commerce.content'],
      runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );
  const core = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  /** A new Tenant whose OntOS Search staff corpus Core provisioned, as the Content activation does. */
  const provisionedTenant = newTenant.pipe(Effect.tap((tenant) => provisionContentStaffCorpus(core, tenant.tenantId)));
  const fixture = yield* provisionedTenant;
  // Core's access stores install a tenant scope, which only the enrolled shared runtime login may; admin has no
  // scope authority.
  const runtimeCore = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.operator);
  const administrator = Context.get(
    yield* Layer.build(
      PgClient.layer({ url: Redacted.make(connections.admin.connectionString) }).pipe(Layer.provide(Reactivity.layer)),
    ),
    PgClient.PgClient,
  );

  /** A fresh single-use assertion for exactly this principal, then one request under it. */
  const send = Effect.fnUntraced(function* send(
    principal: Principal,
    path: string,
    body: Schema.Json,
    idempotencyKey: string | null,
  ) {
    const issuedAt = Math.floor((yield* DateTime.nowAsDate).getTime() / 1000);
    const { authBindingId, authContextRef, authMethod, legalEntityId, principalId, relayedBy, tenantId } = principal;
    const { trustedStorefrontId, trustedStorefrontResourceId } = principal;
    const asserted = {
      authBindingId,
      authContextRef,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod,
      principalId,
      tenantId,
    };
    const inCompany = legalEntityId === undefined ? asserted : { ...asserted, legalEntityId };
    const inStorefront = trustedStorefrontId === undefined ? inCompany : { ...inCompany, trustedStorefrontId };
    const claimed =
      trustedStorefrontResourceId === undefined ? inStorefront : { ...inStorefront, trustedStorefrontResourceId };
    const signed = [
      { alg: 'EdDSA', kid: KEY_ID, typ: 'JWT' },
      {
        aud: 'content',
        compositionRevision: revision,
        exp: issuedAt + GATEWAY_ASSERTION_TTL_SECONDS,
        iat: issuedAt,
        iss: ISSUER,
        jti: randomUUID(),
        principal: claimed,
        sub: principalId,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ...(relayedBy === undefined
          ? { ver: EXTERNAL_GATEWAY_ASSERTION_VERSION }
          : {
              act: { appId: relayedBy, buildMarker: STOREFRONT_EDGE_BUILD, principalId: randomUUID() },
              ver: DELEGATED_GATEWAY_ASSERTION_VERSION,
            }),
      },
    ]
      .map((part) => base64url(encodeJson(part)))
      .join('.');
    const token = `${signed}.${sign(null, Buffer.from(signed), privateKey).toString('base64url')}`;
    const correlationId = `content-production-http-${randomUUID()}`;
    const headers = new Headers({
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: ORIGIN,
      'x-correlation-id': correlationId,
    });
    if (idempotencyKey !== null) {
      headers.set('idempotency-key', idempotencyKey);
    }
    const response = yield* Effect.promise(
      async () =>
        await runtime.handler(new Request(`${ORIGIN}${path}`, { body: encodeJson(body), headers, method: 'POST' })),
    );
    const text = yield* Effect.promise(async () => await response.text());
    // A request the transport itself refuses carries no body.
    const decoded = text === '' ? null : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(text);
    const contentType = response.headers.get('content-type');
    return { body: decoded, contentType, correlationId, credential: token, status: response.status, text };
  });
  const post: MountedContent['post'] = (principal, action, body, idempotencyKey = randomUUID()) =>
    send(principal, `/content/actions/${action}`, body, idempotencyKey).pipe(Effect.orDie);
  const read: MountedContent['read'] = (principal, name, body) =>
    send(principal, `/reads/${name}`, body, null).pipe(Effect.orDie);
  const withEvidence = (tenant: LiveFixture) => ({
    evidence: tenant.evidence(core.executor).pipe(Effect.orDie),
    legalEntityId: tenant.legalEntityId,
    manager: tenant.manager,
    reader: tenant.reader,
    tenantId: tenant.tenantId,
  });
  /** The Content module state of one Tenant, as an operator sets it. */
  const setModuleState = (tenantId: string, state: string) =>
    administrator`update core.tenant_module_states set state = ${state}
      where tenant_id = ${tenantId} and module_key = 'commerce.content'`.pipe(Effect.asVoid, Effect.orDie);
  /** Turns an existing Principal into a machine one holding the Core binding for one registered workload. */
  const makeWorkload = Effect.fnUntraced(
    function* makeWorkload(principal: LiveFixture['manager'], workloadKey: string) {
      const { principalId, tenantId } = principal;
      yield* administrator`update core.principals set kind = 'service'
      where tenant_id = ${tenantId} and principal_id = ${principalId}`;
      const bindings = Context.get(
        yield* Layer.build(AccessWorkloadBindingStoreLive).pipe(
          Effect.provideService(CoreDatabase, runtimeCore),
          Effect.provideService(DatabaseIdentityEnrollmentContext, contentDatabaseIdentities),
        ),
        AccessWorkloadBindingStore,
      );
      yield* bindings.registerBindings(
        { ...principal, correlationId: 'content-workload-binding' },
        {
          bindings: [
            {
              bindingId: AccessWorkloadBindingIdSchema.make(randomUUID()),
              createdAt: yield* DateTime.nowAsDate,
              incarnation: AccessWorkloadBindingIdSchema.make(randomUUID()),
              principalId: PrincipalIdSchema.make(principalId),
              tenantId: TenantIdSchema.make(tenantId),
              workloadKey: WorkloadKeySchema.make(workloadKey),
            },
          ],
        },
      );
    },
    Effect.scoped,
    Effect.orDie,
  );
  const registerWorkloadCompany: MountedContent['registerWorkloadCompany'] = (
    { principalId, tenantId },
    legalEntityId,
  ) =>
    administrator<{ readonly company_binding_id: string }>`insert into core.access_workload_company_bindings
        (company_binding_id, incarnation, tenant_id, workload_binding_id, legal_entity_id, status)
      select gen_random_uuid(), gen_random_uuid(), tenant_id, binding_id, ${legalEntityId}::uuid, 'active'
      from core.access_workload_bindings
      where tenant_id = ${tenantId}::uuid and principal_id = ${principalId}::uuid and status = 'active'
      returning company_binding_id`.pipe(
      Effect.flatMap((rows) =>
        rows.length === 1 ? Effect.void : Effect.die('The workload must hold exactly one active binding'),
      ),
      Effect.orDie,
    );
  return {
    administrator,
    anotherTenant: provisionedTenant.pipe(Effect.map(withEvidence), Effect.orDie),
    fixture: withEvidence(fixture),
    makeWorkload,
    post,
    read,
    registerWorkloadCompany,
    setModuleState,
  };
});

type LiveFixture = Effect.Success<ReturnType<typeof makeLiveOperationFixture>>;

export interface ContentResponse {
  readonly body: unknown;
  readonly contentType: string | null;
  readonly correlationId: string;
  /** The signed assertion the request carried: a secret that no table or log may keep. */
  readonly credential: string;
  readonly status: number;
  readonly text: string;
}

export type ContentTenant = Pick<LiveFixture, 'legalEntityId' | 'manager' | 'reader' | 'tenantId'> & {
  /** The Core audit, access, invocation, event and outbox rows of this Tenant, read as the administrator. */
  readonly evidence: Effect.Effect<Effect.Success<ReturnType<LiveFixture['evidence']>>>;
};

export interface MountedContent {
  /** The administrator connection, for stored facts no public operation writes or shows. */
  readonly administrator: PgClient.PgClient;
  readonly anotherTenant: Effect.Effect<ContentTenant, never, Layer.Success<typeof nativeServices> | Scope.Scope>;
  readonly fixture: ContentTenant;
  readonly makeWorkload: (principal: ContentTenant['manager'], workloadKey: string) => Effect.Effect<void>;
  /** One Action; a fresh idempotency key unless one, or none (`null`), is named. */
  readonly post: (
    principal: Principal,
    action: string,
    body: Schema.Json,
    idempotencyKey?: string | null,
  ) => Effect.Effect<ContentResponse>;
  /** One governed read; a read carries no idempotency key. */
  readonly read: (principal: Principal, name: string, body: Schema.Json) => Effect.Effect<ContentResponse>;
  /**
   * Registers the one company a workload acts in, as the operator's install writes it: on this line a workload acts
   * in a company only through an active company registration of its active binding (D6), never through its binding
   * alone.
   */
  readonly registerWorkloadCompany: (
    principal: Pick<Principal, 'principalId' | 'tenantId'>,
    legalEntityId: string,
  ) => Effect.Effect<void>;
  readonly setModuleState: (tenantId: string, state: string) => Effect.Effect<void>;
}

export const mountContent = (
  makeRuntime: typeof makeContentApiRuntime,
  settings: ContentSettings = {},
): Effect.Effect<MountedContent, never, Layer.Success<typeof nativeServices> | Scope.Scope> =>
  mount(makeRuntime, settings).pipe(Effect.orDie);

/** The decoded body of a response the test expects to have succeeded. */
export const acceptedBody = <Result extends Schema.ConstraintDecoder<unknown>>(
  result: Result,
  response: Effect.Success<ReturnType<MountedContent['post']>>,
) => {
  expect(response.status, response.text).toBe(200);
  return Schema.decodeUnknownEffect(result)(response.body);
};
