import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { DateTime, Deferred, Effect, Fiber, Layer, Match, Redacted, Schema, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import {
  CurrentStorefrontClientBindingRequestSchema,
  CurrentStorefrontClientBindingResponseSchema,
} from '@app/storefront-registry-contracts/current-storefront-client-binding';
import type { CurrentStorefrontClientBindingRequest } from '@app/storefront-registry-contracts/current-storefront-client-binding';
import { StorefrontApplicationResourceIdSchema } from '../../shared/resources/storefront-application.ts';
import { ConfigureStorefrontClientBindingPayloadSchema } from '../../shared/storefront-client-binding.ts';
import type {
  RegisterStorefrontApplicationPayloadSchema,
  ReviseStorefrontApplicationPayloadSchema,
} from '../../shared/action-contracts.ts';
import type { StorefrontClientBindingCommand } from '../../src/persistence/storefront-client-binding-persistence.ts';

class BindingFixtureFailed extends Schema.TaggedError<BindingFixtureFailed>()('BindingFixtureFailed', {
  reason: Schema.String,
}) {}
const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const actorId = '33333333-3333-4333-8333-333333333333';
const ids = [
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
  '66666666-6666-4666-8666-666666666666',
  '77777777-7777-4777-8777-777777777777',
  '88888888-8888-4888-8888-888888888888',
] as const;
type OwnerCommandContext = Pick<StorefrontClientBindingCommand, 'actionInvocationId' | 'principalId' | 'recordedAt'>;
type OwnerRoutineInput =
  | StorefrontClientBindingCommand
  | CurrentStorefrontClientBindingRequest
  | ((
      | typeof RegisterStorefrontApplicationPayloadSchema.Encoded
      | typeof ReviseStorefrontApplicationPayloadSchema.Encoded
    ) &
      OwnerCommandContext);
const ownerRoutineNameSchema = Schema.Literals([
  'register_storefront_application',
  'revise_storefront_application',
  'configure_storefront_client_binding',
  'read_current_storefront_client_binding',
]);
type OwnerRoutineName = typeof ownerRoutineNameSchema.Type;
const ownerJson = Schema.fromJsonString(Schema.Unknown);
const applicationResultSchema = Schema.Struct({ storefrontApplicationId: StorefrontApplicationResourceIdSchema });
const writtenSchema = Schema.TaggedStruct('written', { revision: Schema.Int });
const reusedSchema = Schema.TaggedStruct('reused', { revision: Schema.Int });
const revisionConflictSchema = Schema.TaggedStruct('binding_revision_conflict', { actualRevision: Schema.Int });
const requestConflictSchema = Schema.TaggedStruct('binding_request_conflict', {});
const channelDeniedSchema = Schema.TaggedStruct('binding_channel_not_allowed', {});
const applicationDeniedSchema = Schema.TaggedStruct('binding_application_not_current', {});

const expectWritten = Effect.fn('BindingTest.expectWritten')(function* expectWritten(
  answer: typeof Schema.Json.Type,
  revision: number,
) {
  const actual = yield* Schema.decodeUnknownEffect(writtenSchema)(answer);
  expect(actual.revision).toBe(revision);
});
const expectReused = Effect.fn('BindingTest.expectReused')(function* expectReused(
  answer: typeof Schema.Json.Type,
  revision: number,
) {
  const actual = yield* Schema.decodeUnknownEffect(reusedSchema)(answer);
  expect(actual.revision).toBe(revision);
});
const expectConflict = Effect.fn('BindingTest.expectConflict')(function* expectConflict(
  answer: typeof Schema.Json.Type,
  revision: number,
) {
  const actual = yield* Schema.decodeUnknownEffect(revisionConflictSchema)(answer);
  expect(actual.actualRevision).toBe(revision);
});

const fixture = Effect.fn('StorefrontClientBindingPostgres.fixture')(function* fixture() {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'implementation-1417-storefront-client-binding',
    sourceConnections: yield* loadDatabaseConnectionPair(),
  });
  const child = yield* ChildProcess.make(
    'mise',
    ['exec', '--', 'pnpm', '--filter', '@app/storefront-registry', 'db:migrate'],
    {
      cwd: new URL('../../../../', import.meta.url).pathname,
      env: {
        APP_ENV_PATH: '/dev/null',
        DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
        DATABASE_URL: isolated.connections.runtime.connectionString,
      },
      extendEnv: true,
      stderr: 'pipe',
      stdout: 'pipe',
    },
  );
  const [code] = yield* Effect.all([child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)], {
    concurrency: 3,
  });
  if (code !== 0) {
    return yield* new BindingFixtureFailed({ reason: 'Storefront owner migrations failed' });
  }
  const db = yield* PgClient.makeClient({ url: Redacted.make(isolated.connections.runtime.connectionString) });
  const admin = yield* PgClient.makeClient({ url: Redacted.make(isolated.connections.admin.connectionString) });
  const call = (name: OwnerRoutineName, input: OwnerRoutineInput, scopeTenant = tenantId) =>
    db.withTransaction(
      Effect.gen(function* scopedOwnerRoutine() {
        yield* db.unsafe("select set_config('ontos.tenant_id',$1,true)", [scopeTenant]);
        const encoded = yield* Schema.encodeEffect(ownerJson)(input);
        const [row] = yield* db.unsafe<{ readonly payload: unknown }>(
          `select payload from storefront_registry.${name}($1::uuid,$2::jsonb)`,
          [scopeTenant, encoded],
        );
        if (row === undefined) {
          return yield* new BindingFixtureFailed({ reason: 'Owner routine returned no row' });
        }
        return yield* Schema.decodeUnknownEffect(Schema.Json)(row.payload);
      }),
    );
  const at = DateTime.formatIso(yield* DateTime.now);
  const app = yield* call('register_storefront_application', {
    actionInvocationId: ids[0],
    allowedChannels: ['B2C', 'B2B'],
    effectiveInterval: { effectiveFrom: '2020-01-01T00:00:00.000Z' },
    lifecycle: 'ACTIVE',
    principalId: actorId,
    reason: 'Native fixture',
    recordedAt: at,
    storefrontAppId: 'shop-a',
  });
  const appResult = yield* Schema.decodeUnknownEffect(applicationResultSchema)(app);
  const secondApp = yield* call('register_storefront_application', {
    actionInvocationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    allowedChannels: ['B2C'],
    effectiveInterval: { effectiveFrom: '2020-01-01T00:00:00.000Z' },
    lifecycle: 'ACTIVE',
    principalId: actorId,
    reason: 'Second real application in the same Tenant',
    recordedAt: at,
    storefrontAppId: 'shop-b',
  });
  const secondAppResult = yield* Schema.decodeUnknownEffect(applicationResultSchema)(secondApp);
  yield* call(
    'register_storefront_application',
    {
      actionInvocationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      allowedChannels: ['B2C'],
      effectiveInterval: { effectiveFrom: '2020-01-01T00:00:00.000Z' },
      lifecycle: 'ACTIVE',
      principalId: actorId,
      reason: 'Real application in another Tenant',
      recordedAt: at,
      storefrontAppId: 'shop-a',
    },
    '99999999-9999-4999-8999-999999999999',
  );
  const command: StorefrontClientBindingCommand = {
    ...(yield* Schema.decodeUnknownEffect(ConfigureStorefrontClientBindingPayloadSchema)({
      allowedChannels: ['B2C'],
      effectiveInterval: { effectiveFrom: '2020-01-01T00:00:00.000Z' },
      expectedRevision: 0,
      principalRef: { principalId, tenantId },
      reason: 'Native binding',
      status: 'ACTIVE',
      storefrontApplicationRef: {
        moduleId: 'commerce.storefront-registry',
        resourceId: appResult.storefrontApplicationId,
        resourceType: 'commerce.storefront-registry.storefront-application',
        tenantId,
      },
    })),
    actionInvocationId: ids[1],
    principalId: actorId,
    recordedAt: at,
  };
  const current = (overrides: Partial<typeof CurrentStorefrontClientBindingRequestSchema.Encoded> = {}) =>
    Effect.gen(function* readActualCurrentBinding() {
      const request = yield* Schema.decodeUnknownEffect(CurrentStorefrontClientBindingRequestSchema)({
        principalRef: { principalId, tenantId },
        requestedChannel: 'B2C',
        storefrontAppId: 'shop-a',
        ...overrides,
      });
      const answer = yield* call('read_current_storefront_client_binding', request);
      return yield* Schema.decodeUnknownEffect(CurrentStorefrontClientBindingResponseSchema)(answer);
    });
  return { admin, appResult, at, call, command, current, db, secondAppResult };
});
type BindingFixture = Effect.Success<ReturnType<typeof fixture>>;

