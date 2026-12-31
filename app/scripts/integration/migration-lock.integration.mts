// Run with node against a fresh disposable PostgreSQL 18 cluster, never a shared integration database.
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Config, Deferred, Layer, Effect, Fiber, FileSystem, Redacted, Schedule, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { migrateOwnerFolder } from '../migration-convergence.mts';

const check = (ok: boolean, reason: string) => (ok ? Effect.void : Effect.fail(new Error(reason)));
const proof = Effect.gen(function* migrationLockProof() {
  yield* Config.schema(Schema.Literals(['owned-postgres18']), 'MIGRATION_EQUIVALENCE_TEST_SANDBOX');
  const url = yield* Config.Redacted('MIGRATION_EQUIVALENCE_TEST_DATABASE_URL');
  const endpoint = new URL(Redacted.value(url));
  yield* check(
    endpoint.hostname === '127.0.0.1' && endpoint.pathname === '/postgres',
    'Disposable loopback cluster required',
  );
  const db = yield* PgClient.PgClient;
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped();
  const name = '20261231000000_lock';
  yield* fs.makeDirectory(`${folder}/${name}`);
  const write = (ddl: string) =>
    fs.writeFileString(`${folder}/${name}/migration.sql`, `select nextval('lock_attempts'); ${ddl}`);
  const run = (journal: string) => migrateOwnerFolder(folder, journal);
  yield* db`create role migration_lock_reader`;
  yield* db`create sequence lock_attempts`;
  yield* db`create table lock_probe(id int primary key)`;
  yield* db`insert into lock_probe values(1)`;
  const alter = 'alter table lock_probe add column applied int;';
  yield* write(alter);
  const lock = Effect.gen(function* acquire() {
    const ready = yield* Deferred.make<boolean>();
    const holder = yield* db
      .withTransaction(
        Effect.gen(function* holdRow() {
          yield* db`set local application_name='import-test'`;
          yield* db`select id from lock_probe for update`;
          yield* Deferred.succeed(ready, true);
          yield* Effect.never;
        }),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(ready).pipe(Effect.timeout('5 seconds'));
    return holder;
  });
  const holder = yield* lock;
  const migration = yield* run('lock_success').pipe(Effect.forkScoped);
  yield* Effect.repeat(
    db`select 1 from pg_stat_activity where application_name='import-test' and pid in (select unnest(pg_blocking_pids(pid)) from pg_stat_activity)`,
    { schedule: Schedule.spaced('50 millis'), until: (rows) => rows.length > 0 },
  ).pipe(Effect.timeout('5 seconds'));
  yield* db`select * from lock_probe`.pipe(Effect.timeout('5500 millis'));
  yield* Fiber.interrupt(holder);
  yield* Fiber.join(migration);
  yield* run('lock_success');
  const [receipt] = yield* db<{ n: number }>`select count(*)::int as n from drizzle.lock_success`;
  yield* check(receipt?.n === 1, 'Expected one journal entry');
  const failure = (ddl: string, state: string, attempts: number) =>
    Effect.gen(function* failedMigration() {
      yield* write(ddl);
      yield* db`alter sequence lock_attempts restart with 1`;
      const error = yield* Effect.flip(run('lock_failure'));
      yield* check(error.message.includes(state), error.message);
      const [counter] = yield* db<{ n: number }>`select last_value::int as n from lock_attempts`;
      yield* check(counter?.n === attempts, `Unexpected attempt count for ${state}`);
    });
  yield* failure('alter table lock_probe nonsense;', '42601', 1);
  yield* failure(`set local role migration_lock_reader; ${alter}`, '42501', 1);
  yield* failure('insert into lock_probe values(1);', '23505', 1);
  // A statement timeout no longer than the lock timeout reports 57014 for the same wait.
  yield* write("set local statement_timeout = '1s'; alter table lock_probe add column hidden int;");
  yield* db`alter sequence lock_attempts restart with 1`;
  const hidingHolder = yield* lock;
  const hidden = yield* run('lock_hidden').pipe(Effect.forkScoped);
  yield* Effect.sleep('3 seconds');
  yield* Fiber.interrupt(hidingHolder);
  yield* Fiber.join(hidden);
  const [retried] = yield* db<{ n: number }>`select last_value::int as n from lock_attempts`;
  yield* check(retried?.n === 2, 'Expected the hidden lock wait to be retried once');
  // An earlier migration that resets the limit must not leave the next one waiting without end.
  yield* fs.makeDirectory(`${folder}/20261230000000_reset`);
  yield* fs.writeFileString(`${folder}/20261230000000_reset/migration.sql`, 'SET LOCAL lock_timeout TO DEFAULT;');
  yield* lock;
  yield* failure(
    'alter table lock_probe add column permanent int;',
    'migration lock budget exhausted (SQLSTATE 55P03)',
    6,
  );
});
NodeRuntime.runMain(
  Layer.effectDiscard(proof.pipe(Effect.timeout('4 minutes'))).pipe(
    Layer.provide(
      Layer.merge(
        NodeServices.layer,
        PgClient.layerConfig({
          maxConnections: Config.succeed(5),
          url: Config.Redacted('MIGRATION_EQUIVALENCE_TEST_DATABASE_URL'),
        }),
      ),
    ),
    Layer.provide(Reactivity.layer),
    Layer.build,
    Effect.scoped,
  ),
);
