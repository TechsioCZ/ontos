import { randomUUID } from 'node:crypto';
import { Deferred, Effect, Exit, Fiber, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from '../application-composition-authority-publication.mts';
import { PUBLICATION_LOCK_KEY } from '../application-composition-publication-backend.mts';
import {
  MigrationFenceError,
  withMigrationAttempt,
  withMigrationWriter,
} from '../application-migration-writer-fence.mts';

const lock = `select pg_try_advisory_lock(${PUBLICATION_LOCK_KEY})`;
const unlock = `select pg_advisory_unlock(${PUBLICATION_LOCK_KEY})`;
const reserve = Effect.gen(function* reserveBackend() {
  const database = yield* CoreDatabase;
  return yield* database.executor.$client.reserve;
});

for (const mode of ['transaction', 'session'] as const) {
  for (const changeRevision of [false, true]) {
    it.live(`drains an orphaned ${mode} writer before a ${changeRevision ? 'changed' : 'same'} revision retry`, () =>
      Effect.scoped(
        Effect.gen(function* fence() {
          // The operator pool has two slots. Give the doomed publisher its own pool.
          const publisher = yield* reserve;
          expect(yield* publisher.executeValues(lock, [])).toEqual([[true]]);
          const [identity] = yield* publisher.executeValues(
            'select pid, backend_start::text from pg_stat_activity where pid = pg_backend_pid()',
            [],
          );
          const [pid, started] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Int, Schema.String]))(identity);
          const issued = yield* Deferred.make<string>();
          const original = yield* withMigrationAttempt(publisher, (attempt) =>
            Deferred.succeed(issued, attempt).pipe(Effect.andThen(Effect.never)),
          ).pipe(Effect.exit, Effect.forkChild);
          const stale = yield* Deferred.await(issued);
          yield* Effect.scoped(
            Effect.gen(function* independentSessions() {
              const writer = yield* reserve;
              const successor = yield* reserve;
              const revision = randomUUID();
              const next = changeRevision ? randomUUID() : revision;
              yield* writer.executeValues('create temporary table fence_writes (id serial, revision text)', []);
              const write = (value: string) =>
                writer.executeValues('insert into fence_writes (revision) values ($1)', [value]);
              const admitted = yield* Deferred.make<boolean>();
              const finish = yield* Deferred.make<boolean>();
              const transaction = <A, E, R>(work: Effect.Effect<A, E, R>) =>
                mode === 'session'
                  ? work
                  : Effect.acquireUseRelease(
                      writer.executeValues('begin', []),
                      () => work,
                      (_, exit) =>
                        writer.executeValues(Exit.isSuccess(exit) ? 'commit' : 'rollback', []).pipe(Effect.orDie),
                    );
              const active = yield* transaction(
                withMigrationWriter(
                  writer,
                  stale,
                  mode,
                  Effect.gen(function* admittedWork() {
                    yield* Deferred.succeed(admitted, true);
                    yield* Deferred.await(finish);
                    yield* write(revision);
                  }),
                ),
              ).pipe(Effect.forkChild);
              yield* Deferred.await(admitted);
              expect(
                yield* successor.executeValues(
                  `select pg_terminate_backend(a.pid, 2000) from pg_stat_activity a
            where a.pid = $1 and a.pid <> pg_backend_pid() and a.backend_start = $2::timestamptz
            and a.datname = current_database() and a.usename = current_user
            and exists (select from pg_locks l where l.pid = a.pid and l.locktype = 'advisory'
              and l.granted and l.mode = 'ExclusiveLock' and l.objsubid = 1
              and l.classid::bigint = ((${PUBLICATION_LOCK_KEY} >> 32) & 4294967295)
              and l.objid::bigint = (${PUBLICATION_LOCK_KEY} & 4294967295))`,
                  [pid, started],
                ),
              ).toEqual([[true]]);
              expect(yield* successor.executeValues(lock, [])).toEqual([[true]]);
              yield* Effect.addFinalizer(() => successor.executeValues(unlock, []).pipe(Effect.orDie));
              const denied = yield* Deferred.make<boolean>();
              let entered = false;
              let invoked = false;
              const lateWrite = Effect.suspend(() => {
                invoked = true;
                return write(revision);
              });
              // Observe an actual failed gate acquisition rather than guessing how long a retry takes.
              const retry = yield* withMigrationAttempt(
                {
                  executeValues: (sql, params) =>
                    successor
                      .executeValues(sql, params)
                      .pipe(
                        Effect.tap((rows) => (rows[0]?.[0] === false ? Deferred.succeed(denied, true) : Effect.void)),
                      ),
                },
                (attempt) =>
                  Effect.gen(function* retryWork() {
                    entered = true;
                    expect(attempt).not.toBe(stale);
                    yield* Fiber.join(active);

                    const rejected = yield* transaction(withMigrationWriter(writer, stale, mode, lateWrite)).pipe(
                      Effect.flip,
                    );
                    expect(rejected).toBeInstanceOf(MigrationFenceError);
                    expect(invoked).toBe(false);
                    yield* transaction(withMigrationWriter(writer, attempt, mode, write(next)));
                  }),
              ).pipe(Effect.forkChild);
              yield* Deferred.await(denied);
              expect(entered).toBe(false);
              yield* Deferred.succeed(finish, true);
              yield* Fiber.join(retry);
              expect(yield* writer.executeValues('select revision from fence_writes order by id', [])).toEqual([
                [revision],
                [next],
              ]);
              yield* Fiber.interrupt(original);
            }),
          ).pipe(Effect.provide(ApplicationCompositionAuthorityAdminDatabaseLive));
        }),
      ).pipe(Effect.provide(ApplicationCompositionAuthorityAdminDatabaseLive), Effect.timeout('15 seconds')),
    );
  }
}