const nativeCurrentLifecycle = Effect.fn('BindingTest.nativeCurrentLifecycle')(function* nativeCurrentLifecycle(
  f: BindingFixture,
) {
  yield* expectWritten(yield* f.call('configure_storefront_client_binding', f.command), 1);
  const [before] = yield* f.admin.unsafe<{ readonly ms: number }>(
    'select extract(epoch from clock_timestamp())::double precision * 1000 as ms',
  );
  const firstCurrent = yield* f.current();
  const [after] = yield* f.admin.unsafe<{ readonly ms: number }>(
    'select extract(epoch from clock_timestamp())::double precision * 1000 as ms',
  );
  expect(firstCurrent.outcome).toBe('CURRENT');
  if (firstCurrent.outcome !== 'CURRENT' || before === undefined || after === undefined) {
    return yield* new BindingFixtureFailed({ reason: 'Missing owner clock evidence' });
  }
  expect(firstCurrent.fact.observedAt).toBe(firstCurrent.fact.effectiveAt);
  expect(Date.parse(firstCurrent.fact.observedAt)).toBeGreaterThanOrEqual(Math.floor(before.ms));
  expect(Date.parse(firstCurrent.fact.observedAt)).toBeLessThanOrEqual(Math.ceil(after.ms));
  expect((yield* f.current({ storefrontAppId: 'shop-b' })).outcome).toBe('NOT_CURRENT');
  expect((yield* f.current({ requestedChannel: 'B2B' })).outcome).toBe('NOT_CURRENT');
  const foreign = yield* f
    .current({ principalRef: { principalId, tenantId: '99999999-9999-4999-8999-999999999999' } })
    .pipe(Effect.result);
  expect(
    Match.value(foreign).pipe(
      Match.tag('Success', () => false),
      Match.tag('Failure', () => true),
      Match.exhaustive,
    ),
  ).toBe(true);
  yield* expectWritten(
    yield* f.call('configure_storefront_client_binding', {
      ...f.command,
      actionInvocationId: ids[2],
      expectedRevision: 1,
      status: 'REVOKED',
    }),
    2,
  );
  expect((yield* f.current()).outcome).toBe('NOT_CURRENT');
  yield* expectConflict(
    yield* f.call('configure_storefront_client_binding', {
      ...f.command,
      actionInvocationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    }),
    2,
  );
  // Replaying the successful historical create reports its receipt but never restores its head.
  yield* expectReused(yield* f.call('configure_storefront_client_binding', f.command), 1);
  expect((yield* f.current()).outcome).toBe('NOT_CURRENT');
  yield* Schema.decodeUnknownEffect(requestConflictSchema)(
    yield* f.call('configure_storefront_client_binding', { ...f.command, allowedChannels: ['B2B'] }),
  );
  yield* expectWritten(
    yield* f.call('configure_storefront_client_binding', {
      ...f.command,
      actionInvocationId: ids[3],
      expectedRevision: 2,
    }),
    3,
  );
  expect((yield* f.current()).outcome).toBe('CURRENT');
  const [history] = yield* f.admin.unsafe<{ readonly count: number }>(
    'select count(*)::integer as count from storefront_registry.storefront_client_binding_revisions',
  );
  expect(history?.count).toBe(3);
  const secondAppRef = { ...f.command.storefrontApplicationRef, resourceId: f.secondAppResult.storefrontApplicationId };
  yield* Schema.decodeUnknownEffect(channelDeniedSchema)(
    yield* f.call('configure_storefront_client_binding', {
      ...f.command,
      actionInvocationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      allowedChannels: ['B2B'],
      expectedRevision: 3,
      storefrontApplicationRef: secondAppRef,
    }),
  );
  yield* expectWritten(
    yield* f.call('configure_storefront_client_binding', {
      ...f.command,
      actionInvocationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      expectedRevision: 3,
      storefrontApplicationRef: secondAppRef,
    }),
    4,
  );
  expect((yield* f.current()).outcome).toBe('NOT_CURRENT');
  expect((yield* f.current({ storefrontAppId: 'shop-b' })).outcome).toBe('CURRENT');
  yield* f.call('revise_storefront_application', {
    actionInvocationId: ids[4],
    allowedChannels: ['B2B'],
    effectiveInterval: f.command.effectiveInterval,
    expectedRevision: 1,
    lifecycle: 'ACTIVE',
    principalId: actorId,
    reason: 'Remove the previously bound channel',
    recordedAt: f.at,
    storefrontApplicationRef: secondAppRef,
  });
  expect((yield* f.current({ storefrontAppId: 'shop-b' })).outcome).toBe('NOT_CURRENT');
  const [privileges] = yield* f.admin.unsafe<{ readonly raw: boolean }>(
    "select has_table_privilege('ontos_runtime','storefront_registry.storefront_client_binding_revisions','UPDATE') as raw",
  );
  expect(privileges?.raw).toBe(false);
  return yield* Effect.void;
});

