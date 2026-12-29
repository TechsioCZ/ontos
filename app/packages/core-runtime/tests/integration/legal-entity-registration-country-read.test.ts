import { NodeCrypto } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Effect, Match, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConfig, loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../src/db/database-identities.ts';
import type { CallRouteRequest, CoreRunRead, RouteAnswer } from '../../src/execution/contract.ts';
import { RouteAnswerSchema } from '../../src/execution/contract.ts';
import { coreCallRouteFor } from '../../src/execution/core-route.ts';
import { governedReadRegistration } from '../../src/reads/definition.ts';
import { makeReadRuntime } from '../../src/reads/runtime.ts';
import { coreOperations } from '../../src/sdk/core-operations.ts';
import { makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { makeTestPgClient } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { openModuleEntrypointGateway } from '../support/open-module-entrypoint-gateway.ts';

/*
 * The registration-country Read on real PostgreSQL, called the way TAX calls it: through Core's in-process route. What is
 * proven: an unknown Legal Entity, an entity of another Tenant (named by its own Tenant and named under the caller's) and
 * a stored value that is no country are never answered as a country; the entity of the Tenant answers its country and the
 * revision of its row, which moves when the row does; nothing else of the entity is in the answer; and the Read writes
 * nothing. The access engine refuses everything in every test: the Read is `authenticated_principal`, no capability.
 */

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const CALLER = 'tax';
const ENTITY_NAME = 'Registered Secret Name s.r.o.';
const ENTITY_NUMBER = 'registration-number-secret';
/** A value as the text a consumer could see, so a test can search it for what must not be there. */
const textOf = (value: RouteAnswer): string => JSON.stringify(value);
const contextAccess = {
  legalEntities: () => Effect.succeed([]),
  modules: () => Effect.succeed([]),
  resources: () => Effect.succeed([]),
  tenants: () => Effect.succeed([]),
};

interface World {
  readonly authBindingId: string;
  readonly principalId: string;
  readonly tenantId: string;
}

const cleanTenant = (admin: PgClient.PgClient, tenantId: string) =>
  Effect.forEach(
    [
      'core.legal_entities',
      'core.data_access_events',
      'core.audit_events',
      'core.principal_auth_bindings',
      'core.principals',
    ],
    (table) => admin.unsafe(`delete from ${table} where tenant_id = $1`, [tenantId]),
    { discard: true },
  ).pipe(Effect.orDie);

const makeWorld = Effect.fn('RegistrationCountryTest.world')(function* makeWorld(
  admin: PgClient.PgClient,
  executor: Parameters<typeof writeTestTenantScopes>[0],
) {
  const tenantId = yield* nextUuid;
  const principalId = yield* nextUuid;
  const authBindingId = yield* nextUuid;
  yield* Effect.addFinalizer(() => cleanTenant(admin, tenantId));
  yield* admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Registration country tenant', 'active', 'en')`,
    [tenantId, `registration-country-${tenantId}`],
  );
  yield* admin.unsafe(
    `insert into core.principals (principal_id, tenant_id, kind, display_name, status) values ($1, $2, 'human', 'Operator', 'active')`,
    [principalId, tenantId],
  );
  yield* admin.unsafe(
    `insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
     values ($1, $2, $3, 'test.staff.better-auth.v1', 'better_auth', 'user', $4, 'active')`,
    [authBindingId, tenantId, principalId, `registration-country-${authBindingId}`],
  );
  yield* writeTestTenantScopes(executor, { principalId, tenantId });
  return { authBindingId, principalId, tenantId } satisfies World;
});

/** One Legal Entity row of a Tenant; the stored country is whatever the test needs, even a corrupt one. */
const seedEntity = Effect.fn('RegistrationCountryTest.entity')(function* seedEntity(
  admin: PgClient.PgClient,
  tenantId: string,
  registrationCountry: string,
) {
  const legalEntityId = yield* nextUuid;
  yield* admin.unsafe(
    `insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
     values ($1, $2, $3, $4, $5, 'active')`,
    [legalEntityId, tenantId, ENTITY_NAME, registrationCountry, `${ENTITY_NUMBER}-${legalEntityId}`],
  );
  return legalEntityId;
});

