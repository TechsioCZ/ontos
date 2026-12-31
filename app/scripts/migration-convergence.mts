import { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { EffectPgDatabase } from 'drizzle-orm/effect-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import type { MigrationMeta } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/pg-core/effect/session';
import { Cause, Config, Duration, Effect, FileSystem, Layer, Option, Predicate, Result, Schema } from 'effect';
import { Digest } from 'effect/crypto';

import {
  MigrationEquivalenceError,
  MigrationLedgerRowSchema,
  planEquivalentMigrations,
} from './migration-equivalence.mts';
import type { MigrationHistory } from './migration-equivalence.mts';

/** Code-owned owner entrypoints supply these paths and pins, never runtime input. */
export interface MigrationConvergenceManifest {
  readonly folder: string;
  readonly history: MigrationHistory;
  readonly snapshots: readonly (readonly [name: string, sha256: string])[];
}

export interface ConvergentMigrationSource {
  readonly manifest: MigrationConvergenceManifest;
  readonly migrations: readonly MigrationMeta[];
}

/** Native Drizzle captures SQL in memory; historical snapshot bytes are independently pinned. */
export const loadConvergentMigrationSource = Effect.fn('MigrationConvergence.loadSource')(function* load(
  manifest: MigrationConvergenceManifest,
) {
  const { history } = manifest;
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  for (const [name, expected] of manifest.snapshots) {
    const bytes = yield* fs
      .readFile(`${manifest.folder}/${name}/snapshot.json`)
      .pipe(
        Effect.mapError(() => new MigrationEquivalenceError({ history, reason: 'Pinned snapshot is unavailable' })),
      );
    const actual = yield* digest.digestHex(Digest.sha256, bytes);
    if (actual !== expected) {
      return yield* new MigrationEquivalenceError({ history, reason: 'Pinned snapshot bytes changed' });
    }
  }
  const migrations = yield* Effect.try({
    catch: () => new MigrationEquivalenceError({ history, reason: 'Unable to read native migration history' }),
    try: () => readMigrationFiles({ migrationsFolder: manifest.folder }),
  });
  yield* planEquivalentMigrations(history, migrations, []);
  return { manifest, migrations } satisfies ConvergentMigrationSource;
});

const journal = (history: MigrationHistory) => `__drizzle_migrations_${history}`;
const qualifiedJournal = (history: MigrationHistory) =>
  sql`${sql.identifier('drizzle')}.${sql.identifier(journal(history))}`;

interface RawMigrationLedgerRow extends Readonly<Record<string, string | number | bigint | null>> {
  readonly created_at: string | number | bigint | null;
  readonly hash: string;
  readonly id: number | string;
  readonly name: string | null;
}

const readPlan = Effect.fn('MigrationConvergence.readPlan')(function* readMigrationPlan(
  database: EffectPgDatabase,
  source: ConvergentMigrationSource,
) {
  const { history } = source.manifest;
  const relation = `drizzle.${journal(history)}`;
  const exists = yield* database.execute<{ exists: boolean }>(
    sql`select to_regclass(${relation}) is not null as exists`,
    'objects',
  );
  const existence = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ exists: Schema.Boolean })]))(
    exists,
  ).pipe(Effect.mapError(() => new MigrationEquivalenceError({ history, reason: 'Journal existence is unknown' })));
  if (!existence[0].exists) {
    return yield* planEquivalentMigrations(history, source.migrations, []);
  }
  const columns = yield* database.execute<{ column_name: string }>(
    sql`select column_name from information_schema.columns
        where table_schema = 'drizzle' and table_name = ${journal(history)}`,
    'objects',
  );
  const columnNames = new Set(columns.map((row) => row.column_name));
  if (!['id', 'name', 'hash', 'created_at', 'applied_at'].every((name) => columnNames.has(name))) {
    return yield* new MigrationEquivalenceError({
      history,
      reason: 'Existing journal requires a separate version upgrade',
    });
  }
  yield* database.execute(sql`lock table ${qualifiedJournal(history)} in access exclusive mode`, 'objects');
  const rows = yield* database.execute<RawMigrationLedgerRow>(
    sql`select id, name, hash, created_at from ${qualifiedJournal(history)} order by id`,
    'objects',
  );
  const ledger = yield* Schema.decodeUnknownEffect(Schema.Array(MigrationLedgerRowSchema))(rows).pipe(
    Effect.mapError(() => new MigrationEquivalenceError({ history, reason: 'Applied journal rows are malformed' })),
  );
  return yield* planEquivalentMigrations(history, source.migrations, ledger);
});

export const NativeMigrationFailureSchema = Schema.Struct({
  cause: Schema.optionalKey(Schema.Unknown),
  code: Schema.optionalKey(Schema.String),
  constraint: Schema.optionalKey(Schema.String),
  query: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.Unknown),
});
const SqlStateSchema = Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9A-Z]{5}$/u)));