const holdActualSuspensionRace = Effect.fn('BindingTest.holdActualSuspensionRace')(function* holdActualSuspensionRace(
  f: BindingFixture,
) {
  const suspended = yield* Deferred.make<number>();
  const bindingStarted = yield* Deferred.make<number>();
  const releaseSuspension = yield* Deferred.make<null>();
  return yield* Effect.gen(function* checkActualSuspensionRace() {
    const suspension = yield* Effect.forkChild(
      f.db.withTransaction(
        Effect.gen(function* suspendBeforeBinding() {
          yield* f.call('revise_storefront_application', {
            actionInvocationId: ids[4],
            allowedChannels: ['B2C'],
            effectiveInterval: f.command.effectiveInterval,
            expectedRevision: 1,
            lifecycle: 'SUSPENDED',
            principalId: actorId,
            reason: 'Concurrent native suspension',
            recordedAt: f.at,
            storefrontApplicationRef: f.command.storefrontApplicationRef,
          });
          const [backend] = yield* f.db.unsafe<{ readonly pid: number }>('select pg_backend_pid() as pid');
          if (backend === undefined) {
            return yield* new BindingFixtureFailed({ reason: 'Missing suspension backend' });
          }
          yield* Deferred.succeed(suspended, backend.pid);
          yield* Deferred.await(releaseSuspension);
          return yield* Effect.void;
        }),
      ),
    );
    const holderPid = yield* Deferred.await(suspended);
    const binding = yield* Effect.forkChild(
      f.db.withTransaction(
        Effect.gen(function* bindWhileSuspensionIsUncommitted() {
          const [backend] = yield* f.db.unsafe<{ readonly pid: number }>('select pg_backend_pid() as pid');
          if (backend === undefined) {
            return yield* new BindingFixtureFailed({ reason: 'Missing binding backend' });
          }
          yield* Deferred.succeed(bindingStarted, backend.pid);
          return yield* f.call('configure_storefront_client_binding', {
            ...f.command,
            actionInvocationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            expectedRevision: 2,
          });
        }),
      ),
    );
    const waiterPid = yield* Deferred.await(bindingStarted);
    yield* TestClock.withLive(
      f.admin
        .unsafe<{ readonly blocked: boolean }>(
          `select $1::integer = any(pg_blocking_pids(pid)) and query like $3 as blocked from pg_stat_activity where pid = $2::integer`,
          [holderPid, waiterPid, '%configure_storefront_client_binding%'],
        )
        .pipe(Effect.repeat({ until: (rows) => rows[0]?.blocked === true }), Effect.timeout('5 seconds')),
    );
    yield* Deferred.succeed(releaseSuspension, null);
    yield* Fiber.join(suspension);
    yield* Schema.decodeUnknownEffect(applicationDeniedSchema)(yield* Fiber.join(binding));
  }).pipe(Effect.ensuring(Deferred.succeed(releaseSuspension, null)));
});

