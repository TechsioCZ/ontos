import { randomBytes } from 'node:crypto';
import { Data, Effect } from 'effect';
import type { Connection } from 'effect/sql/SqlConnection';
import { PUBLICATION_LOCK_KEY } from './application-composition-publication-backend.mts';

// Two-int advisory keys never alias the single-bigint publication lock. Four
// independently tagged words preserve the whole random identity (including order).
const gate = '1879048192, 0';
const slots = [1_879_048_193, 1_879_048_194, 1_879_048_195, 1_879_048_196];
const locks = `with held as materialized (select pid, classid, objid, objsubid, mode from pg_catalog.pg_locks
 where locktype = 'advisory' and granted and database = (select oid from pg_catalog.pg_database where datname = current_database()))`;
const publisher = `p.objsubid = 1 and p.mode = 'ExclusiveLock'
 and p.classid = ((${PUBLICATION_LOCK_KEY} >> 32) & 4294967295)::oid
 and p.objid = (${PUBLICATION_LOCK_KEY} & 4294967295)::oid`;
const ownsPublication = `${locks} select exists(select from held p where ${publisher} and p.pid = pg_backend_pid())`;
const markerPredicate = slots
  .map(
    (slot, i) =>
      `and exists(select from held m where m.pid = p.pid and m.objsubid = 2 and m.mode = 'ExclusiveLock' and m.classid = ${slot} and m.objid = ($${i + 1}::bigint & 4294967295)::oid)`,
  )
  .join('\n');
const verify = `${locks} select exists(select from held p where ${publisher}
 and exists(select from held w where w.pid = pg_backend_pid() and w.mode = 'ShareLock' and w.objsubid = 2 and w.classid = 1879048192 and w.objid = 0)
 ${markerPredicate})`;

export class MigrationFenceError extends Data.TaggedError('MigrationFenceError') {
  override readonly message = 'Migration writer fence unavailable';
}
type Query = (sql: string, params: number[]) => Effect.Effect<boolean, MigrationFenceError>;
const reserved =
  (connection: Pick<Connection, 'executeValues'>): Query =>
  (sql, params) =>
    connection.executeValues(sql, params).pipe(
      Effect.map((rows) => rows[0]?.[0] === true),
      Effect.mapError(() => new MigrationFenceError()),
    );
const requireTrue = (result: boolean) => (result ? Effect.void : Effect.fail(new MigrationFenceError()));
const trySessionLock = (query: Query, sql: string, params: number[]) =>
  query(sql, params).pipe(
    Effect.tapError(() => query('select pg_terminate_backend(pg_backend_pid())', []).pipe(Effect.ignore)),
  );
const acquire = (query: Query, kind: 'exclusive' | 'session' | 'transaction') =>
  Effect.gen(function* acquireGate() {
    const fn = {
      exclusive: 'pg_try_advisory_lock',
      session: 'pg_try_advisory_lock_shared',
      transaction: 'pg_try_advisory_xact_lock_shared',
    }[kind];
    for (let retry = 0; retry < 300; retry += 1) {
      const sql = `select ${fn}(${gate})`;
      if (yield* kind === 'transaction' ? query(sql, []) : trySessionLock(query, sql, [])) {
        return yield* Effect.void;
      }
      yield* Effect.sleep('100 millis');
    }
    return yield* Effect.fail(new MigrationFenceError());
  });
// An ambiguous unlock must never return a potentially locked session to a pool.
const cleanup = (query: Query, release: Effect.Effect<void, MigrationFenceError>) =>
  release.pipe(
    Effect.catchTag('MigrationFenceError', (failure) =>
      query('select pg_terminate_backend(pg_backend_pid())', []).pipe(
        Effect.ignore,
        Effect.andThen(Effect.die(failure)),
      ),
    ),
  );
const unlock = (query: Query, shared: boolean) =>
  query(`select pg_advisory_unlock${shared ? '_shared' : ''}(${gate})`, []).pipe(Effect.flatMap(requireTrue));

/** On the reserved publisher, outside BEGIN. Returns only after all admitted writers drain and the attempt is revoked. */
export const withMigrationAttempt = <A, E, R>(
  connection: Pick<Connection, 'executeValues'>,
  writers: (attempt: string) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* publishAttempt() {
      const query = reserved(connection);
      const bytes = randomBytes(16);
      let gated = false;
      const installed: number[] = [];
      yield* Effect.acquireRelease(Effect.void, () =>
        cleanup(
          query,
          Effect.gen(function* revokeAttempt() {
            if (installed.length > 0 && !gated) {
              yield* acquire(query, 'exclusive');
              gated = true;
            }
            for (const [i, word] of installed.entries()) {
              yield* query(`select pg_advisory_unlock(${slots[i]}, $1::integer)`, [word]).pipe(
                Effect.flatMap(requireTrue),
              );
            }
            if (gated) {
              yield* unlock(query, false);
            }
          }),
        ),
      );
      yield* Effect.uninterruptible(
        Effect.gen(function* installAttempt() {
          yield* acquire(query, 'exclusive');
          gated = true;
          yield* query(ownsPublication, []).pipe(Effect.flatMap(requireTrue));
          for (const [i, slot] of slots.entries()) {
            const word = bytes.readInt32BE(i * 4);
            yield* trySessionLock(query, `select pg_try_advisory_lock(${slot}, $1::integer)`, [word]).pipe(
              Effect.flatMap(requireTrue),
            );
            installed.push(word);
          }
          yield* unlock(query, false);
          gated = false;
        }),
      );
      return yield* writers(bytes.toString('hex'));
    }),
  );

/** Transaction mode requires an existing transaction on this backend; its owner must roll back on failure. */
const writer = <A, E, R>(
  query: Query,
  attempt: string | undefined,
  mode: 'session' | 'transaction',
  work: Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* admitWriter() {
      if (attempt === undefined || !/^[0-9a-f]{32}$/u.test(attempt)) {
        return yield* Effect.fail(new MigrationFenceError());
      }
      const bytes = Buffer.from(attempt, 'hex');
      yield* mode === 'session'
        ? Effect.acquireRelease(acquire(query, mode), () => cleanup(query, unlock(query, true)))
        : acquire(query, mode);
      yield* query(
        verify,
        slots.map((_, i) => bytes.readInt32BE(i * 4)),
      ).pipe(Effect.flatMap(requireTrue));
      return yield* work;
    }),
  );
export const withMigrationWriter = <A, E, R>(
  connection: Pick<Connection, 'executeValues'>,
  attempt: string | undefined,
  mode: 'session' | 'transaction',
  work: Effect.Effect<A, E, R>,
) => writer(reserved(connection), attempt, mode, work);

/** A connected owner-resolved Client, never a Pool. */
export const withPgMigrationWriter = <A, E, R>(
  execute: (sql: string, params: number[]) => Promise<{ rows: object[] }>,
  attempt: string | undefined,
  mode: 'session' | 'transaction',
  work: Effect.Effect<A, E, R>,
) => {
  const query: Query = (sql, params) =>
    Effect.tryPromise({
      catch: () => new MigrationFenceError(),
      try: async () => {
        const result = await execute(sql, params);
        return Object.values(result.rows[0] ?? {})[0] === true;
      },
    });
  return writer(query, attempt, mode, work);
};
