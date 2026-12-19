import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Record } from 'effect';

/**
 * Compiles only for family names the code spells as literal keys. A record keyed by `string` (a name
 * computed at run time) resolves to `never` and is refused, so a family name is never input.
 */
type LiteralFamilies<Family extends string> = string extends Family ? never : unknown;

/** One page statement that answers several families at once, and the family names it answers. */
export interface CatalogSearchFamilyStatement<Family extends string> {
  readonly families: readonly Family[];
  readonly statement: SQL;
}

/**
 * One statement that runs every family query unchanged and answers one row: a jsonb object with each
 * family's rows under its own name, `[]` when the family read none. Each name is bound as `text`:
 * `jsonb_build_object` takes `VARIADIC "any"`, so PostgreSQL cannot type an untyped parameter there.
 * `shared` is the `with` clause the family queries read, when they share one.
 */
export const catalogSearchFamilyStatement = <Family extends string>(
  queries: Record.ReadonlyRecord<Family, SQL> & LiteralFamilies<Family>,
  shared: SQL = sql.empty(),
): CatalogSearchFamilyStatement<Family> => {
  const entries = Record.toEntries<Family, SQL>(queries);
  const pairs = entries.map(
    ([family, query]) =>
      sql`${family}::text, coalesce((select jsonb_agg(to_jsonb(family_rows)) from (${query}) as family_rows), '[]'::jsonb)`,
  );
  return {
    families: entries.map(([family]) => family),
    statement: sql`${shared} select jsonb_build_object(${sql.join(pairs, sql.raw(', '))}) as families`,
  };
};
