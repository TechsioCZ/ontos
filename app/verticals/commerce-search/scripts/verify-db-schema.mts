import { DatabaseConfig, loadDatabaseConnectionPair } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { GatewayAssertionRedemptionDatabaseLive } from '../src/auth/gateway-assertion-redemption-runtime.ts';

class CommerceSearchSchemaInvalid extends Schema.TaggedError<CommerceSearchSchemaInvalid>()(
  'CommerceSearchSchemaInvalid',
  { reason: Schema.String },
) {}

const verify = Effect.gen(function* verifyCommerceSearchReplayTable() {
  const sql = yield* PgClient.PgClient;
  const [result] = yield* sql<{ readonly valid: boolean }>`
    select (
      not relation.relrowsecurity and not relation.relforcerowsecurity
      and exists (
        select from pg_constraint
        where conrelid = relation.oid and contype = 'u'
          and pg_get_constraintdef(oid) = 'UNIQUE (issuer, audience, jti)'
      )
      and exists (
        select from pg_indexes
        where schemaname = 'commerce_search' and tablename = 'gateway_assertion_redemptions'
          and indexdef like '% USING btree (expires_at)'
      )
      and has_schema_privilege('ontos_runtime', 'commerce_search', 'USAGE')
      and has_table_privilege('ontos_runtime', relation.oid, 'SELECT')
      and has_table_privilege('ontos_runtime', relation.oid, 'INSERT')
      and has_table_privilege('ontos_runtime', relation.oid, 'DELETE')
      and not exists (
        select from aclexplode(coalesce(relation.relacl, acldefault('r', relation.relowner))) as acl
        where acl.grantee = 0 or (
          acl.grantee = 'ontos_runtime'::regrole and acl.privilege_type not in ('SELECT', 'INSERT', 'DELETE')
        )
      )
      and 4 = (
        select count(*) from pg_attribute where attrelid = relation.oid and attnum > 0 and not attisdropped and attnotnull
          and (attname, atttypid) in (
            ('issuer', 'text'::regtype), ('audience', 'text'::regtype),
            ('jti', 'uuid'::regtype), ('expires_at', 'timestamp with time zone'::regtype)
          )
      )
    ) as valid
    from pg_class as relation where relation.oid = to_regclass('commerce_search.gateway_assertion_redemptions')
  `;
  if (result?.valid !== true) {
    return yield* new CommerceSearchSchemaInvalid({
      reason: 'Commerce Search assertion replay table or grants mismatch',
    });
  }
  return yield* Effect.void;
});

const adminLive = Layer.effect(DatabaseConfig, loadDatabaseConnectionPair().pipe(Effect.map(({ admin }) => admin)));
const verifierLive = GatewayAssertionRedemptionDatabaseLive.pipe(
  Layer.provide(Layer.mergeAll(adminLive, Reactivity.layer)),
);
await Effect.runPromise(verify.pipe(Effect.provide(verifierLive)));
