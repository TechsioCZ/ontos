import type { PgClient } from '@effect/sql-pg';
import { Effect } from 'effect';

/**
 * The Core table of the OntOS Search staff entries, whose title is a Content's internal name. A first build sweeping
 * the database, another test file's included, writes them on its own schedule, so an entry is there or not yet.
 */
export const STAFF_ENTRY_TABLE = 'core.search_structured_entries';

const quoted = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

/**
 * The `schema.table` names, of every base table of every owner except the OntOS Search corpus (`core.search_structured_*`),
 * in which any row's text form contains one of the values. Read as the administrator, whose rows no Tenant policy hides.
 *
 * The corpus is left out because it holds the indexed Content and revision facts by design, and only once Content's
 * background first build has served the Tenant's units: before that a Content write stores no entry. When that build
 * reaches a test's Tenant is up to the sweep, so whether the corpus holds a value is no fact a test can rely on.
 */
export const tablesHolding = Effect.fn('ContentTest.tablesHolding')(function* holding(
  administrator: PgClient.PgClient,
  values: readonly string[],
) {
  const tables = yield* administrator<{ readonly name: string; readonly schema: string }>`
    select table_schema as schema, table_name as name from information_schema.tables
    where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')
      and not (table_schema = 'core' and starts_with(table_name, 'search_structured_'))`;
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
