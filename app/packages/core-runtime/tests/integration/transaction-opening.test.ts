import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { isSqlError } from 'effect/sql/SqlError';

import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { DatabasePoolRegistryLive, DatabasePools, openDatabaseClient } from '../../src/db/database-client.ts';
import { DATABASE_POOLS, configureDatabasePool } from '../../src/db/pool-configuration.ts';
import { makeTestPgClient } from '../support/database.ts';

/** The process-shared client over exactly one session: whatever a transaction leaves behind meets the next statement. */
const oneSessionClient = Effect.gen(function* openOneSessionClient() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const configuration = yield* configureDatabasePool(
    Redacted.make(connections.runtime.connectionString),
    DATABASE_POOLS.ownerRequest,
  ).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        ONTOS_DATABASE_POOL_MAX_CONNECTIONS: '1',
        ONTOS_DATABASE_POOL_SHARED: 'true',
      }),
    ),
  );
  const registry = Context.get(
    yield* Layer.build(DatabasePoolRegistryLive.pipe(Layer.provide(Reactivity.layer))),
    DatabasePools,
  );
  const client = yield* openDatabaseClient(configuration).pipe(
    Effect.provideService(DatabasePools, registry),
    Effect.provideService(Reactivity.Reactivity, yield* Reactivity.make),
  );
  return { admin: yield* makeTestPgClient(connections.admin.connectionString), client };
});

type OneSessionClient = Effect.Success<typeof oneSessionClient>['client'];

/** Outside a transaction every statement starts its own, so `now()` moves between two; nor is a scope left over. */
const expectCleanSession = Effect.fnUntraced(function* expectCleanSession(client: OneSessionClient) {
  const [before] = yield* client.unsafe<{ started: string }>('select now()::text as started');
  yield* client.unsafe('select pg_sleep(0.002)');
  const rows = yield* client.unsafe(
    `select now() > $1::timestamptz as outside, coalesce(current_setting('ontos.tenant_id', true), '') as tenant`,
    [before?.started],
  );
  expect(rows).toEqual([{ outside: true, tenant: '' }]);
});

const sqlStateOf = (exit: Exit.Exit<unknown, unknown>): string => {
  const error = exit.pipe(Exit.findErrorOption, Option.getOrUndefined);
  return isSqlError(error) ? JSON.stringify(error.reason.cause) : '';
};

type Admin = Effect.Success<typeof oneSessionClient>['admin'];

/** Asks PostgreSQL until `condition` holds; the server itself waits between two questions. */
const awaitOnServer = Effect.fnUntraced(function* awaitOnServer(
  admin: Admin,
  condition: string,
  params: readonly unknown[],
) {
  let held = false;
  for (let attempt = 0; attempt < 500 && !held; attempt += 1) {
    const [row] = yield* admin.unsafe<{ held: boolean }>(`select (${condition}) as held`, params);
    held = row?.held === true;
    if (!held) {
      yield* admin.unsafe('select pg_sleep(0.02)');
    }
  }
  expect(held).toBe(true);
});

