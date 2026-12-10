import { NodeCrypto } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Effect, Match, Option, Schema } from 'effect';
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
import type { TestAccessOutcome } from '../../src/testing/access-gate.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { makeTestPgClient } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { openModuleEntrypointGateway } from '../support/open-module-entrypoint-gateway.ts';

/*
 * The delivery-state Read on real PostgreSQL, called the way a module calls it: through Core's in-process route, which
 * binds the calling operation's own module. Deliveries are inserted as rows in each stored status, next to rows of
 * another module and another Tenant that must never be read. What is proven: the published states, attempts and age,
 * the Tenant and module boundary, the named subjects' bounded pages with their cursor, no payload or error text, and no write. The access
 * engine refuses everything in every test: the Read is no capability, the calling module's own Read is the gate.
 */

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const CALLER = 'communications.core';
const CALLER_APP = 'communications';
const OTHER_MODULE = 'party.registry';
const SUBJECT_TYPE = 'communications.core.message-intent';
const PAYLOAD_SECRET = 'payload-secret-a91';
const ERROR_SECRET = 'error-secret-b72';
const EVENT_PAYLOAD = JSON.stringify({ PAYLOAD_SECRET });
const MESSAGE_PAYLOAD = JSON.stringify({ secret: PAYLOAD_SECRET });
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
      'core.outbox_messages',
      'core.domain_events',
      'core.data_access_events',
      'core.audit_events',
      'core.principal_auth_bindings',
      'core.principals',
    ],
    (table) => admin.unsafe(`delete from ${table} where tenant_id = $1`, [tenantId]),
    { discard: true },
  ).pipe(Effect.orDie);

const makeWorld = Effect.fn('DeliveryStateTest.world')(function* makeWorld(
  admin: PgClient.PgClient,
  executor: Parameters<typeof writeTestTenantScopes>[0],
) {
  const tenantId = yield* nextUuid;
  const principalId = yield* nextUuid;
  const authBindingId = yield* nextUuid;
  yield* Effect.addFinalizer(() => cleanTenant(admin, tenantId));
  yield* admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Delivery state tenant', 'active', 'en')`,
    [tenantId, `delivery-state-${tenantId}`],
  );
  yield* admin.unsafe(
    `insert into core.principals (principal_id, tenant_id, kind, display_name, status) values ($1, $2, 'human', 'Operator', 'active')`,
    [principalId, tenantId],
  );
  yield* admin.unsafe(
    `insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
     values ($1, $2, $3, 'test.staff.better-auth.v1', 'better_auth', 'user', $4, 'active')`,
    [authBindingId, tenantId, principalId, `delivery-state-${authBindingId}`],
  );
  yield* writeTestTenantScopes(executor, { principalId, tenantId });
  return { authBindingId, principalId, tenantId } satisfies World;
});

interface Seed {
  readonly attempts?: number;
  /** Seconds from now the delivery may next be claimed; negative is past. */
  readonly availableIn?: number;
  /** Seconds before now the message entered the Outbox. */
  readonly enqueuedAgo: number;
  readonly module?: string;
  readonly status: 'dead' | 'done' | 'pending' | 'processing' | 'released';
  readonly subjectId: string;
  readonly subjectModule?: string;
  readonly worker?: string;
}

/** One event, its Outbox message and one delivery, as the Outbox leaves them; returns the delivery id. */
const seed = Effect.fn('DeliveryStateTest.seed')(function* seed(admin: PgClient.PgClient, tenantId: string, row: Seed) {
  const module = row.module ?? CALLER;
  const [event] = yield* admin.unsafe<{ readonly id: string }>(
    `insert into core.domain_events (tenant_id, producer_module_key, event_type, subject_module_key, subject_resource_type, subject_resource_id, payload_json)
     values ($1, $2, 'fixture.happened', $3, $4, $5, $6::jsonb) returning domain_event_id as id`,
    [tenantId, module, row.subjectModule ?? module, SUBJECT_TYPE, row.subjectId, EVENT_PAYLOAD],
  );
  const [message] = yield* admin.unsafe<{ readonly id: string }>(
    `insert into core.outbox_messages (tenant_id, domain_event_id, producer_module_key, topic, payload_json, created_at)
     values ($1, $2, $3, 'communications.core.message-intent-prepared.v1', $4::jsonb, now() - make_interval(secs => $5)) returning outbox_message_id as id`,
    [tenantId, event?.id, module, MESSAGE_PAYLOAD, row.enqueuedAgo],
  );
  const [delivery] = yield* admin.unsafe<{ readonly id: string }>(
    `insert into core.outbox_deliveries (outbox_message_id, worker_key, consumer_module_key, status, attempts_count, available_at)
     values ($1, $2, $3, $4, $5, now() + make_interval(secs => $6)) returning outbox_delivery_id as id`,
    [
      message?.id,
      row.worker ?? `${module}.request-message-handoff`,
      module,
      row.status,
      row.attempts ?? 0,
      row.availableIn ?? -60,
    ],
  );
  yield* admin.unsafe(
    `insert into core.outbox_attempts (outbox_delivery_id, finished_at, error_message) values ($1, now(), $2)`,
    [delivery?.id, ERROR_SECRET],
  );
  return delivery?.id ?? '';
});

