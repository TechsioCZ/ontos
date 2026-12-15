import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

// Both .github/scripts/ and the packaged app/scripts/ are two levels below the source root.
const require = createRequire(new URL('../../app/package.json', import.meta.url));

// The provider only verifies. Its startup witness binds the two VPN routes to one physical
// database and publisher. On the runner, only the backend holding the lock may execute DDL.
export const holderQuery = `
  select (pg_control_system()).system_identifier::text as cluster, l.database::text as db,
         l.pid, extract(epoch from a.backend_start)::text as started, current_user as admin,
         current_database() as database
    from pg_locks l join pg_stat_activity a on a.pid = l.pid
   where l.locktype = 'advisory' and l.granted and l.mode = 'ExclusiveLock' and l.objsubid = 1
     and l.database = (select oid from pg_database where datname = current_database())
     and l.classid::bigint = (hashtextextended('ontos.application-composition-publication', 0) >> 32 & 4294967295)
     and l.objid::bigint = (hashtextextended('ontos.application-composition-publication', 0) & 4294967295)
     and a.usename = current_user`;
export const ownHolderQuery = `${holderQuery} and l.pid = pg_backend_pid()`;

export function lockWitness(holders) {
  const [row] = holders;
  if (holders.length !== 1 || !row.cluster || !row.db || !row.pid || !row.started) {
    throw new Error('No unique native publication lock holder');
  }
  return createHash('sha256')
    .update(JSON.stringify([row.cluster, row.db, row.pid, row.started]))
    .digest('hex');
}

// Reserve once, outside the native publication scope. Its reserve, independent transactions,
// Drizzle journals and DDL all use this exact lease. A lost session cannot reconnect via the pool.
export function pinnedExecutor(pool, relations) {
  const { Effect } = require('effect');
  const SqlClient = require('effect/sql/SqlClient');
  const { PgClient } = require('@effect/sql-pg');
  const { makeWithDefaults } = require('drizzle-orm/effect-postgres');
  return Effect.gen(function* () {
    const connection = yield* pool.reserve;
    const client = yield* SqlClient.make({
      driver: 'pg',
      acquirer: Effect.succeed(connection),
      compiler: PgClient.makeCompiler(),
      spanAttributes: [],
      commit: (session) =>
        session
          .executeRaw('COMMIT', [])
          .pipe(
            Effect.flatMap(({ command }) =>
              command === 'COMMIT' ? Effect.void : Effect.fail(new Error('Migration transaction did not commit')),
            ),
          ),
      onCommitFailure: (session) => session.executeRaw('ROLLBACK', []).pipe(Effect.ignore),
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    });
    return yield* makeWithDefaults({ relations }).pipe(Effect.provideService(PgClient.PgClient, client));
  });
}

export function assertOwnerSession(holders, witness, targets) {
  const [target] = targets;
  const [holder] = holders;
  if (
    lockWitness(holders) !== witness ||
    targets.length !== 1 ||
    target.databaseKind !== 'primary' ||
    target.systemIdentifier !== holder.cluster ||
    target.databaseOid !== holder.db ||
    target.database !== holder.database ||
    target.user !== holder.admin
  ) {
    throw new Error('Owner DDL requires the original primary publication session');
  }
}

// The Effect driver uses PostgreSQL's extended protocol (one statement per Parse). A Drizzle
// breakpoint can contain several statements. Split at PostgreSQL byte offsets, never at semicolons
// in functions or strings. Keep the original file hashes, names and timestamps for Drizzle.
export async function ownerStatements(fragments) {
  const { parse } = require('libpg-query');
  const statements = [];
  for (const fragment of fragments) {
    if (!fragment.trim()) continue;
    const bytes = Buffer.from(fragment);
    for (const { stmt, stmt_location: start = 0, stmt_len: length } of (await parse(fragment)).stmts ?? []) {
      if (stmt.TransactionStmt) throw new Error('Owner SQL must not control the Drizzle transaction');
      statements.push(bytes.subarray(start, length ? start + length : undefined).toString());
    }
  }
  return statements;
}

export async function ownerMigrations(stream) {
  const { readMigrationFiles } = require('drizzle-orm/migrator');
  const files = readMigrationFiles({ migrationsFolder: stream.migrationDirectory });
  if (
    !isDeepStrictEqual(
      files.map(({ name, hash }) => ({ name, hash })),
      stream.migrations,
    )
  ) {
    throw new Error('Owner SQL differs from the native migration inventory');
  }
  for (const file of files) file.sql = await ownerStatements(file.sql);
  return files;
}

// Copied into the verification-only artifact and run from app/.
if (import.meta.main) {
  const { Config, Effect, Exit } = require('effect');
  const { Reactivity } = require('effect/reactivity');
  const { PgClient } = require('@effect/sql-pg');
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* PgClient.makeClient({ url: yield* Config.Redacted('DATABASE_ADMIN_URL') });
      return lockWitness(yield* client.unsafe(holderQuery));
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );
  if (Exit.isFailure(exit) || exit.value !== process.argv[2]) throw new Error('Migrator publication lock mismatch');
}