/** Runs a statement that would take 30 s and interrupts it once the server executes it. */
const interruptedSleep = Effect.fnUntraced(function* interruptedSleep(admin: Admin, client: OneSessionClient) {
  const marker = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
  const sleeping = yield* Effect.forkChild(client.unsafe(`select pg_sleep(30) as "${marker}"`));
  yield* awaitOnServer(
    admin,
    `exists (select 1 from pg_stat_activity where pid <> pg_backend_pid() and state = 'active'
       and position($1::text in query) > 0)`,
    [marker],
  );
  yield* Fiber.interrupt(sleeping);
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('transaction opening on PostgreSQL', (suite) => {
  suite.effect('applies the level and mode BEGIN carries to the statement that travels with it', () =>
    Effect.gen(function* levelAndMode() {
      const { client } = yield* oneSessionClient;
      const settings = `select current_setting('transaction_isolation') as level, current_setting('transaction_read_only') as mode`;
      const begin = Effect.provideService(
        SqlClient.BeginTransaction,
        'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
      );
      expect(yield* client.withTransaction(client.unsafe(settings)).pipe(begin)).toEqual([
        { level: 'repeatable read', mode: 'on' },
      ]);
      expect(yield* client.withTransaction(client.unsafe(settings).values).pipe(begin)).toEqual([
        ['repeatable read', 'on'],
      ]);
      expect(yield* client.withTransaction(client.unsafe(settings))).toEqual([
        { level: 'read committed', mode: 'off' },
      ]);
      yield* expectCleanSession(client);
    }).pipe(Effect.scoped),
  );

  suite.effect('keeps a scope installed by the first statement for that transaction only', () =>
    Effect.gen(function* localScope() {
      const { client } = yield* oneSessionClient;
      const tenant = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
      const read = client.unsafe(`select current_setting('ontos.tenant_id', true) as tenant, now()::text as started`);
      const seen = yield* client.withTransaction(
        client
          .unsafe(`select set_config('ontos.tenant_id', $1, true)`, [tenant])
          .pipe(Effect.andThen(Effect.all([read, read, read], { concurrency: 'unbounded' }))),
      );
      expect(new Set(seen.flat().map((row) => JSON.stringify(row))).size).toBe(1);
      expect(seen[0]).toMatchObject([{ tenant }]);
      yield* expectCleanSession(client);

      const failed = yield* Effect.exit(
        client.withTransaction(
          client
            .unsafe(`select set_config('ontos.tenant_id', $1, true)`, [tenant])
            .pipe(Effect.andThen(client.unsafe('select 1 / 0'))),
        ),
      );
      expect(Exit.isFailure(failed)).toBe(true);
      yield* expectCleanSession(client);
    }).pipe(Effect.scoped),
  );

  suite.effect('rolls back a failed first statement, keeps its own error and never commits past it', () =>
    Effect.gen(function* failedFirst() {
      const { client } = yield* oneSessionClient;
      const failed = yield* Effect.exit(client.withTransaction(client.unsafe('select 1 / $1::int', [0])));
      expect(sqlStateOf(failed)).toContain('22012');
      yield* expectCleanSession(client);

      const swallowed = yield* Effect.exit(
        client.withTransaction(
          Effect.gen(function* swallowFailure() {
            yield* Effect.ignore(client.unsafe('select 1 / 0'));
            const next = yield* Effect.exit(client.unsafe('select 1'));
            expect(sqlStateOf(next)).toContain('25P02');
          }),
        ),
      );
      expect(Option.getOrUndefined(Exit.findErrorOption(swallowed))).toMatchObject({ reason: { operation: 'commit' } });
      yield* expectCleanSession(client);
    }).pipe(Effect.scoped),
  );

  suite.effect('returns no open transaction after an interrupted, timed out or disconnected first statement', () =>
    Effect.gen(function* brokenFirst() {
      const { admin, client } = yield* oneSessionClient;
      const interrupted = yield* Effect.exit(
        client.withTransaction(interruptedSleep(admin, client).pipe(Effect.andThen(Effect.interrupt))),
      );
      expect(Exit.isFailure(interrupted)).toBe(true);
      yield* expectCleanSession(client);

      // The body outlives its first statement: nothing after it may run on its own or commit.
      const continued = yield* Effect.exit(
        client.withTransaction(
          interruptedSleep(admin, client).pipe(Effect.andThen(client.unsafe('select 1 as after'))),
        ),
      );
      expect(Exit.isFailure(continued)).toBe(true);
      yield* expectCleanSession(client);

      const timedOut = yield* Effect.exit(
        client.withTransaction(
          client
            .unsafe(`set local statement_timeout = '100ms'`)
            .pipe(Effect.andThen(client.unsafe('select pg_sleep(30)'))),
        ),
      );
      expect(sqlStateOf(timedOut)).toContain('57014');
      yield* expectCleanSession(client);

      const dropped = yield* Effect.exit(
        client.withTransaction(client.unsafe('select pg_terminate_backend(pg_backend_pid())')),
      );
      expect(Exit.isFailure(dropped)).toBe(true);
      yield* expectCleanSession(client);
    }).pipe(Effect.scoped),
  );

  suite.effect('opens the transaction with a savepoint and keeps the outer work when only that fails', () =>
    Effect.gen(function* savepointFirst() {
      const { client } = yield* oneSessionClient;
      const rows = yield* client.withTransaction(
        Effect.gen(function* recoverNested() {
          yield* Effect.ignore(
            client.withTransaction(
              client
                .unsafe(`select set_config('ontos.tenant_id', 'nested', true)`)
                .pipe(Effect.andThen(client.unsafe('select 1 / 0'))),
            ),
          );
          return yield* client.unsafe(`select coalesce(current_setting('ontos.tenant_id', true), '') as tenant`);
        }),
      );
      expect(rows).toEqual([{ tenant: '' }]);
      yield* expectCleanSession(client);
    }).pipe(Effect.scoped),
  );

  suite.effect(
    'holds a lock taken by the first statement to the end, and reads after the wait what the holder wrote',
    () =>
      Effect.gen(function* lockFirst() {
        const { admin, client } = yield* oneSessionClient;
        const tenantId = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
        const key = `transaction-opening:${tenantId}`;
        yield* Effect.addFinalizer(() =>
          admin.unsafe('delete from core.tenants where tenant_id = $1', [tenantId]).pipe(Effect.orDie),
        );
        const tryLock = admin
          .unsafe<{ free: boolean }>('select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as free', [key])
          .pipe(Effect.map(([row]) => row?.free));
        const locked = yield* Deferred.make<boolean>();
        const lockThenRead = Effect.gen(function* lockThenRead() {
          yield* client.unsafe(
            `select set_config('ontos.tenant_id', $1, true), pg_advisory_xact_lock_shared(hashtextextended($2, 0))`,
            [tenantId, key],
          );
          const rows = yield* client.unsafe('select tenant_id from core.tenants where tenant_id = $1', [tenantId]);
          return { free: yield* tryLock, rows };
        });
        const reader = yield* Deferred.await(locked).pipe(
          Effect.andThen(client.withTransaction(lockThenRead)),
          Effect.forkScoped,
        );
        yield* admin.withTransaction(
          Effect.gen(function* publishWhileReaderWaits() {
            yield* admin.unsafe('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
            yield* Deferred.succeed(locked, true);
            yield* awaitOnServer(
              admin,
              `exists (select 1 from pg_locks where locktype = 'advisory' and not granted
               and pg_backend_pid() = any(pg_blocking_pids(pid)))`,
              [],
            );
            yield* admin.unsafe(
              `insert into core.tenants (tenant_id, slug, name, status, default_locale)
             values ($1, $2, 'Transaction opening', 'active', 'en')`,
              [tenantId, `opening-${tenantId}`],
            );
          }),
        );
        expect(yield* Fiber.join(reader)).toEqual({ free: false, rows: [{ tenant_id: tenantId }] });
        expect(yield* tryLock).toBe(true);
        yield* expectCleanSession(client);
      }).pipe(Effect.scoped),
  );
});
