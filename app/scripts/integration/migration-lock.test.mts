import { fileURLToPath } from 'node:url';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Config, Deferred, Effect, Fiber, FileSystem, Layer, Redacted, Ref, Schedule, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { makeTestPgSession } from '../../packages/core-runtime/tests/support/database.ts';
import { buildLiveIndex } from '../migration-convergence-live-index.mts';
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
    url: url.href,
  };
});

const AUTH_HISTORY = fileURLToPath(new URL('../../apps/shell-super-app/drizzle-auth', import.meta.url));
const CREDENTIAL_EVENTS = '20270101224205_staff-credential-events';

/** The Auth database as the release finds it, with one signed-in person, and the migration still to come. */
const authBeforeCredentialEvents = Effect.gen(function* authBeforeCredentialEvents() {
  const connections = yield* ownDatabase;
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped();
  yield* fs.copy(AUTH_HISTORY, folder, { overwrite: true });
  yield* fs.remove(`${folder}/${CREDENTIAL_EVENTS}`, { recursive: true });
  const migrate = (from: string) =>
    migrateOwnerFolder(from, '__drizzle_migrations_auth').pipe(
      Effect.provideService(PgClient.PgClient, connections.migrator),
    );
  yield* migrate(folder);
  const { db } = connections;
  yield* db`insert into auth."user" (id, name, email) values ('person', 'Person', 'person@example.test')`;
  yield* db`insert into auth.account (id, account_id, provider_id, user_id, password, updated_at)
    values ('credential', 'person', 'credential', 'person', 'hash', now())`;
  yield* db`insert into auth.session (id, token, user_id, expires_at, updated_at)
    values ('open', 'open', 'person', now() + interval '1 hour', now())`;
  return { ...connections, migration: migrate(AUTH_HISTORY) };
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
    300_000,
  );

  suite.effect(
    'an index of a table in use is built while imports go on writing, and a cut-off build starts again',
    () =>
      Effect.scoped(
        Effect.gen(function* liveIndexProof() {
          const { db, importer, migrator } = yield* ownDatabase;
          const index = { keys: '(id)', name: 'live_probe_ix', schema: 'public', table: 'live_probe' };
          const build = buildLiveIndex(index).pipe(Effect.provideService(PgClient.PgClient, migrator));
          const valid = db`select indisvalid as valid from pg_index where indexrelid = to_regclass('public.live_probe_ix')`;
          expect(yield* build).toBe('no table yet');
          yield* db`create table live_probe(id int)`;
          yield* db`insert into live_probe values (1), (1)`;

          const ready = yield* Deferred.make<boolean>();
          const finish = yield* Deferred.make<boolean>();
          const writing = yield* importer
            .withTransaction(
              Effect.gen(function* openImport() {
                yield* importer`insert into live_probe values (2)`;
                yield* Deferred.succeed(ready, true);
                yield* Deferred.await(finish);
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(ready);
          const building = yield* build.pipe(Effect.forkScoped);
          yield* Effect.repeat(valid, {
            schedule: Schedule.spaced('20 millis'),
            until: (rows) => rows.length > 0,
          }).pipe(Effect.timeout('5 seconds'));
          // The build waits for the open import; a new one does not wait for the build.
          yield* db`insert into live_probe values (3)`.pipe(Effect.timeout('1 second'));
          expect(yield* valid).toEqual([{ valid: false }]);
          yield* Deferred.succeed(finish, true);
          yield* Fiber.join(writing);
          expect(yield* Fiber.join(building)).toBe('built');
          expect(yield* valid).toEqual([{ valid: true }]);
          expect(yield* build).toBe('present');

          // What a build that was cut off leaves behind: an index no query uses.
          yield* db`drop index live_probe_ix`;
          yield* db`create unique index concurrently live_probe_ix on live_probe (id)`.pipe(Effect.flip);
          expect(yield* valid).toEqual([{ valid: false }]);
          expect(yield* build).toBe('built');
          expect(yield* valid).toEqual([{ valid: true }]);
        }),
      ),
  );

  suite.effect(
    'the staff credential migration waits for a session in use without taking what that session needs next',
    () =>
      Effect.scoped(
        Effect.gen(function* credentialMigrationOrder() {
          const { db, importer, migration } = yield* authBeforeCredentialEvents;
          const refreshed = yield* Deferred.make<boolean>();
          const revoke = yield* Deferred.make<boolean>();
          // A refresh locks the session; the revocation after it also writes the trail the migration alters.
          const revocation = yield* importer
            .withTransaction(
              Effect.gen(function* refreshThenRevoke() {
                yield* importer`update auth.session set updated_at = now() where id = 'open'`;
                yield* Deferred.succeed(refreshed, true);
                yield* Deferred.await(revoke);
                yield* importer`delete from auth.session where id = 'open'`;
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(refreshed);
          const migrating = yield* migration.pipe(Effect.forkScoped);
          yield* Effect.repeat(
            db`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
            { schedule: Schedule.spaced('20 millis'), until: (rows) => rows.length > 0 },
          ).pipe(Effect.timeout('5 seconds'));
          // Signed-in people are still served while the migration waits.
          yield* db`select id from auth.session where token = 'open'`.pipe(Effect.timeout('1 second'));
          yield* Deferred.succeed(revoke, true);
          yield* Fiber.join(revocation);
          yield* Fiber.join(migrating);
          expect(
            yield* db`select pg_stat_force_next_flush()::text as flushed, deadlocks::int as n
              from pg_stat_database where datname = current_database()`,
          ).toMatchObject([{ n: 0 }]);
          expect(yield* db`select kind from auth.staff_security_events where kind = 'session_deleted'`).toHaveLength(1);
          yield* db`update auth.account set password = 'next' where id = 'credential'`;
          expect(yield* db`select kind from auth.staff_security_events where kind = 'credential_changed'`).toHaveLength(
            1,
          );
        }),
      ),
    60_000,
  );

  suite.effect(
    'the staff credential migration goes through continuous sign-ins, refreshes and revocations',
    () =>
      Effect.scoped(
        Effect.gen(function* credentialMigrationUnderTraffic() {
          const { db, migration, url } = yield* authBeforeCredentialEvents;
          const done = yield* Ref.make(false);
          const served = yield* Ref.make(0);
          const traffic = yield* Effect.forEach(
            Array.from({ length: 8 }, (_, worker) => worker),
            Effect.fnUntraced(function* serve(worker) {
              const client = yield* makeTestPgSession(url);
              let turn = 0;
              while (!(yield* Ref.get(done))) {
                turn += 1;
                const id = `${worker}-${turn}`;
                yield* client.withTransaction(
                  Effect.gen(function* signIn() {
                    yield* client`select password from auth.account where id = 'credential' for share`;
                    yield* client`insert into auth.session (id, token, user_id, expires_at, updated_at)
                      values (${id}, ${id}, 'person', now() + interval '1 hour', now())`;
                  }),
                );
                yield* client.withTransaction(
                  Effect.gen(function* refreshAndRevoke() {
                    yield* client`update auth.session set updated_at = now() where id = ${id}`;
                    yield* client`delete from auth.session where id = ${id}`;
                  }),
                );
                yield* Ref.update(served, (count) => count + 1);
              }
            }),
            { concurrency: 'unbounded', discard: true },
          ).pipe(Effect.forkScoped);
          const progress = (turns: number) =>
            Effect.repeat(Ref.get(served), {
              schedule: Schedule.spaced('20 millis'),
              until: (count) => count >= turns,
            }).pipe(Effect.timeout('20 seconds'));
          yield* progress(200);
          yield* migration;
          yield* progress((yield* Ref.get(served)) + 200);
          yield* Ref.set(done, true);
          // A deadlock or any other refused statement of a person would fail this join.
          yield* Fiber.join(traffic);
          const turns = yield* Ref.get(served);
          expect(
            yield* db`select kind, count(*)::int as n from auth.staff_security_events
              where session_id <> 'open' group by kind order by kind`,
          ).toEqual([
            { kind: 'session_created', n: turns },
            { kind: 'session_deleted', n: turns },
          ]);
        }),
      ),
    120_000,
  );
});