const openHarness = Effect.fn('DeliveryStateTest.harness')(function* openHarness() {
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeTestPgClient(connections.admin.connectionString);
  const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
  const database = yield* makeCoreDatabase(configuration, DATABASE_POOLS.worker);
  /** A module's call, as the kernel hands it to Core's in-process route: the calling module is in the execution facts. */
  const callAs = (access: TestAccessOutcome | Readonly<Record<string, TestAccessOutcome>>) => {
    const runtime = makeReadRuntime(
      database,
      openModuleEntrypointGateway,
      testOperationalScopeResolver,
      contextAccess,
      {
        accessDecision: makeScriptedBoundAccessGate(access).bound,
        databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
      },
    );
    const runRead: CoreRunRead = (input) =>
      runtime.runRead({ ...input, registration: governedReadRegistration(input.registration) });
    return (world: World, callerModule: string, encodedInput: Schema.Json): Effect.Effect<RouteAnswer> => {
      const principal = {
        authBindingId: world.authBindingId,
        authContextRef: `delivery-state-${world.principalId}`,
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
            operationKey: `${callerModule}.api.message-history-list`,
            owningModuleKey: callerModule,
          },
          scope: { ...principal, correlationId: `delivery-state-${world.principalId}` },
        },
        operation: coreOperations.outboxDeliveryState,
        requirement: {
          callers: [],
          compositionRevision: 'a'.repeat(64),
          consumerAppId: CALLER_APP,
          provider: coreOperations.outboxDeliveryState.provider,
          providerAppId: 'core.outbox',
          requirementKey: `${callerModule}.requirement.outbox-delivery-state`,
        },
      };
      return coreCallRouteFor(runRead).send(request);
    };
  };
  const outboxSnapshot = (tenantId: string) =>
    admin.unsafe<{ readonly snapshot: string }>(
      `select coalesce(jsonb_agg(to_jsonb(d) order by d.outbox_delivery_id)::text, '[]') as snapshot
       from core.outbox_deliveries d join core.outbox_messages m using (outbox_message_id) where m.tenant_id = $1`,
      [tenantId],
    );
  return { admin, callAs, database, outboxSnapshot };
});

const [, problemAnswer] = RouteAnswerSchema.members;

/** The decoded answer of a call the Core operation answered; any problem fails the test. */
const answerOf = (answer: RouteAnswer) =>
  Match.value(answer).pipe(
    Match.tagsExhaustive({
      Answered: ({ encoded }) => Schema.decodeUnknownEffect(coreOperations.outboxDeliveryState.response)(encoded),
      Problem: () => Effect.die(`The Core operation did not answer: ${textOf(answer)}`),
      Unreachable: () => Effect.die(`The Core operation did not answer: ${textOf(answer)}`),
    }),
    Effect.orDie,
  );

