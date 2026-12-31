import { NodeChildProcessSpawner, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect, Exit, Layer, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { loadDatabaseIdentityConnections } from '../../src/db/config.ts';
import { coreRelations, principals } from '../../src/db/schema.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { OperationContextUnavailable } from '../../src/operations/errors.ts';
import { defineRead } from '../../src/reads/definition.ts';
import type { ReadServiceFactory } from '../../src/reads/definition.ts';
import { makeReadRuntime } from '../../src/reads/runtime.ts';
import { makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import { registerTestGatewayScopeGrant } from '../../src/testing/gateway-scope-grant.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../src/testing/isolated-native-database.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { fixtureReadAccess } from '../support/access-declaration-fixtures.ts';
import { allowTenantPermissions, makeTestOperationOwner } from '../support/action-runtime-options.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';
import {
  FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
  FIXTURE_DESCRIPTOR,
  FIXTURE_REQUEST_IDENTITY,
  testDatabaseIdentityConnection,
} from '../support/database-identities.ts';
import { openModuleEntrypointGateway } from '../support/open-module-entrypoint-gateway.ts';

/*
 * A governed Read installs its scope with the authority of the login it is really connected as, in both of its
 * transactions (owner work and evidence), whatever assertion the request carries.
 *
 * PostgreSQL-backed: CI is its first run (the sharded `packages/core-runtime` integration jobs).
 */
const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);
const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const audience = 'party-registry';
/** The module the fixture login belongs to: its policy admits Read evidence served by no other module. */
const { moduleKey } = FIXTURE_DESCRIPTOR;
const readKey = `${moduleKey}.gateway-governed-read`;

const observationUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new OperationContextUnavailable({
      code: 'operation_context_unavailable',
      reason: 'Unable to observe the scoped connection',
    }),
    'cause',
    { value: cause },
  );

interface ConnectionObservation {
  readonly authority: string;
  readonly role: string;
  readonly visible: readonly string[];
}

const observeConnection: ReadServiceFactory<{ readonly observed: ConnectionObservation }> = (transaction) =>
  transaction
    .select({ principalId: principals.principalId, role: sql<string>`current_user::text` })
    .from(principals)
    .pipe(
      Effect.mapError(observationUnavailable),
      Effect.map((rows) => ({
        observed: {
          authority: transaction.authority,
          role: rows[0]?.role ?? 'none',
          visible: rows.map(({ principalId }) => principalId).toSorted(),
        },
      })),
    );

/** Answers how its transaction was scoped, the login it ran as and the principals that login may see there. */
const registration = defineRead(
  {
    accessDeclaration: fixtureReadAccess(moduleKey),
    accessKind: 'detail',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: readKey,
      moduleKey,
      role: 'api',
    }),
    evidencePolicy: { captureMode: 'metadata_only', policyKey: `${readKey}.v1` },
    inputSchema: Schema.Struct({}),
    legalEntityScope: 'forbidden',
    owningModuleKey: moduleKey,
    policies: [],
    readKey,
    resultSchema: Schema.Struct({
      authority: Schema.String,
      role: Schema.String,
      visible: Schema.Array(Schema.String),
    }),
    schemaVersion: '1',
  },
  (_input, context) => Effect.succeed({ evidence: { resultCount: 1 }, result: context.services.observed }),
  observeConnection,
);