const knownMigrationName = (migrations: readonly MigrationMeta[], query: string | undefined): string | undefined => {
  const matches =
    query === undefined
      ? []
      : migrations.filter((migration) => migration.sql.some((statement) => statement.trim() === query.trim()));
  return matches.length === 1 ? matches[0]?.name : undefined;
};

const knownConstraintLabel = (
  query: string | undefined,
  migration: string | undefined,
  constraint: string | undefined,
): string =>
  migration !== undefined && constraint !== undefined && query?.includes(`CONSTRAINT "${constraint}"`) === true
    ? `; constraint ${constraint}`
    : '';

const nativeDetails = (initial: typeof NativeMigrationFailureSchema.Type | undefined) => {
  let current = initial?.cause ?? initial?.reason;
  let code = Option.getOrUndefined(Schema.decodeUnknownOption(SqlStateSchema)(initial?.code));
  let query = initial?.query;
  let constraint = initial?.constraint;
  for (let depth = 0; depth < 8; depth += 1) {
    if (Cause.isCause(current)) {
      current = Option.getOrUndefined(Cause.findErrorOption(current));
    } else {
      if (Schema.is(MigrationEquivalenceError)(current)) {
        return { code, constraint, equivalence: current, query };
      }
      const failure = Option.getOrUndefined(Schema.decodeUnknownOption(NativeMigrationFailureSchema)(current));
      if (failure === undefined) {
        break;
      }
      code ??= Option.getOrUndefined(Schema.decodeUnknownOption(SqlStateSchema)(failure.code));
      query ??= failure.query;
      constraint ??= failure.constraint;
      current = failure.cause ?? failure.reason;
    }
  }
  return { code, constraint, equivalence: null, query };
};

/** Identify the owner and known migration without exposing SQL, parameters, credentials or database row data. */
export const describeMigrationFailure = (
  history: MigrationHistory,
  migrations: readonly MigrationMeta[],
  error: typeof NativeMigrationFailureSchema.Type | MigrationEquivalenceError,
): MigrationEquivalenceError => {
  if (Schema.is(MigrationEquivalenceError)(error)) {
    return error;
  }
  const { code, constraint, equivalence, query } = nativeDetails(
    Option.getOrUndefined(Schema.decodeUnknownOption(NativeMigrationFailureSchema)(error)),
  );
  if (equivalence !== null) {
    return equivalence;
  }
  const migration = knownMigrationName(migrations, query);
  const status = code === undefined ? '' : ` (SQLSTATE ${code})`;
  const details = {
    history,
    reason: `Native migration convergence failed${status}${knownConstraintLabel(query, migration, constraint)}; transaction rolled back or outcome is unknown`,
  };
  return new MigrationEquivalenceError(migration === undefined ? details : { ...details, migration });
};

/**
 * Native Drizzle owns DDL, savepoints and real journal inserts; convergence itself never rewrites rows,
 * though an owner preparation may additively extend them inside the same transaction before any plan runs.
 */
/**
 * The effect driver sends each statement as one prepared statement, which PostgreSQL refuses for a chunk
 * holding several commands (SQLSTATE 42601), while `drizzle-kit migrate` sends chunks as simple queries.
 * Split every chunk into its top-level commands so one migration file applies identically through both;
 * the file and its recorded hash are unchanged. Dollar-quoted bodies, quoted text and comments are kept whole.
 */
export const topLevelCommands = (chunk: string): readonly string[] => {
  const commands: string[] = [];
  let start = 0;
  let index = 0;
  while (index < chunk.length) {
    const rest = chunk.slice(index);
    const dollar = /^\$[A-Za-z_]*\$/u.exec(rest);
    if (dollar !== null) {
      const close = chunk.indexOf(dollar[0], index + dollar[0].length);
      index = close === -1 ? chunk.length : close + dollar[0].length;
    } else if (rest.startsWith('--')) {
      const end = chunk.indexOf('\n', index);
      index = end === -1 ? chunk.length : end + 1;
    } else if (rest.startsWith('/*')) {
      const end = chunk.indexOf('*/', index + 2);
      index = end === -1 ? chunk.length : end + 2;
    } else if (rest.startsWith("'") || rest.startsWith('"')) {
      const quote = rest.charAt(0);
      let cursor = index + 1;
      while (cursor < chunk.length && !(chunk.charAt(cursor) === quote && chunk.charAt(cursor + 1) !== quote)) {
        cursor += chunk.charAt(cursor) === quote ? 2 : 1;
      }
      index = cursor + 1;
    } else if (rest.startsWith(';')) {
      commands.push(chunk.slice(start, index + 1));
      index += 1;
      start = index;
    } else {
      index += 1;
    }
  }
  commands.push(chunk.slice(start));
  return commands.filter((command) => command.replaceAll(/--[^\n]*|\/\*[^]*?\*\/|;/gu, '').trim().length > 0);
};