it.layer(NodeCrypto.layer, { excludeTestServices: true })('core outbox delivery-state read on PostgreSQL', (suite) => {
  suite.effect(
    'answers the state, attempts and age of each delivery of the named subjects, and nothing of the payload or error',
    () =>
      Effect.gen(function* states() {
        const harness = yield* openHarness();
        const world = yield* makeWorld(harness.admin, harness.database.executor);
        const ids = {
          completed: yield* seed(harness.admin, world.tenantId, { enqueuedAgo: 600, status: 'done', subjectId: 'i-1' }),
          dead: yield* seed(harness.admin, world.tenantId, {
            attempts: 5,
            enqueuedAgo: 500,
            status: 'dead',
            subjectId: 'i-2',
          }),
          deferred: yield* seed(harness.admin, world.tenantId, {
            attempts: 2,
            availableIn: 300,
            enqueuedAgo: 400,
            status: 'pending',
            subjectId: 'i-3',
          }),
          inProgress: yield* seed(harness.admin, world.tenantId, {
            attempts: 1,
            enqueuedAgo: 300,
            status: 'processing',
            subjectId: 'i-4',
          }),
          released: yield* seed(harness.admin, world.tenantId, {
            attempts: 5,
            enqueuedAgo: 200,
            status: 'released',
            subjectId: 'i-5',
          }),
          waiting: yield* seed(harness.admin, world.tenantId, {
            enqueuedAgo: 100,
            status: 'pending',
            subjectId: 'i-6',
          }),
        };
        const answer = yield* harness.callAs('denied')(world, CALLER, {
          subjectResourceIds: ['i-1', 'i-2', 'i-3', 'i-4', 'i-5', 'i-6'],
          subjectResourceType: SUBJECT_TYPE,
        });
        const { deliveries, nextCursor } = yield* answerOf(answer);
        expect(nextCursor).toBeUndefined();
        expect(deliveries.map(({ outboxDeliveryId, state }) => [outboxDeliveryId, state])).toEqual([
          [ids.completed, 'COMPLETED'],
          [ids.dead, 'DEAD'],
          [ids.deferred, 'DEFERRED'],
          [ids.inProgress, 'IN_PROGRESS'],
          [ids.released, 'RELEASED'],
          [ids.waiting, 'WAITING'],
        ]);
        expect(deliveries.find(({ state }) => state === 'DEAD')).toMatchObject({
          attemptsCount: 5,
          subjectResourceId: 'i-2',
          workerKey: `${CALLER}.request-message-handoff`,
        });
        expect(deliveries.find(({ state }) => state === 'DEFERRED')?.nextAttemptAt).toBeDefined();
        expect(deliveries.find(({ state }) => state === 'DEAD')).not.toHaveProperty('nextAttemptAt');
        const serialized = textOf(answer);
        expect(serialized).not.toContain(PAYLOAD_SECRET);
        expect(serialized).not.toContain(ERROR_SECRET);
      }).pipe(Effect.scoped),
  );

  suite.effect('reads nothing of another Tenant or another module, whatever module the request names', () =>
    Effect.gen(function* boundary() {
      const harness = yield* openHarness();
      const world = yield* makeWorld(harness.admin, harness.database.executor);
      const foreign = yield* makeWorld(harness.admin, harness.database.executor);
      const own = yield* seed(harness.admin, world.tenantId, { enqueuedAgo: 60, status: 'dead', subjectId: 'shared' });
      // the same subject id in another Tenant, another module's delivery of the caller's subject, and the caller's
      // delivery of another module's subject
      yield* seed(harness.admin, foreign.tenantId, { enqueuedAgo: 60, status: 'dead', subjectId: 'shared' });
      yield* seed(harness.admin, world.tenantId, {
        enqueuedAgo: 60,
        module: OTHER_MODULE,
        status: 'dead',
        subjectId: 'shared',
        subjectModule: CALLER,
      });
      yield* seed(harness.admin, world.tenantId, {
        enqueuedAgo: 60,
        status: 'dead',
        subjectId: 'shared',
        subjectModule: OTHER_MODULE,
      });
      const call = harness.callAs('denied');
      // a request that names a module is refused before anything is read; the module is only ever Core's
      const smuggled = yield* call(world, CALLER, {
        consumerModuleKey: OTHER_MODULE,
        subjectResourceIds: ['shared'],
        subjectResourceType: SUBJECT_TYPE,
      });
      expect(Schema.is(problemAnswer)(smuggled) ? smuggled.status : undefined).toBe(400);
      const named = yield* answerOf(
        yield* call(world, CALLER, { subjectResourceIds: ['shared'], subjectResourceType: SUBJECT_TYPE }),
      );
      expect(named.deliveries.map(({ outboxDeliveryId }) => outboxDeliveryId)).toEqual([own]);
      const narrowed = yield* answerOf(
        yield* call(world, CALLER, {
          states: ['DEAD'],
          subjectResourceIds: ['shared'],
          subjectResourceType: SUBJECT_TYPE,
        }),
      );
      expect(narrowed.deliveries.map(({ outboxDeliveryId }) => outboxDeliveryId)).toEqual([own]);
      // no request that names no subject is answered: there is no backlog form (T4-3)
      const unnamed = yield* call(world, CALLER, { states: ['DEAD'], subjectResourceType: SUBJECT_TYPE });
      expect(Schema.is(problemAnswer)(unnamed) ? unnamed.status : undefined).toBe(400);
      const otherCaller = yield* answerOf(
        yield* call(world, OTHER_MODULE, { subjectResourceIds: ['shared'], subjectResourceType: SUBJECT_TYPE }),
      );
      expect(otherCaller.deliveries).toEqual([]);
    }).pipe(Effect.scoped),
  );

  suite.effect(
    'lists the named subjects of the asked states oldest first, a bounded page at a time, and writes nothing',
    () =>
      Effect.gen(function* backlog() {
        const harness = yield* openHarness();
        const world = yield* makeWorld(harness.admin, harness.database.executor);
        const oldest = yield* seed(harness.admin, world.tenantId, {
          enqueuedAgo: 900,
          status: 'dead',
          subjectId: 'b-1',
        });
        yield* seed(harness.admin, world.tenantId, { enqueuedAgo: 800, status: 'done', subjectId: 'b-2' });
        const waiting = yield* seed(harness.admin, world.tenantId, {
          enqueuedAgo: 700,
          status: 'pending',
          subjectId: 'b-3',
        });
        const deferred = yield* seed(harness.admin, world.tenantId, {
          availableIn: 600,
          enqueuedAgo: 600,
          status: 'pending',
          subjectId: 'b-4',
        });
        const before = yield* harness.outboxSnapshot(world.tenantId);
        const call = harness.callAs('denied');
        const states = ['DEAD', 'WAITING', 'DEFERRED'] as const;
        const subjectResourceIds = ['b-1', 'b-2', 'b-3', 'b-4'];
        const first = yield* answerOf(
          yield* call(world, CALLER, { limit: 2, states, subjectResourceIds, subjectResourceType: SUBJECT_TYPE }),
        );
        expect(first.deliveries.map(({ outboxDeliveryId }) => outboxDeliveryId)).toEqual([oldest, waiting]);
        expect(first.nextCursor).toBeDefined();
        const afterFirst = yield* Option.match(Option.fromNullishOr(first.nextCursor), {
          onNone: () => Effect.die('A first page of three matches holds a cursor'),
          onSome: Effect.succeed,
        });
        const cursor = yield* Schema.encodeUnknownEffect(coreOperations.outboxDeliveryState.request)({
          cursor: afterFirst,
          limit: 2,
          states: [...states],
          subjectResourceIds,
          subjectResourceType: SUBJECT_TYPE,
        });
        const second = yield* answerOf(yield* call(world, CALLER, cursor));
        expect(second.deliveries.map(({ outboxDeliveryId }) => outboxDeliveryId)).toEqual([deferred]);
        expect(second.nextCursor).toBeUndefined();
        const onlyDeferred = yield* answerOf(
          yield* call(world, CALLER, { states: ['DEFERRED'], subjectResourceIds, subjectResourceType: SUBJECT_TYPE }),
        );
        expect(onlyDeferred.deliveries.map(({ state }) => state)).toEqual(['DEFERRED']);
        expect(yield* harness.outboxSnapshot(world.tenantId)).toEqual(before);
      }).pipe(Effect.scoped),
  );

  suite.effect('is no capability: a caller granted nothing still reads its own deliveries, and only those', () =>
    Effect.gen(function* noCapability() {
      const harness = yield* openHarness();
      const world = yield* makeWorld(harness.admin, harness.database.executor);
      const own = yield* seed(harness.admin, world.tenantId, { enqueuedAgo: 60, status: 'dead', subjectId: 'd-1' });
      yield* seed(harness.admin, world.tenantId, {
        enqueuedAgo: 60,
        module: OTHER_MODULE,
        status: 'dead',
        subjectId: 'd-1',
      });
      const answer = yield* answerOf(
        yield* harness.callAs('denied')(world, CALLER, {
          subjectResourceIds: ['d-1'],
          subjectResourceType: SUBJECT_TYPE,
        }),
      );
      expect(answer.deliveries.map(({ outboxDeliveryId }) => outboxDeliveryId)).toEqual([own]);
    }).pipe(Effect.scoped),
  );
});
