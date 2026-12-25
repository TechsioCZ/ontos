import { DATABASE_POOLS, loadDatabaseConnectionPair, openDatabasePool } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

class DeliverySchemaInvalid extends Schema.TaggedError<DeliverySchemaInvalid>()('DeliverySchemaInvalid', {
  reason: Schema.String,
}) {}

const verify = Effect.gen(function* verifyDeliverySchema() {
  const db = yield* PgClient.PgClient;
  const rows = yield* db`
    with expected(name, privileges, scoped) as (values
      ('configuration_audit', array['INSERT'], true),
      ('configurations', array['INSERT','SELECT','UPDATE'], true),
      ('gateway_assertion_redemptions', array['DELETE','INSERT','SELECT'], false),
      ('health_observations', array['INSERT','SELECT'], true),
      ('service_decisions', array['INSERT','SELECT'], true)
    ), actual as (
      select c.relname as name, c.relrowsecurity and c.relforcerowsecurity as scoped,
        array(select p from unnest(array['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']) p
              where has_table_privilege('ontos_runtime', c.oid, p) order by p) as privileges
      from pg_class c join pg_namespace n on c.relnamespace = n.oid
      where n.nspname = 'delivery' and c.relkind in ('r','p')
    )
    select name from expected full join actual using (name)
    where expected.privileges is distinct from actual.privileges or expected.scoped is distinct from actual.scoped
    or (expected.scoped and not exists (
      select 1 from pg_policies where schemaname = 'delivery' and tablename = expected.name
        and cmd = 'INSERT' and with_check like '%ontos.tenant_id%' and with_check like '%ontos.legal_entity_id%'
    ))`;
  if (rows.length !== 0) {
    return yield* new DeliverySchemaInvalid({ reason: 'Unexpected Delivery table, runtime grant or scope policy.' });
  }
  return yield* Effect.void;
});
const verifierLive = PgClient.layerFrom(
  loadDatabaseConnectionPair().pipe(
    Effect.flatMap(({ admin }) => openDatabasePool(Redacted.make(admin.connectionString), DATABASE_POOLS.operator)),
  ),
).pipe(Layer.provide(Reactivity.layer));
export const databaseVerification = Layer.effectDiscard(verify).pipe(Layer.provide(verifierLive));
if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(Layer.build(databaseVerification)));
}
