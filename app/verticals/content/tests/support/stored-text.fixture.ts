import type { PgClient } from '@effect/sql-pg';
import { Effect } from 'effect';

/**
 * The Core table of the OntOS Search staff entries, whose title is a Content's internal name. A first build sweeping
 * the database, another test file's included, writes them on its own schedule, so an entry is there or not yet.
 */
export const STAFF_ENTRY_TABLE = 'core.search_structured_entries';

const quoted = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

/**
 * The `schema.table` names, of every base table of every owner, in which any row's text form contains one of the
 * values. Read as the administrator, whose rows no Tenant policy hides.
 */
export const tablesHolding = Effect.fn('ContentTest.tablesHolding')(function* holding(
  administrator: PgClient.PgClient,
  values: readonly string[],
) {
  const tables = yield* administrator<{ readonly name: string; readonly schema: string }>`
    select table_schema as schema, table_name as name from information_schema.tables
    where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`;
  const patterns = values.map((value) => `%${value}%`);
  const found = yield* Effect.forEach(
    tables,
    ({ name, schema }) =>
      administrator
        .unsafe<{ readonly held: boolean }>(
          `select exists (select 1 from ${quoted(schema)}.${quoted(name)} as stored where stored::text like any ($1)) as held`,
          [patterns],
        )
        .pipe(Effect.map(([row]) => (row?.held === true ? [`${schema}.${name}`] : []))),
    { concurrency: 1 },
  );
  return found.flat().toSorted();
}, Effect.orDie);
