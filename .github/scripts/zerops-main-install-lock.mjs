import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

// The runner and the service can use different VPN addresses. Bind remote startup to the
// physical database and the *live session* holding MAIN's existing publication lock. An old
// stopped version or a delayed provider start must not execute its packaged migrations.
export const holderQuery = `
  select (pg_control_system()).system_identifier::text as cluster, l.database::text as db,
         l.pid, extract(epoch from a.backend_start)::text as started
    from pg_locks l join pg_stat_activity a on a.pid = l.pid
   where l.locktype = 'advisory' and l.granted and l.mode = 'ExclusiveLock' and l.objsubid = 1
     and l.database = (select oid from pg_database where datname = current_database())
     and l.classid::bigint = (hashtextextended('ontos.application-composition-publication', 0) >> 32 & 4294967295)
     and l.objid::bigint = (hashtextextended('ontos.application-composition-publication', 0) & 4294967295)
     and a.usename = current_user`;

export function lockWitness(holders) {
  const [row] = holders;
  if (holders.length !== 1 || !row.cluster || !row.db || !row.pid || !row.started) {
    throw new Error('No unique native publication lock holder');
  }
  return createHash('sha256')
    .update(JSON.stringify([row.cluster, row.db, row.pid, row.started]))
    .digest('hex');
}

// Copied into the migrator artifact, run from app/ before the native runner touches any owner.
if (import.meta.main) {
  const require = createRequire(resolve('package.json'));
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
