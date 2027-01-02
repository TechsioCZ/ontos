import { PgClient } from '@effect/sql-pg';
import { Effect, Option, Schema } from 'effect';

/** One index of a table that is written all the time, as the owner's own migration names it. */
interface LiveIndex {
  /** What `CREATE INDEX` takes after the table: the indexed columns and expressions. */
  readonly keys: string;
  readonly name: string;
  readonly schema: string;
  readonly table: string;
}

/** The index the Symmy history creates in `20270102081407_symmy-older-job-first`; the owner's verifier checks its shape. */
export const SYMMY_JOB_RECORD_INDEX: LiveIndex = {
  keys: `("tenant_id",("effect" #>> '{ref,occurrence,record,sourceRecordId}'),"job_id")`,
  name: 'symmy_job_effects_record_ix',
  schema: 'symmy_integration',
  table: 'job_effects',
};

const StateSchema = Schema.Tuple([Schema.Boolean, Schema.OptionFromNullOr(Schema.Boolean)]);

/**
 * Builds the index before the owner's migration, which runs in one transaction and would hold up every write of the
 * table while it builds. `CONCURRENTLY` lets the running release write on; it waits for the transactions already open.
 * A build that was cut off leaves an invalid index, which is dropped and built again. A database without the table is
 * left to the migration.
 */
export const buildLiveIndex = Effect.fn('MigrationConvergence.buildLiveIndex')(function* buildLiveIndex({
  keys,
  name,
  schema,
  table,
}: LiveIndex) {
  const client = yield* PgClient.PgClient;
  return yield* Effect.scoped(
    Effect.gen(function* buildOnOneSession() {
      const session = yield* client.reserve;
      const run = (statement: string) => session.executeValues(statement, []);
      // Two instances that start together take turns. Asking again instead of waiting inside PostgreSQL keeps this
      // session without a snapshot, which the other one's build would wait for.
      yield* run(`select pg_try_advisory_lock(hashtextextended('ontos.live-index.${schema}.${name}', 0))`).pipe(
        Effect.tap(([row]) => (row?.[0] === true ? Effect.void : Effect.sleep('2 seconds'))),
        Effect.repeat({ until: ([row]) => row?.[0] === true }),
      );
      const [found] = yield* run(
        `select to_regclass('${schema}.${table}') is not null,
          (select indisvalid from pg_catalog.pg_index where indexrelid = to_regclass('${schema}.${name}'))`,
      );
      const [tableExists, valid] = yield* Schema.decodeUnknownEffect(StateSchema)(found);
      if (!tableExists) {
        return 'no table yet' as const;
      }
      if (Option.contains(valid, true)) {
        return 'present' as const;
      }
      // No lock this build waits for holds up a writer, so only its own time is limited, within a release's readiness.
      yield* run(`set lock_timeout = 0`);
      yield* run(`set statement_timeout = '10min'`);
      if (Option.isSome(valid)) {
        yield* run(`drop index concurrently "${schema}"."${name}"`);
      }
      yield* run(`create index concurrently "${name}" on "${schema}"."${table}" ${keys}`);
      return 'built' as const;
    }),
  );
});
