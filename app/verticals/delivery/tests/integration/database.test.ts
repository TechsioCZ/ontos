import { findPostgresFailure, loadDatabaseConnectionPair } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Effect, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

it.live('forces both scope dimensions and grants only audit insertion', () =>
  Effect.gen(function* deliveryPolicies() {
    const { runtime } = yield* loadDatabaseConnectionPair();
    const db = yield* PgClient.makeClient({ url: Redacted.make(runtime.connectionString) });
    const policies = yield* db`select relname from pg_class where relnamespace='delivery'::regnamespace
      and relrowsecurity and relforcerowsecurity order by relname`;
    expect(policies).toEqual([
      { relname: 'configuration_audit' },
      { relname: 'configurations' },
      { relname: 'health_observations' },
      { relname: 'service_decisions' },
    ]);
    expect(
      yield* db`select privilege from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
      where has_table_privilege(current_user,'delivery.configuration_audit',privilege)`,
    ).toEqual([{ privilege: 'INSERT' }]);
    const [{ entity, other, tenant }] =
      yield* db`select gen_random_uuid() tenant, gen_random_uuid() entity, gen_random_uuid() other`.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ entity: Schema.String, other: Schema.String, tenant: Schema.String })]),
          ),
        ),
      );
    const scope = (t: string, e: string) =>
      db`select set_config('ontos.tenant_id',${t},true), set_config('ontos.legal_entity_id',${e},true)`;
    const visible = db`select tenant_id from delivery.configurations union all select tenant_id from delivery.health_observations union all select tenant_id from delivery.service_decisions`;
    // Roll back even the positive controls so shared integration workers retain no fixture data.
    const rollback = Symbol('rollback');
    const outcome = yield* db
      .withTransaction(
        Effect.gen(function* inspectRows() {
          yield* scope(tenant, entity);
          yield* db`insert into delivery.configurations values (${tenant},${entity},'{"methods":[],"providers":[]}')`;
          yield* db`insert into delivery.health_observations (tenant_id,legal_entity_id,observation) values (${tenant},${entity},'{}')`;
          yield* db`insert into delivery.configuration_audit (tenant_id,legal_entity_id,invocation,actor,target,changes,previous,revision)
        values (${tenant},${entity},gen_random_uuid(),gen_random_uuid(),'method','{}',0,1)`;
          yield* db`insert into delivery.service_decisions (tenant_id,legal_entity_id,target_ref,route_ref,route_revision,observed_at,valid_until,status,revision)
            values (${tenant},${entity},'target','route','1',now(),now()+interval '1 minute','OUTAGE','1')`;
          expect(yield* visible).toHaveLength(3);
          for (const [t, e] of [
            [tenant, other],
            [other, entity],
            [tenant, ''],
            ['', entity],
          ] as const) {
            yield* scope(t, e);
            expect(yield* visible).toEqual([]);
          }
          return yield* Effect.fail(rollback);
        }),
      )
      .pipe(Effect.flip);
    expect(outcome).toBe(rollback);
    for (const [t, e] of [
      [tenant, other],
      [other, entity],
    ] as const) {
      const denied = yield* db
        .withTransaction(
          Effect.gen(function* insertOutsideScope() {
            yield* scope(t, e);
            yield* db`insert into delivery.configuration_audit (tenant_id,legal_entity_id,invocation,actor,target,changes,previous,revision)
          values (${tenant},${entity},gen_random_uuid(),gen_random_uuid(),'method','{}',0,1)`;
            return yield* Effect.fail(rollback);
          }),
        )
        .pipe(Effect.flip);
      expect(Option.getOrUndefined(findPostgresFailure(denied))?.code).toBe('42501');
    }
  }).pipe(Effect.scoped, Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
);