const entityRef = (tenantId: string, resourceId: string) => ({
  moduleId: 'core.identity',
  resourceId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
});

const openHarness = Effect.fn('RegistrationCountryTest.harness')(function* openHarness() {
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeTestPgClient(connections.admin.connectionString);
  const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
  const database = yield* makeCoreDatabase(configuration, DATABASE_POOLS.worker);
  const runtime = makeReadRuntime(database, openModuleEntrypointGateway, testOperationalScopeResolver, contextAccess, {
    accessDecision: makeScriptedBoundAccessGate('denied').bound,
    databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
  });
  const runRead: CoreRunRead = (input) =>
    runtime.runRead({ ...input, registration: governedReadRegistration(input.registration) });
  /** TAX's call: the calling operation's module is in the execution facts, the principal is the request's. */
  const call = (world: World, encodedInput: Schema.Json): Effect.Effect<RouteAnswer> => {
    const principal = {
      authBindingId: world.authBindingId,
      authContextRef: `registration-country-${world.principalId}`,
      authMethod: 'session' as const,
      principalId: world.principalId,
      tenantId: world.tenantId,
    };
    const request: CallRouteRequest = {
      caller: { kind: 'in_process' },
      encodedInput,
      execution: {
        callerSource: { _tag: 'RequestPrincipal', principal },
        facts: {
          compositionRevision: 'a'.repeat(64),
          identity: { _tag: 'Request', via: 'person' },
          operationKey: `${CALLER}.api.purchase-purpose-tax`,
          owningModuleKey: CALLER,
        },
        scope: { ...principal, correlationId: `registration-country-${world.principalId}` },
      },
      operation: coreOperations.legalEntityRegistrationCountry,
      requirement: {
        callers: [],
        compositionRevision: 'a'.repeat(64),
        consumerAppId: CALLER,
        provider: coreOperations.legalEntityRegistrationCountry.provider,
        providerAppId: 'core.identity',
        requirementKey: `${CALLER}.requirement.legal-entity-registration-country`,
      },
    };
    return coreCallRouteFor(runRead).send(request);
  };
  const rowOf = (legalEntityId: string) =>
    admin.unsafe<{ readonly snapshot: string }>(
      `select to_jsonb(e)::text as snapshot from core.legal_entities e where legal_entity_id = $1`,
      [legalEntityId],
    );
  return { admin, call, database, rowOf };
});

const answerOf = (answer: RouteAnswer) =>
  Match.value(answer).pipe(
    Match.tagsExhaustive({
      Answered: ({ encoded }) =>
        Schema.decodeUnknownEffect(coreOperations.legalEntityRegistrationCountry.response)(encoded),
      Problem: () => Effect.die(`The Core operation did not answer: ${textOf(answer)}`),
      Unreachable: () => Effect.die(`The Core operation did not answer: ${textOf(answer)}`),
    }),
    Effect.orDie,
  );

const [, problemAnswer] = RouteAnswerSchema.members;

const problemStatus = (answer: RouteAnswer): number | undefined =>
  Schema.is(problemAnswer)(answer) ? answer.status : undefined;

