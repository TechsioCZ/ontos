import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Config, Deferred, Effect, Fiber, FileSystem, Layer, Redacted, Schedule, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { makeTestPgSession } from '../../packages/core-runtime/tests/support/database.ts';
import { migrateOwnerFolder } from '../migration-convergence.mts';

/** Explicit disposable loopback cluster only; never consult workspace configuration or dotenv. */
const testUrl = Config.schema(Schema.Redacted(Schema.String), 'MIGRATION_EQUIVALENCE_TEST_DATABASE_URL');
const fixtureMarker = Config.schema(Schema.Literals(['owned-postgres18']), 'MIGRATION_EQUIVALENCE_TEST_SANDBOX');

/** A database and a role of this test alone on the job's own cluster, dropped with the scope. */
const ownDatabase = Effect.gen(function* acquireOwnDatabase() {
  yield* fixtureMarker;
  const baseUrl = new URL(Redacted.value(yield* testUrl));
  expect(['localhost', '127.0.0.1']).toContain(baseUrl.hostname);
  expect(baseUrl.pathname).toBe('/postgres');
  const admin = yield* makeTestPgSession(baseUrl.href);
  const crypto = yield* SecureRandom.SecureRandom;
  const name = `migration_lock_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  yield* Effect.acquireRelease(admin.unsafe(`create role "${name}"`), () =>
    admin.unsafe(`drop role "${name}"`).pipe(Effect.orDie),
  );
  yield* Effect.acquireRelease(admin.unsafe(`create database "${name}"`), () =>
    admin.unsafe(`drop database "${name}" with (force)`).pipe(Effect.orDie),
  );
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  // Three connections, as in a release: one imports, one migrates, one reads.
  return {
    db: yield* makeTestPgSession(url.href),
    importer: yield* makeTestPgSession(url.href),
    migrator: yield* makeTestPgSession(url.href),
    role: name,
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer), { excludeTestServices: true })((suite) => {
  suite.effect(
    'an owner migration that waits for a lock lets readers through and is tried again; any other failure is final',
    () =>
      Effect.scoped(
        Effect.gen(function* migrationLockProof() {
          const { db, importer, migrator, role } = yield* ownDatabase;
          const fs = yield* FileSystem.FileSystem;
          const folder = yield* fs.makeTempDirectoryScoped();
          const name = '20261231000000_lock';
          yield* fs.makeDirectory(`${folder}/${name}`);
          // A sequence keeps its count when a transaction rolls back, so it counts the attempts.
          const write = (ddl: string) =>
            fs.writeFileString(`${folder}/${name}/migration.sql`, `select nextval('lock_attempts'); ${ddl}`);
          const run = (journal: string) =>
            migrateOwnerFolder(folder, journal).pipe(Effect.provideService(PgClient.PgClient, migrator));
          yield* db`create sequence lock_attempts`;
          yield* db`create table lock_probe(id int primary key)`;
          yield* db`insert into lock_probe values(1)`;
          const alter = 'alter table lock_probe add column applied int;';
          yield* write(alter);
          /** Another session's open transaction that holds one row, as an import does. */
          const holdTheRow = Effect.gen(function* holdTheRow() {
            const ready = yield* Deferred.make<boolean>();
            const holder = yield* importer
              .withTransaction(
                Effect.gen(function* holdRow() {
                  yield* importer`set local application_name='import-test'`;
                  yield* importer`select id from lock_probe for update`;
                  yield* Deferred.succeed(ready, true);
                  return yield* Effect.never;
                }),
              )
              .pipe(Effect.forkScoped);
            yield* Deferred.await(ready).pipe(Effect.timeout('5 seconds'));
            return holder;
          });

          const holder = yield* holdTheRow;
          const migration = yield* run('lock_success').pipe(Effect.forkScoped);
          yield* Effect.repeat(
            db`select 1 from pg_stat_activity where application_name='import-test' and pid in (select unnest(pg_blocking_pids(pid)) from pg_stat_activity)`,
            { schedule: Schedule.spaced('50 millis'), until: (rows) => rows.length > 0 },
          ).pipe(Effect.timeout('5 seconds'));
          // A reader behind the waiting migration is served once that wait ends.
          yield* db`select * from lock_probe`.pipe(Effect.timeout('5500 millis'));
          yield* Fiber.interrupt(holder);
          yield* Fiber.join(migration);
          yield* run('lock_success');
          expect(yield* db`select count(*)::int as n from drizzle.lock_success`).toEqual([{ n: 1 }]);

          const expectFailure = Effect.fnUntraced(function* expectFailure(
            ddl: string,
            state: string,
            attempts: number,
          ) {
            yield* write(ddl);
            yield* db`alter sequence lock_attempts restart with 1`;
            const error = yield* Effect.flip(run('lock_failure'));
            expect(error.message).toContain(state);
            expect(yield* db`select last_value::int as n from lock_attempts`, state).toEqual([{ n: attempts }]);
          });
          yield* expectFailure('alter table lock_probe nonsense;', '42601', 1);
          yield* expectFailure(`set local role "${role}"; ${alter}`, '42501', 1);
          yield* expectFailure('insert into lock_probe values(1);', '23505', 1);

          // A statement timeout no longer than the lock timeout reports 57014 for the same wait.
          yield* write("set local statement_timeout = '1s'; alter table lock_probe add column hidden int;");
          yield* db`alter sequence lock_attempts restart with 1`;
          const hidingHolder = yield* holdTheRow;
          const hidden = yield* run('lock_hidden').pipe(Effect.forkScoped);
          yield* Effect.sleep('3 seconds');
          yield* Fiber.interrupt(hidingHolder);
          yield* Fiber.join(hidden);
          expect(yield* db`select last_value::int as n from lock_attempts`).toEqual([{ n: 2 }]);

          // An earlier migration that resets the limit must not leave the next one waiting without end.
          yield* fs.makeDirectory(`${folder}/20261230000000_reset`);
          yield* fs.writeFileString(
            `${folder}/20261230000000_reset/migration.sql`,
            'SET LOCAL lock_timeout TO DEFAULT;',
          );
          yield* holdTheRow;
          yield* expectFailure(
            'alter table lock_probe add column permanent int;',
            'migration lock budget exhausted (SQLSTATE 55P03)',
            6,
          );
        }),
      ),
    240_000,
  );
});