const LOCK_WAIT = "set local lock_timeout = '5s'";

/** Each migration starts with the lock limit: one that ends with `SET LOCAL lock_timeout TO DEFAULT` lifts it for the rest. */
const singleCommandChunks = (migration: MigrationMeta): MigrationMeta => ({
  ...migration,
  sql: [LOCK_WAIT, ...migration.sql.flatMap(topLevelCommands)],
});

/**
 * Contention with running work: a lock timeout, a deadlock, or a statement timeout, which hides the lock timeout when it
 * is no longer than that one. The transaction rolled back, so the whole attempt may run again.
 */
const contentionCode = (code: string | undefined) =>
  code !== undefined && ['40P01', '55P03', '57014'].includes(code) ? code : undefined;

export class MigrationLockWait extends Schema.TaggedError<MigrationLockWait>()('MigrationLockWait', {
  code: Schema.String,
  migration: Schema.String,
  owner: Schema.String,
}) {
  override get message() {
    // 57014 does not say what the statement did when it was stopped: it waited for a lock, or its own work took too long.
    const cause = this.code === '57014' ? 'statement time limit or cancellation' : 'migration lock budget exhausted';
    return `${this.owner}/${this.migration}: ${cause} (SQLSTATE ${this.code}); transaction rolled back, release stopped`;
  }
}

const pauses = [5, 10, 20, 40, 60];

// Observe from outside the transaction: the waiting backend cannot inspect its own blockers.
const migrationTransaction = <A, E, R>(client: PgClient.PgClient, owner: string, body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* retryLockWait() {
    for (let attempt = 0; ; attempt += 1) {
      const result = yield* Effect.scoped(
        Effect.gen(function* attemptMigration() {
          let backend = 0;
          const observe = Effect.gen(function* inspectBlockers() {
            yield* Effect.sleep('1 second');
            if (backend === 0) {
              return;
            }
            const blockers = yield* client<{
              age: string;
              app: string;
              pid: number;
            }>`select pid, application_name as app,
            (clock_timestamp()-coalesce(xact_start,backend_start))::text as age from pg_stat_activity
            where pid = any(pg_blocking_pids(${backend}::integer))`;
            for (const blocker of blockers) {
              yield* Effect.logWarning(
                `${owner} waiting: blocker pid=${blocker.pid} application=${yield* Schema.encodeEffect(Schema.fromJsonString(Schema.String))(blocker.app)} age=${blocker.age}`,
              );
            }
          });
          yield* observe.pipe(Effect.ignore, Effect.forever, Effect.forkScoped);
          // Only a body failure can carry this tag. withTransaction returns it after ROLLBACK;
          // failed rollback dies and BEGIN/COMMIT failures never pass through the body mapper.
          return yield* client
            .withTransaction(
              Effect.gen(function* lockedBody() {
                yield* client.unsafe(LOCK_WAIT);
                const [session] = yield* client<{ pid: number }>`select pg_backend_pid() as pid`;
                backend = session?.pid ?? 0;
                yield* client`select pg_advisory_xact_lock(hashtext('ontos.exact-migration-equivalence'), 1)`;
                return yield* body;
              }).pipe(
                Effect.mapError((error) => {
                  if (Schema.is(MigrationLockWait)(error)) {
                    return error;
                  }
                  const detail = nativeDetails(
                    Option.getOrUndefined(Schema.decodeUnknownOption(NativeMigrationFailureSchema)(error)),
                  );
                  const code = contentionCode(detail.code);
                  return code === undefined
                    ? error
                    : new MigrationLockWait({ code, migration: 'journal or preparation', owner });
                }),
              ),
            )
            .pipe(Effect.result);
        }),
      );
      if (Result.isSuccess(result)) {
        return result.success;
      }
      const { failure } = result;
      const pause = pauses[attempt];
      if (!Schema.is(MigrationLockWait)(failure) || pause === undefined) {
        return yield* Effect.fail(failure);
      }
      yield* Effect.logWarning(
        `${owner}/${failure.migration}: ${failure.code === '57014' ? 'statement time limit or cancellation' : 'lock contention'} (${failure.code}), rolled back; rechecking journal in ${pause}s`,
      );
      yield* Effect.sleep(Duration.seconds(pause));
    }
  });

const applyNative = (
  database: EffectPgDatabase,
  folder: string,
  table: string,
  migrations: readonly MigrationMeta[],
) => {
  const commands = migrations.map(singleCommandChunks);
  return migrate(commands, database._.session, {
    migrationsFolder: folder,
    migrationsSchema: 'drizzle',
    migrationsTable: table,
  }).pipe(
    Effect.mapError((problem) => {
      const { code, query } = nativeDetails(
        Option.getOrUndefined(Schema.decodeUnknownOption(NativeMigrationFailureSchema)(problem)),
      );
      const contention = contentionCode(code);
      return contention === undefined
        ? problem
        : new MigrationLockWait({
            code: contention,
            migration: knownMigrationName(commands, query) ?? 'journal',
            owner: table,
          });
    }),
  );
};