it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'core legal-entity registration-country read on PostgreSQL',
  (suite) => {
    suite.effect('answers the country of the Tenant entity with the revision of its row and nothing else of it', () =>
      Effect.gen(function* country() {
        const harness = yield* openHarness();
        const world = yield* makeWorld(harness.admin, harness.database.executor);
        const czech = yield* seedEntity(harness.admin, world.tenantId, 'CZ');
        const german = yield* seedEntity(harness.admin, world.tenantId, 'DE');
        const before = yield* harness.rowOf(czech);
        const czAnswer = yield* harness.call(world, { legalEntityRef: entityRef(world.tenantId, czech) });
        const cz = yield* answerOf(czAnswer);
        expect(cz.registrationCountry).toBe('CZ');
        expect(cz.legalEntityRef).toEqual(entityRef(world.tenantId, czech));
        expect(Number.isNaN(Date.parse(cz.revision))).toBe(false);
        expect(
          (yield* answerOf(yield* harness.call(world, { legalEntityRef: entityRef(world.tenantId, german) })))
            .registrationCountry,
        ).toBe('DE');
        // the answer states the country, a revision and the reference, never the name or the number
        const serialized = textOf(czAnswer);
        expect(serialized).not.toContain(ENTITY_NAME);
        expect(serialized).not.toContain(ENTITY_NUMBER);
        // a Read writes nothing: the row is the same afterwards
        expect((yield* harness.rowOf(czech))[0]?.snapshot).toBe(before[0]?.snapshot);
        // the revision is that of the row: it is the same on a second read and moves when the row does
        const again = yield* answerOf(yield* harness.call(world, { legalEntityRef: entityRef(world.tenantId, czech) }));
        expect(again.revision).toBe(cz.revision);
        yield* harness.admin.unsafe(
          `update core.legal_entities set registration_country = 'SK', updated_at = updated_at + interval '1 minute' where legal_entity_id = $1`,
          [czech],
        );
        const moved = yield* answerOf(yield* harness.call(world, { legalEntityRef: entityRef(world.tenantId, czech) }));
        expect(moved.registrationCountry).toBe('SK');
        expect(moved.revision).not.toBe(cz.revision);
      }).pipe(Effect.scoped),
    );

    suite.effect('answers an unknown entity and another Tenant entity alike, and never names the foreign country', () =>
      Effect.gen(function* boundary() {
        const harness = yield* openHarness();
        const world = yield* makeWorld(harness.admin, harness.database.executor);
        const foreign = yield* makeWorld(harness.admin, harness.database.executor);
        const foreignEntity = yield* seedEntity(harness.admin, foreign.tenantId, 'PL');
        const unknown = yield* nextUuid;
        // the foreign row exists, and is visible to the administrator
        expect((yield* harness.rowOf(foreignEntity)).length).toBe(1);
        const unknownAnswer = yield* harness.call(world, { legalEntityRef: entityRef(world.tenantId, unknown) });
        // named by the caller's own Tenant: the Tenant filter and the row policy leave no row
        const underOwnTenant = yield* harness.call(world, {
          legalEntityRef: entityRef(world.tenantId, foreignEntity),
        });
        // named by its own Tenant: the reference is refused before anything is read
        const underForeignTenant = yield* harness.call(world, {
          legalEntityRef: entityRef(foreign.tenantId, foreignEntity),
        });
        for (const answer of [unknownAnswer, underOwnTenant, underForeignTenant]) {
          expect(problemStatus(answer)).toBe(404);
          expect(textOf(answer)).not.toContain('PL');
        }
        // the caller's Tenant sees its own entity of the same shape, so the refusals above are about the boundary
        const own = yield* seedEntity(harness.admin, world.tenantId, 'CZ');
        expect(
          (yield* answerOf(yield* harness.call(world, { legalEntityRef: entityRef(world.tenantId, own) })))
            .registrationCountry,
        ).toBe('CZ');
      }).pipe(Effect.scoped),
    );

    suite.effect('answers a stored value that is no country as unavailable, never as a guess', () =>
      Effect.gen(function* corrupt() {
        const harness = yield* openHarness();
        const world = yield* makeWorld(harness.admin, harness.database.executor);
        const lower = yield* seedEntity(harness.admin, world.tenantId, 'cz');
        const long = yield* seedEntity(harness.admin, world.tenantId, 'CZE');
        for (const entity of [lower, long]) {
          const answer = yield* harness.call(world, { legalEntityRef: entityRef(world.tenantId, entity) });
          expect(problemStatus(answer) ?? 0).toBeGreaterThanOrEqual(500);
        }
      }).pipe(Effect.scoped),
    );
  },
);