const nativeConnectionRaces = Effect.fn('BindingTest.nativeConnectionRaces')(function* nativeConnectionRaces(
  f: BindingFixture,
) {
  const creates = yield* Effect.all(
    [
      f.call('configure_storefront_client_binding', f.command),
      f.call('configure_storefront_client_binding', f.command),
    ],
    { concurrency: 2 },
  );
  const decodedCreates = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Union([writtenSchema, reusedSchema])))(
    creates,
  );
  expect(decodedCreates.filter(Schema.is(writtenSchema))).toHaveLength(1);
  expect(decodedCreates.filter(Schema.is(reusedSchema))).toHaveLength(1);
  for (const created of decodedCreates) {
    expect(created.revision).toBe(1);
  }
  const writes = yield* Effect.all(
    [
      f.call('configure_storefront_client_binding', {
        ...f.command,
        actionInvocationId: ids[2],
        expectedRevision: 1,
        status: 'REVOKED',
      }),
      f.call('configure_storefront_client_binding', {
        ...f.command,
        actionInvocationId: ids[3],
        allowedChannels: ['B2B'],
        expectedRevision: 1,
      }),
    ],
    { concurrency: 2 },
  );
  const decodedWrites = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Union([writtenSchema, revisionConflictSchema])),
  )(writes);
  const successful = decodedWrites.filter(Schema.is(writtenSchema));
  const conflicting = decodedWrites.filter(Schema.is(revisionConflictSchema));
  expect(successful).toHaveLength(1);
  expect(conflicting).toHaveLength(1);
  expect(successful[0]?.revision).toBe(2);
  expect(conflicting[0]?.actualRevision).toBe(2);
  expect((yield* f.current()).outcome).toBe('NOT_CURRENT');
  yield* holdActualSuspensionRace(f);
  expect((yield* f.current()).outcome).toBe('NOT_CURRENT');
});

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
);
it.layer(services, { excludeTestServices: true })('persistent Storefront client binding', (suite) => {
  suite.effect('Current exact scope, revocation, replay and explicit regrant survive native persistence', () =>
    fixture().pipe(Effect.flatMap(nativeCurrentLifecycle), TestClock.withLive, Effect.scoped),
  );
  suite.effect(
    'serializes competing writes and cannot retain Current after racing application suspension or binding revoke',
    () => fixture().pipe(Effect.flatMap(nativeConnectionRaces), TestClock.withLive, Effect.scoped),
  );
});