const gatewayReadFixture = Effect.gen(function* gatewayReadFixture() {
  const owner = makeTestOperationOwner({ moduleId: moduleKey, reads: [registration] });
  const snapshot = yield* owner.snapshot;
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
    mode: 'schema-only',
    purpose: 'stabilization-1267-party-gateway',
  });
  const identities = yield* loadDatabaseIdentityConnections({ enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT });
  const clientOf = (identityId: string) => {
    const url = new URL(testDatabaseIdentityConnection(identities, identityId).connectionString);
    url.pathname = `/${isolated.connections.admin.database}`;
    return makeTestPgClient(url.href);
  };
  const admin = yield* makeTestPgClient(isolated.connections.admin.connectionString);
  const [tenantId, otherTenantId, principalId, otherPrincipalId] = [
    yield* nextUuid,
    yield* nextUuid,
    yield* nextUuid,
    yield* nextUuid,
  ];
  yield* admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale) values
       ($1, 'gateway-read', 'Gateway read tenant', 'active', 'en'), ($2, 'gateway-read-other', 'Other tenant', 'active', 'en')`,
    [tenantId, otherTenantId],
  );
  yield* admin.unsafe(
    `insert into core.principals (principal_id, tenant_id, kind, display_name, status) values
       ($1, $2, 'human', 'Gateway reader', 'active'), ($3, $4, 'human', 'Foreign reader', 'active')`,
    [principalId, tenantId, otherPrincipalId, otherTenantId],
  );
  const authBindingId = yield* nextUuid;
  yield* admin.unsafe(
    `insert into core.principal_auth_bindings
       (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, provider_subject_id, subject_type, status)
     values ($1, $2, $3, 'gateway-read.fixture', 'better_auth', $4, 'user', 'active')`,
    [authBindingId, tenantId, principalId, authBindingId],
  );
  const grant = yield* registerTestGatewayScopeGrant(
    yield* clientOf('shell_gateway_issuer'),
    { audience, principalId, tenantId },
    FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
  );
  const context = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authBindingId,
    authContextRef: `better-auth-session:${authBindingId}`,
    authMethod: 'session',
    principalId,
    tenantId,
  });
  const principalFor = (assertion: Redacted.Redacted, assertedAudience = audience) =>
    trustVerifiedGatewayPrincipalContext(context, snapshot.composition.revision, {
      assertion,
      audience: assertedAudience,
    });
  const run = Effect.fn('GatewayGovernedReadTest.run')(function* run(
    identityId: string,
    principal: ReturnType<typeof principalFor>,
  ) {
    const executor = yield* makeTestDatabaseFromClient(yield* clientOf(identityId), coreRelations);
    const runtime = makeReadRuntime(
      { executor },
      openModuleEntrypointGateway,
      testOperationalScopeResolver,
      allowTenantPermissions,
      {
        accessDecision: makeScriptedBoundAccessGate('allowed').bound,
        databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
        ownerAuthorizationOverlay: { authorize: () => Effect.succeed('allowed' as const) },
        ownerRegistration: owner.ownerRegistration,
      },
    );
    return yield* runtime.runRead({
      input: {},
      principal,
      registration,
      transport: { correlationId: yield* nextUuid },
    });
  });
  const evidence = admin.unsafe<{ readonly outcome: string }>(
    'select outcome from core.data_access_events where tenant_id = $1',
    [tenantId],
  );
  return { evidence, grant, otherPrincipalId, principalFor, principalId, run };
});

it.layer(nativeServices, { excludeTestServices: true })('A governed Read under each connected login', (suite) => {
  suite.effect(
    'takes the scope of a dedicated gateway login from its grant, for the owner work and for the evidence',
    () =>
      Effect.gen(function* dedicatedGatewayLogin() {
        const { evidence, grant, principalFor, principalId, run } = yield* gatewayReadFixture;
        expect(yield* run(FIXTURE_REQUEST_IDENTITY.id, principalFor(grant.assertion))).toEqual({
          authority: 'gateway_grant',
          role: FIXTURE_REQUEST_IDENTITY.role,
          // Row security shows this login the granted tenant only.
          visible: [principalId],
        });
        expect(yield* evidence).toEqual([{ outcome: 'allowed' }]);
        // An assertion Shell never registered, or one for another audience, opens nothing and records nothing.
        for (const principal of [
          principalFor(Redacted.make('e30.e30.c2ln')),
          principalFor(grant.assertion, 'catalog'),
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(run(FIXTURE_REQUEST_IDENTITY.id, principal)))).toBe(true);
        }
        expect(yield* evidence).toEqual([{ outcome: 'allowed' }]);
      }),
    120_000,
  );

  suite.effect(
    'keeps the shared login on its session settings when the request names an owner with a login of its own',
    () =>
      Effect.gen(function* sharedLogin() {
        const { evidence, grant, otherPrincipalId, principalFor, principalId, run } = yield* gatewayReadFixture;
        expect(yield* run('shared_runtime', principalFor(grant.assertion))).toEqual({
          authority: 'session_setting',
          role: 'ontos_runtime',
          // The shared login reads the identity table of every tenant by its own policy.
          visible: [principalId, otherPrincipalId].toSorted(),
        });
        expect(yield* evidence).toEqual([{ outcome: 'allowed' }]);
      }),
    120_000,
  );
});