export const migrateOwnerFolder = Effect.fn('MigrationConvergence.ownerFolder')(function* ownerFolder(
  folder: string,
  table: string,
) {
  const client = yield* PgClient.PgClient;
  const database = yield* makeWithDefaults();
  const migrations = yield* Effect.try({
    catch: () => new Error(`${table}: unreadable migration folder`),
    try: () => readMigrationFiles({ migrationsFolder: folder }),
  });
  return yield* migrationTransaction(client, table, applyNative(database, folder, table, migrations)).pipe(
    Effect.mapError((error) => {
      if (Schema.is(MigrationLockWait)(error)) {
        return error;
      }
      const { code, query } = nativeDetails(
        Option.getOrUndefined(Schema.decodeUnknownOption(NativeMigrationFailureSchema)(error)),
      );
      return new Error(
        `${table}/${knownMigrationName(migrations.map(singleCommandChunks), query) ?? 'journal'}: migration failed (SQLSTATE ${code ?? 'unknown'}); not retrying`,
      );
    }),
  );
});
const MigrationTransactionPhaseSchema = Schema.Literals(['lock', 'plan', 'apply', 'commit']);
export type MigrationTransactionPhase = typeof MigrationTransactionPhaseSchema.Type;

export const convergeMigrationHistories = Effect.fn('MigrationConvergence.run')(function* converge(
  sources: readonly ConvergentMigrationSource[],
  preparation: Effect.Effect<void, MigrationEquivalenceError, PgClient.PgClient> = Effect.void,
  mark?: (phase: MigrationTransactionPhase) => Effect.Effect<void>,
) {
  const client = yield* PgClient.PgClient;
  const database = yield* makeWithDefaults();
  const [first] = sources;
  if (first === undefined || new Set(sources.map((source) => source.manifest.history)).size !== sources.length) {
    return yield* new MigrationEquivalenceError({
      history: 'core',
      reason: 'Owner migration histories are missing or repeated',
    });
  }
  return yield* migrationTransaction(
    client,
    first.manifest.history,
    Effect.gen(function* convergenceTransaction() {
      // Also serializes fresh journals, where LOCK TABLE cannot yet be used.
      if (mark !== undefined) {
        yield* mark('lock');
      }
      if (mark !== undefined) {
        yield* mark('plan');
      }
      yield* preparation;
      const plans = yield* Effect.forEach(
        sources,
        (source) => readPlan(database, source).pipe(Effect.map((plan) => ({ manifest: source.manifest, plan }))),
        { concurrency: 1 },
      );
      if (mark !== undefined) {
        yield* mark('apply');
      }
      for (const { manifest, plan } of plans) {
        yield* applyNative(database, manifest.folder, journal(plan.history), plan.migrations).pipe(
          Effect.mapError((error) =>
            Schema.is(MigrationLockWait)(error)
              ? error
              : describeMigrationFailure(
                  plan.history,
                  plan.migrations,
                  Option.getOrElse(Schema.decodeUnknownOption(NativeMigrationFailureSchema)(error), () => ({})),
                ),
          ),
        );
      }
      if (mark !== undefined) {
        yield* mark('commit');
      }
    }),
  ).pipe(
    Effect.mapError((error) => {
      if (Schema.is(MigrationLockWait)(error)) {
        return new MigrationEquivalenceError({ history: first.manifest.history, reason: error.message });
      }
      if (Predicate.isTagged(error, 'MigrationEquivalenceError')) {
        return error;
      }
      return describeMigrationFailure(
        first.manifest.history,
        [],
        Option.getOrElse(Schema.decodeUnknownOption(NativeMigrationFailureSchema)(error), () => ({})),
      );
    }),
  );
});

/**
 * No dotenv files or owner runtime credentials are loaded.
 * Preserve server/role statement budgets; the deployment runner owns the overall deadline.
 */
export const migrationDatabaseLayer = (history: MigrationHistory, urlKey = 'DATABASE_ADMIN_URL') =>
  Layer.effect(
    PgClient.PgClient,
    Effect.gen(function* migrationDatabase() {
      const url = yield* Config.schema(Schema.Redacted(Schema.Trim.pipe(Schema.check(Schema.isMinLength(1)))), urlKey);
      return yield* PgClient.make({
        connectTimeout: Duration.seconds(30),
        maxConnections: 2,
        url,
      }).pipe(
        Effect.mapError(
          () => new MigrationEquivalenceError({ history, reason: 'Migration database connection failed' }),
        ),
      );
    }),
  );
