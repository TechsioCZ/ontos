import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import type { PgClient } from '@effect/sql-pg';

const uuidPattern = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu;
/** The owners' customers and groups, and the Symmy routes. */
const copiedSchemas = ['commerce_customer_context', 'party'];
const copiedRoutes = 'symmy_integration.job_routes';

/**
 * Gives another Tenant everything the owners hold for this one, for an isolation case: the same source, customer,
 * group and route codes under its own resource ids. `ids` names the counterparts the caller already created and the ids
 * that stay the same because they are the source's own; every other id gets a new counterpart.
 *
 * Returns the counterpart of an id of this Tenant.
 */
export const copyCustomersToForeignTenant = Effect.fn('SymmyC14.copyCustomersToForeignTenant')(
  function* copyCustomersToForeignTenant(
    admin: PgClient.PgClient,
    input: { readonly ids: ReadonlyMap<string, string>; readonly tenantId: string },
  ) {
    const ids = new Map(input.ids);
    const counterpart = (id: string) => {
      const known = ids.get(id) ?? randomUUID();
      ids.set(id, known);
      return known;
    };
    yield* admin.withTransaction(
      Effect.gen(function* copyRows() {
        // The rows are a copy of ones the owners wrote and checked, in no particular order.
        yield* admin`set local session_replication_role = 'replica'`;
        const tables = yield* admin<{ columns: readonly string[]; name: string }>`
          select t.table_schema || '.' || t.table_name as name,
            array_agg(c.column_name::text) filter (where c.is_generated = 'NEVER') as columns
          from information_schema.tables t
          join information_schema.columns c on c.table_schema = t.table_schema and c.table_name = t.table_name
          where t.table_type = 'BASE TABLE'
            and (${admin.in('t.table_schema', copiedSchemas)} or t.table_schema || '.' || t.table_name = ${copiedRoutes})
          group by t.table_schema, t.table_name
          having bool_or(c.column_name = 'tenant_id')`;
        for (const { columns, name } of tables) {
          const table = admin(name);
          const target = admin.csv(columns.map((column) => admin`${admin(column)}`));
          const rows = yield* admin<{ row: string }>`
            select to_jsonb(source)::text as row from ${table} source where tenant_id = ${input.tenantId}`;
          for (const { row } of rows) {
            yield* admin`insert into ${table} (${target})
              select ${target} from jsonb_populate_record(null::${table}, ${row.replaceAll(uuidPattern, counterpart)}::text::jsonb)`;
          }
        }
      }),
    );
    return counterpart;
  },
);
