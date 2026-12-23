// @effect-diagnostics globalConsole:off nodeBuiltinImport:off -- Operator-only database verification adapts the PostgreSQL driver at the infrastructure edge; expires: 2027-03-31.
import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Array as EffectArray, Console, Effect, Layer, Order, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { AVAILABILITY_SCHEMA_NAME, AVAILABILITY_TABLES } from '../src/database/schema.ts';

class AvailabilitySchemaVerificationError extends Schema.TaggedError<AvailabilitySchemaVerificationError>()(
  'AvailabilitySchemaVerificationError',
  { reason: Schema.String },
) {}

const expectedColumns = EffectArray.sort(
  AVAILABILITY_TABLES.flatMap((table) => {
    const config = getTableConfig(table);
    return config.columns.map((column) => `${config.name}.${column.name}`);
  }),
  Order.String,
);

const failure = (reason: string) => new AvailabilitySchemaVerificationError({ reason });

const verification = Effect.gen(function* verifyAvailabilityDatabase() {
  const configuration = yield* loadDatabaseConnectionPair();
  const client = yield* PgClient.makeClient({ url: Redacted.make(configuration.admin.connectionString) }).pipe(
    Effect.mapError(() => failure('Unable to connect to the Availability database')),
  );
  const columns = yield* client
    .unsafe<{ readonly column_name: string; readonly table_name: string }>(
      `select table_name, column_name from information_schema.columns where table_schema = $1`,
      [AVAILABILITY_SCHEMA_NAME],
    )
    .pipe(Effect.mapError(() => failure('Unable to inspect Availability columns')));
  const actualColumns = EffectArray.sort(
    columns.map(({ column_name, table_name }) => `${table_name}.${column_name}`),
    Order.String,
  );
  if (
    actualColumns.length !== expectedColumns.length ||
    actualColumns.some((column, index) => column !== expectedColumns[index])
  ) {
    return yield* failure('Availability column inventory does not match the typed schema');
  }
  const [gateway] = yield* client
    .unsafe<{ readonly valid: boolean }>(`select (
  (select count(*) = 1 from pg_catalog.pg_class relation join pg_catalog.pg_namespace ns on ns.oid=relation.relnamespace
    where ns.nspname='availability' and relation.relname='gateway_assertion_redemptions' and relation.relkind='r'
      and not relation.relrowsecurity and not relation.relforcerowsecurity)
  and (select count(*) = 1 from pg_catalog.pg_constraint c join pg_catalog.pg_class t on t.oid=c.conrelid
    join pg_catalog.pg_namespace ns on ns.oid=t.relnamespace where ns.nspname='availability' and t.relname='gateway_assertion_redemptions'
      and c.contype='u' and pg_catalog.pg_get_constraintdef(c.oid)='UNIQUE (issuer, audience, jti)')
  and (select count(*) = 1 from pg_catalog.pg_indexes where schemaname='availability' and tablename='gateway_assertion_redemptions'
    and indexdef like '% USING btree (expires_at)')
  and has_schema_privilege('ontos_runtime','availability','USAGE')
  and not has_schema_privilege('ontos_runtime','availability','CREATE')
  and has_table_privilege('ontos_runtime','availability.gateway_assertion_redemptions','SELECT')
  and has_table_privilege('ontos_runtime','availability.gateway_assertion_redemptions','INSERT')
  and has_table_privilege('ontos_runtime','availability.gateway_assertion_redemptions','DELETE')
  and not has_table_privilege('ontos_runtime','availability.gateway_assertion_redemptions','UPDATE')
  and not has_table_privilege('ontos_runtime','availability.gateway_assertion_redemptions','REFERENCES')
  and not has_table_privilege('ontos_runtime','availability.gateway_assertion_redemptions','TRUNCATE')
  and not has_table_privilege('ontos_runtime','availability.gateway_assertion_redemptions','TRIGGER')
  and not exists(select 1 from pg_catalog.pg_class t join pg_catalog.pg_namespace ns on ns.oid=t.relnamespace,
    lateral pg_catalog.aclexplode(coalesce(t.relacl,pg_catalog.acldefault('r',t.relowner))) acl
    where ns.nspname='availability' and t.relname='gateway_assertion_redemptions' and acl.grantee=0)
  and exists(select 1 from pg_catalog.pg_class journal join pg_catalog.pg_namespace ns on ns.oid=journal.relnamespace
    where ns.nspname='drizzle' and journal.relname='__drizzle_migrations_availability')
) as valid`)
    .pipe(Effect.mapError(() => failure('Unable to inspect Availability database infrastructure')));
  if (gateway?.valid !== true) {
    return yield* failure('Gateway assertion redemption shape, replay identity, expiry index or privileges mismatch');
  }
  return yield* Console.log('Availability database schema verified');
});

export const databaseVerification = Layer.effectDiscard(verification).pipe(Layer.provide(Reactivity.layer));
if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(Layer.build(databaseVerification)));
}
