import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import {
  SYMMY_INTEGRATION_TABLES,
  gatewayAssertionRedemptions,
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobRoutes,
  symmyMediaAssets,
  symmyMembershipSourceOrders,
  symmyRouteEnrollmentRecords,
  symmyShopCopies,
  symmySyncAdmissionAttempts,
  symmyJobPrivacyExecutions,
  symmyJobNotifications,
  symmyJobRetentionTombstones,
  symmySyncAdmissions,
} from '../src/db/schema.ts';
import {
  MEMBERSHIP_RESERVATION_WHEN,
  ROUTE_ENROLLMENT_RECORD_CHECKS,
  normalizeConstraintDefinition,
} from './route-enrollment-record-checks.mts';

class SymmySchemaVerificationError extends Schema.TaggedError<SymmySchemaVerificationError>()(
  'SymmySchemaVerificationError',
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface SymmyTableFacts {
  readonly enabled: boolean;
  readonly forced: boolean;
  readonly insert_allowed: boolean;
  readonly name: string;
  readonly read_allowed: boolean;
  readonly unsafe_mutation: boolean;
}

/** The row security and the `ontos_runtime` grants each migrated table must have, in catalog order. */
const expectedSymmyTableFacts = (name: string): SymmyTableFacts => ({
  enabled: name !== 'gateway_assertion_redemptions',
  forced: name !== 'gateway_assertion_redemptions',
  insert_allowed: [
    'executor_workload_grants',
    'gateway_assertion_redemptions',
    'import_jobs',
    'job_effects',
    'job_routes',
    'route_enrollment_records',
    'route_price_read_sources',
    'route_retention_policies',
    'shop_copies',
    'sync_admissions',
    'sync_admission_attempts',
    'variant_company_terms',
    'variant_sales_terms',
  ].includes(name),
  name,
  read_allowed: ![
    'job_notifications',
    'media_assets',
    'membership_source_orders',
    'privacy_measure_executions',
    'route_enrollment_records',
  ].includes(name),
  // UPDATE, DELETE, TRUNCATE, REFERENCES or TRIGGER; the runtime role only updates these tables, under tenant RLS.
  unsafe_mutation: [
    'executor_workload_grants',
    'job_routes',
    'route_price_read_sources',
    'shop_copies',
    'variant_company_terms',
    'variant_sales_terms',
  ].includes(name),
});

/** One line per absent or unexpected table and per row security flag or runtime grant that differs. */
export const symmyTableInventoryMismatches = (tables: readonly SymmyTableFacts[]): readonly string[] => {
  const declared = new Set<string>(SYMMY_INTEGRATION_TABLES);
  const migrated = new Set(tables.map(({ name }) => name));
  return [
    ...SYMMY_INTEGRATION_TABLES.flatMap((name) => (migrated.has(name) ? [] : [`table ${name}: absent`])),
    ...tables.flatMap((actual) => {
      if (!declared.has(actual.name)) {
        return [`table ${actual.name}: not declared in SYMMY_INTEGRATION_TABLES`];
      }
      const expected = expectedSymmyTableFacts(actual.name);
      return (['enabled', 'forced', 'insert_allowed', 'read_allowed', 'unsafe_mutation'] as const).flatMap((fact) =>
        actual[fact] === expected[fact]
          ? []
          : [`table ${actual.name}: ${fact} is ${String(actual[fact])}, expected ${String(expected[fact])}`],
      );
    }),
  ];
};

/**
 * The enrollment records keep their key, route index and check definitions, and the change tokens come from a sequence
 * no other role may use, which gives every route row its token by default.
 */
const verifyRouteEnrollmentRecords = Effect.fn('SymmySchema.verifyRouteEnrollmentRecords')(function* verifyRecords(
  client: PgClient.PgClient,
) {
  const [records] = yield* client<{
    readonly change_token_definer: boolean;
    readonly change_token_sequence: boolean;
    readonly change_token_sequence_private: boolean;
    readonly constraints: readonly string[] | null;
    readonly primary_key: boolean;
    readonly route_gate_definer: boolean;
    readonly route_index: boolean;
  }>`
    select
      (select array_agg(c.conname::text || ':' || c.contype::text || ':' || c.convalidated::text order by c.conname)
        from pg_catalog.pg_constraint c
        where c.conrelid = 'symmy_integration.route_enrollment_records'::regclass and c.contype <> 'n') as constraints,
      exists(select 1 from pg_catalog.pg_constraint c join pg_catalog.pg_attribute a
          on a.attrelid = c.conrelid and a.attname = 'record_id'
        where c.conrelid = 'symmy_integration.route_enrollment_records'::regclass and c.contype = 'p'
          and c.conkey = array[a.attnum]) as primary_key,
      exists(select 1 from pg_catalog.pg_index i join pg_catalog.pg_class x on x.oid = i.indexrelid
        where i.indrelid = 'symmy_integration.route_enrollment_records'::regclass
          and x.relname = 'symmy_route_enrollment_records_route_idx' and not i.indisunique and i.indisvalid
          and i.indpred is null and i.indexprs is null
          and (select array_agg(a.attname::text order by k.ord)
            from unnest(i.indkey) with ordinality k(attnum, ord)
            join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum)
            = array['tenant_id', 'route_id', 'recorded_at']) as route_index,
      exists(select 1 from pg_catalog.pg_sequences s
        where s.schemaname = 'symmy_integration' and s.sequencename = 'job_route_change_tokens' and not s.cycle
          and s.increment_by = 1 and s.min_value = 1 and s.max_value = 2147483647 and s.cache_size = 1
          and s.sequenceowner = (select pg_catalog.pg_get_userbyid(t.relowner) from pg_catalog.pg_class t
            where t.oid = 'symmy_integration.job_routes'::regclass)) as change_token_sequence,
      not exists(select 1 from pg_catalog.pg_class c
        cross join lateral aclexplode(coalesce(c.relacl, acldefault('s', c.relowner))) a
        where c.oid = 'symmy_integration.job_route_change_tokens'::regclass and a.grantee <> c.relowner)
        as change_token_sequence_private,
      (select p.prosecdef from pg_catalog.pg_proc p
        where p.oid = to_regprocedure('symmy_integration.advance_route_change_token()')) as change_token_definer,
      (select p.prosecdef from pg_catalog.pg_proc p
        where p.oid = to_regprocedure('symmy_integration.publish_route_execution_gate()')) as route_gate_definer
  `;
  if (
    records?.primary_key !== true ||
    !records.route_index ||
    !records.change_token_sequence ||
    !records.change_token_sequence_private ||
    !records.change_token_definer ||
    !records.route_gate_definer ||
    records.constraints?.join(',') !==
      [
        'route_enrollment_records_pkey:p:true',
        'symmy_route_enrollment_records_change_ck:c:true',
        'symmy_route_enrollment_records_text_ck:c:true',
      ].join(',')
  ) {
    yield* new SymmySchemaVerificationError({
      reason: 'Symmy route enrollment record key, index or constraints, or the change token sequence, mismatch',
    });
  }
  const checks = yield* client<{ readonly definition: string; readonly name: string }>`
    select c.conname as name, pg_catalog.pg_get_constraintdef(c.oid) as definition
    from pg_catalog.pg_constraint c
    where c.conrelid = 'symmy_integration.route_enrollment_records'::regclass and c.contype = 'c'
  `;
  // Each mismatch prints PostgreSQL's own text, so one failed run shows the exact definition to compare with.
  const mismatches = ROUTE_ENROLLMENT_RECORD_CHECKS.flatMap(([name, expected]) => {
    const actual = checks.find((check) => check.name === name)?.definition;
    return actual !== undefined && normalizeConstraintDefinition(actual) === normalizeConstraintDefinition(expected)
      ? []
      : [`constraint: ${name}`, `expected: ${expected}`, `actual: ${actual ?? '(none)'}`];
  });
  if (mismatches.length > 0) {
    yield* new SymmySchemaVerificationError({
      reason: ['Symmy route enrollment record check definitions mismatch', ...mismatches].join('\n'),
    });
  }
});

/** Check the company page order and the partial index used to find unsettled effects. */
const verifyJobIndexes = Effect.fn('SymmySchema.verifyJobIndexes')(function* verifyIndex(client: PgClient.PgClient) {
  const [index] = yield* client<{
    readonly page_index: boolean;
    readonly recent_index: boolean;
    readonly record_index: boolean;
    readonly unsettled_index: boolean;
  }>`
    select exists(select 1 from pg_catalog.pg_index i join pg_catalog.pg_class x on x.oid = i.indexrelid
      where i.indrelid = 'symmy_integration.job_effects'::regclass
        and x.relname = 'symmy_job_effects_unsettled_ix' and not i.indisunique and i.indisvalid
        and i.indexprs is null and pg_catalog.pg_get_expr(i.indpred, i.indrelid) = '(state <> ''settled''::text)'
        and (select array_agg(a.attname::text order by k.ord)
          from unnest(i.indkey) with ordinality k(attnum, ord)
          join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum)
          = array['tenant_id', 'job_id']) as unsettled_index,
      exists(select 1 from pg_catalog.pg_index i
        where i.indrelid = 'symmy_integration.job_effects'::regclass
          and i.indexrelid = to_regclass('symmy_integration.symmy_job_effects_recent_ix')
          and i.indisvalid and not i.indisunique and i.indnkeyatts = 2
          and pg_catalog.pg_get_expr(i.indpred, i.indrelid) = '(settled_at IS NOT NULL)'
          and (select array_agg(pg_catalog.pg_get_indexdef(i.indexrelid, n, true) order by n)
            from generate_series(1,2) n) = array['tenant_id','settled_at']) as recent_index,
      exists(select 1 from pg_catalog.pg_index i
        where i.indrelid = 'symmy_integration.job_effects'::regclass
          and i.indexrelid = to_regclass('symmy_integration.symmy_job_effects_record_ix')
          and i.indisvalid and not i.indisunique and i.indpred is null and i.indnkeyatts = 3
          and (select array_agg(pg_catalog.pg_get_indexdef(i.indexrelid, n, true) order by n)
            from generate_series(1,3) n)
            = array['tenant_id','(effect #>> ''{ref,occurrence,record,sourceRecordId}''::text[])','job_id']) as record_index,
      exists(select 1 from pg_catalog.pg_index i
        where i.indrelid = 'symmy_integration.import_jobs'::regclass
          and i.indexrelid = to_regclass('symmy_integration.symmy_import_jobs_page_ix')
          and i.indisvalid and not i.indisunique and i.indpred is null and i.indnkeyatts = 4
          and (select array_agg(pg_catalog.pg_get_indexdef(i.indexrelid, n, true) order by n)
            from generate_series(1,4) n) = array['tenant_id','legal_entity_id','admitted_at','job_id']) as page_index
  `;
  if (index?.recent_index !== true) {
    yield* new SymmySchemaVerificationError({ reason: 'Symmy recent settlement index is absent or mismatched' });
  }
  if (index?.page_index !== true) {
    yield* new SymmySchemaVerificationError({ reason: 'Symmy import page index is absent or mismatched' });
  }
  if (index?.record_index !== true) {
    yield* new SymmySchemaVerificationError({ reason: 'Symmy job effect record index is absent or mismatched' });
  }
  if (index?.unsettled_index !== true) {
    yield* new SymmySchemaVerificationError({ reason: 'Symmy unsettled job effect index is absent or mismatched' });
  }
});

/**
 * The constraints that bind a caller's key to one request, in the durable jobs and in the synchronous admissions: the
 * unique parts, which also serve the lookup of a key, and what a row may say of its request.
 */
const verifyRequestKeyBinding = Effect.fn('SymmySchema.verifyRequestKeyBinding')(function* verifyBinding(
  client: PgClient.PgClient,
) {
  const [binding] = yield* client<{ readonly bound: boolean }>`
    select (select count(*) from pg_catalog.pg_constraint c
        where c.convalidated and (c.conrelid, c.conname, c.contype) in (
          ('symmy_integration.import_jobs'::regclass, 'symmy_import_jobs_request_part_ck', 'c'),
          ('symmy_integration.import_jobs'::regclass, 'symmy_import_jobs_request_body_ck', 'c'),
          ('symmy_integration.sync_admissions'::regclass, 'symmy_sync_admissions_request_part_ck', 'c'))) = 3
      and (select count(*) from (values
          ('symmy_integration.import_jobs'::regclass, 'symmy_import_jobs_request_part_uq',
            'UNIQUE (tenant_id, route_id, route_key, request_digest, request_parts, request_part)'),
          ('symmy_integration.sync_admissions'::regclass, 'symmy_sync_admissions_request_part_uq',
            'UNIQUE (tenant_id, route_id, request_digest, request_parts, request_part)')) expected(relation, name, definition)
        join pg_catalog.pg_constraint c on c.conrelid = expected.relation and c.conname = expected.name
          and pg_catalog.pg_get_constraintdef(c.oid) = expected.definition) = 2 as bound
  `;
  if (binding?.bound !== true) {
    yield* new SymmySchemaVerificationError({ reason: 'Symmy request key constraints are absent or mismatched' });
  }
});

export interface SymmyExecutionRoutineFacts {
  readonly definer: boolean;
  readonly name: string;
  readonly public_execute: boolean;
  readonly result_type: string;
  readonly runtime_execute: boolean;
  readonly safe_settings: boolean;
}

/** Exact migrated routines and each routine's native execution boundary; no extra or insecure routine is admitted. */
export const symmyExecutionRoutineMismatches = (routines: readonly SymmyExecutionRoutineFacts[]): readonly string[] => {
  const routineNames = [
    'advance_route_change_token',
    'answer_symmy_owner_call',
    'can_execute_symmy_job_effect',
    'carry_variant_sales_terms',
    'checked_symmy_outcome',
    'claim_symmy_job_effect',
    'claim_symmy_job_notification',
    'claim_symmy_owner_call',
    'compact_symmy_job_plan',
    'erase_symmy_effect_payload',
    'erase_symmy_plan_payload',
    'find_symmy_media_asset',
    'forget_shop_copies',
    'guard_route_enrollment_record',
    'guard_symmy_membership_route',
    'is_operation_extension',
    'is_unit_extension',
    'lock_membership_pin_authority',
    'lock_symmy_enrollment_snapshot',
    'lock_symmy_privacy_execution',
    'mark_symmy_job_effect_blocked',
    'mark_symmy_job_effect_indeterminate',
    'mark_symmy_job_effect_unavailable',
    'materialize_demo_group_membership_route',
    'pin_symmy_fixture_plan',
    'pin_symmy_owner_call',
    'publish_route_execution_gate',
    'purge_symmy_job_intents',
    'purge_symmy_sync_intents',
    'queue_shop_copy',
    'queue_stock_copy',
    'read_symmy_job_effect',
    'read_symmy_job_effect_state',
    'read_symmy_job_effect_states',
    'read_symmy_job_execution',
    'read_symmy_job_lifecycle',
    'read_symmy_job_notification_wake',
    'read_symmy_job_outcomes',
    'read_symmy_job_request',
    'read_symmy_job_staff_facts',
    'read_symmy_privacy_execution',
    'read_symmy_sync_lifecycle',
    'record_symmy_media_asset',
    'record_symmy_membership_orders',
    'record_symmy_owner_executor',
    'record_symmy_owner_invocation',
    'record_symmy_owner_receipt',
    'record_symmy_owner_request',
    'record_symmy_price_change',
    'record_symmy_privacy_execution',
    'record_symmy_resolved_effect',
    'release_symmy_owner_call',
    'replace_symmy_media_asset',
    'requeue_erased_job_copies',
    'requeue_erased_stock_copies',
    'require_membership_order_binding',
    'require_membership_order_reservation',
    'require_symmy_effect_pins',
    'reserve_symmy_membership_order',
    'reserve_symmy_membership_orders',
    'restore_symmy_job_plan',
    'restrict_membership_pin_retirement',
    'settle_fenced_membership_orders',
    'settle_symmy_job_effect',
    'settle_symmy_job_notification',
    'stamp_effect_settlement',
    'symmy_job_effect_pin',
    'symmy_job_waits_for_older',
    'symmy_membership_ledger_namespace',
    'symmy_membership_lineage',
    'symmy_next_job_in_turn',
    'symmy_original_route_active',
    'symmy_source_selector_code',
    'symmy_superseded_customers',
  ];
  // Trigger and fixture routines the runtime role never calls directly.
  const privateRoutines = new Set([
    'checked_symmy_outcome',
    'advance_route_change_token',
    'carry_variant_sales_terms',
    'erase_symmy_effect_payload',
    'erase_symmy_plan_payload',
    'forget_shop_copies',
    'guard_route_enrollment_record',
    'guard_symmy_membership_route',
    'is_operation_extension',
    'is_unit_extension',
    'lock_membership_pin_authority',
    'materialize_demo_group_membership_route',
    'publish_route_execution_gate',
    'require_membership_order_binding',
    'require_membership_order_reservation',
    'require_symmy_effect_pins',
    'restore_symmy_job_plan',
    'restrict_membership_pin_retirement',
    'settle_fenced_membership_orders',
    'queue_shop_copy',
    'queue_stock_copy',
    'requeue_erased_job_copies',
    'requeue_erased_stock_copies',
    'stamp_effect_settlement',
    'symmy_membership_ledger_namespace',
    'symmy_membership_lineage',
    'symmy_original_route_active',
  ]);
  const invokerRoutines = new Set([
    'carry_variant_sales_terms',
    'checked_symmy_outcome',
    'compact_symmy_job_plan',
    'erase_symmy_effect_payload',
    'erase_symmy_plan_payload',
    'forget_shop_copies',
    'guard_route_enrollment_record',
    'is_operation_extension',
    'is_unit_extension',
    'pin_symmy_fixture_plan',
    'restore_symmy_job_plan',
    'settle_fenced_membership_orders',
    'queue_shop_copy',
    'queue_stock_copy',
    'requeue_erased_job_copies',
    'requeue_erased_stock_copies',
    'stamp_effect_settlement',
    'symmy_job_effect_pin',
    'symmy_membership_ledger_namespace',
    'symmy_membership_lineage',
    'symmy_original_route_active',
    'symmy_source_selector_code',
  ]);
  const actualNames = routines.map((routine) => routine.name);
  const inventory =
    actualNames.join(',') === routineNames.join(',')
      ? []
      : [`routines: expected ${routineNames.join(', ')}`, `routines: actual ${actualNames.join(', ')}`];
  return [
    ...inventory,
    ...routines.flatMap((routine) => [
      ...(routine.name === 'read_symmy_job_staff_facts' && routine.result_type !== 'TABLE(facts jsonb, state text)'
        ? [`routine ${routine.name}: expected TABLE(facts jsonb, state text), got ${routine.result_type}`]
        : []),
      ...(routine.public_execute ? [`routine ${routine.name}: PUBLIC may execute it`] : []),
      ...(routine.safe_settings ? [] : [`routine ${routine.name}: search_path or row_security setting is missing`]),
      ...(routine.runtime_execute === !privateRoutines.has(routine.name)
        ? []
        : [
            `routine ${routine.name}: runtime_execute is ${routine.runtime_execute}, expected ${!routine.runtime_execute}`,
          ]),
      ...(routine.definer === !invokerRoutines.has(routine.name)
        ? []
        : [`routine ${routine.name}: security definer is ${routine.definer}, expected ${!routine.definer}`]),
    ]),
  ];
};

const verifySettlementTrigger = Effect.fn('SymmySchema.verifySettlementTrigger')(function* verifyHook(
  client: PgClient.PgClient,
) {
  const [stamp] = yield* client<{ readonly installed: boolean }>`
    select exists(select from pg_catalog.pg_trigger t
      where t.tgrelid = 'symmy_integration.job_effects'::regclass and t.tgtype = 19
      and t.tgname = 'symmy_effect_settlement' and t.tgenabled = 'O'
      and t.tgfoid = 'symmy_integration.stamp_effect_settlement()'::regprocedure) as installed`;
  if (stamp?.installed !== true) {
    yield* new SymmySchemaVerificationError({ reason: 'Symmy settlement trigger is missing' });
  }
  const [queue] = yield* client<{ readonly installed: boolean }>`
    select 2 = (select count(*) from pg_catalog.pg_trigger t
      where t.tgrelid = 'symmy_integration.job_effects'::regclass and t.tgtype = 17
      and t.tgname in ('symmy_effect_shop_copy', 'symmy_effect_price_step') and t.tgenabled = 'O'
      and t.tgfoid = 'symmy_integration.queue_shop_copy()'::regprocedure) as installed`;
  const [erased] = yield* client<{ readonly installed: boolean }>`
    select exists(select from pg_catalog.pg_trigger t
      where t.tgrelid = 'symmy_integration.import_jobs'::regclass and t.tgtype = 17
      and t.tgname = 'symmy_erased_job_copies' and t.tgenabled = 'O'
      and t.tgfoid = 'symmy_integration.requeue_erased_job_copies()'::regprocedure) as installed`;
  if (queue?.installed !== true || erased?.installed !== true) {
    yield* new SymmySchemaVerificationError({ reason: 'Symmy shop copy trigger is missing' });
  }
  const [stock] = yield* client<{ readonly installed: boolean }>`
    select exists(select from pg_catalog.pg_trigger t
      where t.tgrelid = 'symmy_integration.sync_admission_attempts'::regclass and t.tgtype = 5
      and t.tgname = 'symmy_attempt_stock_copy' and t.tgenabled = 'O'
      and t.tgfoid = 'symmy_integration.queue_stock_copy()'::regprocedure) as installed`;
  const [erasedStock] = yield* client<{ readonly installed: boolean }>`
    select exists(select from pg_catalog.pg_trigger t
      where t.tgrelid = 'symmy_integration.sync_admissions'::regclass and t.tgtype = 17
      and t.tgname = 'symmy_erased_stock_copies' and t.tgenabled = 'O'
      and t.tgfoid = 'symmy_integration.requeue_erased_stock_copies()'::regprocedure) as installed`;
  if (stock?.installed !== true || erasedStock?.installed !== true) {
    yield* new SymmySchemaVerificationError({ reason: 'Symmy stock copy trigger is missing' });
  }
  const [terms] = yield* client<{ readonly installed: boolean }>`
    select exists(select from pg_catalog.pg_trigger t
      where t.tgrelid = 'symmy_integration.variant_sales_terms'::regclass and t.tgtype = 21
      and t.tgname = 'symmy_variant_terms_carry' and t.tgenabled = 'O'
      and t.tgfoid = 'symmy_integration.carry_variant_sales_terms()'::regprocedure) as installed`;
  if (terms?.installed !== true) {
    yield* new SymmySchemaVerificationError({ reason: 'Symmy sales terms trigger is missing' });
  }
});

const verifyDemoMembershipTrigger = Effect.fn('SymmySchema.verifyDemoMembershipTrigger')(function* verifyHook(
  client: PgClient.PgClient,
) {
  const [hook] = yield* client<{ readonly demo_membership_trigger_safe: boolean }>`
    select exists(
      select 1
        from pg_catalog.pg_trigger as trigger_record
        join pg_catalog.pg_class as relation on relation.oid = trigger_record.tgrelid
        join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        join pg_catalog.pg_proc as routine on routine.oid = trigger_record.tgfoid
        join pg_catalog.pg_namespace as routine_namespace on routine_namespace.oid = routine.pronamespace
       where namespace.nspname = 'commerce_customer_context'
         and relation.relname = 'customer_group_definition_source_bindings'
         and trigger_record.tgname = 'symmy_demo_group_membership_route'
         and not trigger_record.tgisinternal
         and trigger_record.tgtype = 21
         and trigger_record.tgconstraint = 0
         and trigger_record.tgenabled = 'O'
         and trigger_record.tgnargs = 0
         and trigger_record.tgqual is null
         and trigger_record.tgattr = ''::pg_catalog.int2vector
         and routine_namespace.nspname = 'symmy_integration'
         and routine.proname = 'materialize_demo_group_membership_route'
         and routine.prosecdef
         and not has_function_privilege('ontos_runtime', routine.oid, 'EXECUTE')
    ) as demo_membership_trigger_safe
  `;
  if (hook?.demo_membership_trigger_safe !== true) {
    yield* new SymmySchemaVerificationError({
      reason: 'Symmy Commerce demo membership trigger is absent or unsafe',
    });
  }
});

export { verifyDemoMembershipTrigger };

const verification = Effect.gen(function* verifySymmySchema() {
  const client = yield* PgClient.PgClient;
  const database = yield* makeWithDefaults({ relations: symmyIntegrationRelations });
  yield* database.select().from(gatewayAssertionRedemptions).limit(0);
  yield* database.select().from(symmyImportJobs).limit(0);
  yield* database.select().from(symmyJobRoutes).limit(0);
  yield* database.select().from(symmyJobEffects).limit(0);
  yield* database.select().from(symmyJobNotifications).limit(0);
  yield* database.select().from(symmyJobRetentionTombstones).limit(0);
  yield* database.select().from(symmySyncAdmissions).limit(0);
  yield* database.select().from(symmySyncAdmissionAttempts).limit(0);
  yield* database.select().from(symmyJobPrivacyExecutions).limit(0);
  yield* database.select().from(symmyRouteEnrollmentRecords).limit(0);
  yield* database.select().from(symmyMembershipSourceOrders).limit(0);
  yield* database.select().from(symmyMediaAssets).limit(0);
  yield* database.select().from(symmyShopCopies).limit(0);
  // The catalog is used only by this operator-side verifier.
  const tables = yield* client<SymmyTableFacts>`
    select c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
      has_table_privilege('ontos_runtime', c.oid, 'SELECT') as read_allowed,
      has_table_privilege('ontos_runtime', c.oid, 'INSERT') as insert_allowed,
      has_table_privilege('ontos_runtime', c.oid, 'DELETE') as delete_allowed,
      (
        has_table_privilege('ontos_runtime', c.oid, 'UPDATE')
        or has_table_privilege('ontos_runtime', c.oid, 'TRUNCATE')
        or has_table_privilege('ontos_runtime', c.oid, 'REFERENCES')
        or has_table_privilege('ontos_runtime', c.oid, 'TRIGGER')
      ) as unsafe_mutation
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'symmy_integration' and c.relkind in ('r', 'p')
    order by c.relname
  `;
  const tableMismatches = symmyTableInventoryMismatches(tables);
  if (tableMismatches.length > 0) {
    yield* new SymmySchemaVerificationError({
      reason: ['Symmy table inventory, scope or runtime grants mismatch', ...tableMismatches].join('\n'),
    });
  }
  const [runtime] = yield* client<{
    readonly journal_exists: boolean;
    readonly record_guard_trigger_enabled: boolean;
    readonly record_truncate_trigger_enabled: boolean;
    readonly route_change_token_trigger_enabled: boolean;
    readonly route_gate_trigger_enabled: boolean;
    readonly schema_create: boolean;
    readonly schema_usage: boolean;
  }>`
    select to_regclass('drizzle.__drizzle_migrations_symmy_integration') is not null as journal_exists,
      exists(select 1 from pg_catalog.pg_trigger t
        where t.tgrelid = 'symmy_integration.job_routes'::regclass
          and t.tgname = 'symmy_job_route_publish_execution_gate' and t.tgenabled = 'O'
          and t.tgtype = 29 -- row-level AFTER INSERT, UPDATE and DELETE
          and t.tgfoid = to_regprocedure('symmy_integration.publish_route_execution_gate()'))
        as route_gate_trigger_enabled,
      exists(select 1 from pg_catalog.pg_trigger t
        where t.tgrelid = 'symmy_integration.job_routes'::regclass
          and t.tgname = 'symmy_job_routes_change_token' and t.tgenabled = 'O'
          and t.tgtype = 23 -- row-level BEFORE INSERT and UPDATE
          and t.tgfoid = to_regprocedure('symmy_integration.advance_route_change_token()'))
        as route_change_token_trigger_enabled,
      exists(select 1 from pg_catalog.pg_trigger t
        where t.tgrelid = 'symmy_integration.route_enrollment_records'::regclass
          and t.tgname = 'symmy_route_enrollment_records_guard' and t.tgenabled = 'O'
          and t.tgtype = 31 -- row-level BEFORE INSERT, UPDATE and DELETE
          and t.tgfoid = to_regprocedure('symmy_integration.guard_route_enrollment_record()'))
        as record_guard_trigger_enabled,
      exists(select 1 from pg_catalog.pg_trigger t
        where t.tgrelid = 'symmy_integration.route_enrollment_records'::regclass
          and t.tgname = 'symmy_route_enrollment_records_no_truncate' and t.tgenabled = 'O'
          and t.tgtype = 34 -- statement-level BEFORE TRUNCATE
          and t.tgfoid = to_regprocedure('symmy_integration.guard_route_enrollment_record()'))
        as record_truncate_trigger_enabled,
      has_schema_privilege('ontos_runtime', 'symmy_integration', 'CREATE') as schema_create,
      has_schema_privilege('ontos_runtime', 'symmy_integration', 'USAGE') as schema_usage
  `;
  if (
    runtime?.journal_exists !== true ||
    !runtime.route_gate_trigger_enabled ||
    !runtime.route_change_token_trigger_enabled ||
    !runtime.record_guard_trigger_enabled ||
    !runtime.record_truncate_trigger_enabled ||
    !runtime.schema_usage ||
    runtime.schema_create
  ) {
    yield* new SymmySchemaVerificationError({
      reason:
        'Symmy migration journal, route gate, change token or record triggers, or runtime schema privileges mismatch',
    });
  }
  yield* verifySettlementTrigger(client);
  yield* verifyDemoMembershipTrigger(client);
  // The reservation, scoped dispatch pin and its non-removable authorities must all be enforced.
  const [ledgerTriggers] = yield* client<{ enabled: boolean }>`
    select (select count(*) from pg_catalog.pg_trigger t where t.tgenabled = 'O' and (
        (t.tgrelid = 'symmy_integration.job_effects'::regclass
          and t.tgname = 'symmy_membership_reservation_at_commit' and t.tgdeferrable and t.tginitdeferred
          and t.tgtype = 21 -- row-level AFTER INSERT and UPDATE
          and (select array_agg(a.attname order by a.attname) from unnest(t.tgattr) k(attnum)
            join pg_catalog.pg_attribute a on a.attrelid = t.tgrelid and a.attnum = k.attnum) = array['effect']::name[]
          and strpos(pg_catalog.pg_get_triggerdef(t.oid), ${MEMBERSHIP_RESERVATION_WHEN}) > 0
          and t.tgfoid = to_regprocedure('symmy_integration.require_membership_order_reservation()'))
        or (t.tgrelid = 'symmy_integration.membership_source_orders'::regclass
          and t.tgname = 'symmy_membership_order_bound_at_commit' and t.tgdeferrable and t.tginitdeferred
          and t.tgtype = 5 and t.tgqual is null -- unconditional row-level AFTER INSERT
          and t.tgfoid = to_regprocedure('symmy_integration.require_membership_order_binding()'))
        or (t.tgrelid = 'symmy_integration.job_routes'::regclass
          and t.tgname = 'symmy_job_routes_membership_contract'
          and t.tgqual is null and cardinality(t.tgattr::smallint[])=0 and t.tgtype = 23 -- row-level BEFORE INSERT and UPDATE
          and t.tgfoid = to_regprocedure('symmy_integration.guard_symmy_membership_route()'))
        -- A claim trusts an effect row to be the one its plan pins, because every insert is checked.
        or (t.tgtype=4 and t.tgqual is null and t.tgnewtable = 'planned' -- statement-level AFTER INSERT
          and t.tgrelid='symmy_integration.job_effects'::regclass and t.tgname='symmy_job_effects_pinned'
          and t.tgfoid=to_regprocedure('symmy_integration.require_symmy_effect_pins()'))
        or (t.tgtype=19 and t.tgrelid='symmy_integration.job_effects'::regclass and t.tgname='membership_pin_authority'
          and t.tgfoid=to_regprocedure('symmy_integration.lock_membership_pin_authority()'))
        or (t.tgtype=17 and t.tgfoid=to_regprocedure('symmy_integration.restrict_membership_pin_retirement()')
          and (t.tgrelid,t.tgname) in (('core.access_workload_bindings'::regclass,'membership_pin_workload_retirement'),
             ('core.principals'::regclass,'membership_pin_executor_retirement'),('core.outbox_deliveries'::regclass,'membership_pin_delivery_retirement')))
      )) = 8 as enabled`;
  if (!(ledgerTriggers?.enabled ?? false)) {
    yield* new SymmySchemaVerificationError({ reason: 'Membership ledger or effect pin triggers mismatch' });
  }
  yield* verifyRouteEnrollmentRecords(client);
  yield* verifyJobIndexes(client);
  yield* verifyRequestKeyBinding(client);
  const routines = yield* client<SymmyExecutionRoutineFacts>`
    select p.proname as name, p.prosecdef as definer, pg_catalog.pg_get_function_result(p.oid) as result_type,
      exists(select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_execute,
      has_function_privilege('ontos_runtime', p.oid, 'EXECUTE') as runtime_execute,
      case when p.proname in ('is_operation_extension', 'is_unit_extension') then
          p.proconfig = array['search_path=pg_catalog, pg_temp']
          and p.oid in (to_regprocedure('symmy_integration.is_operation_extension(text,jsonb,jsonb)'),
            to_regprocedure('symmy_integration.is_unit_extension(text,jsonb,jsonb)'))
          and p.prorettype = 'boolean'::regtype and p.provolatile = 'i' and p.proisstrict
        else p.proconfig @> array['search_path=pg_catalog, symmy_integration, pg_temp'] end
        and (not p.prosecdef or p.proconfig @> array['row_security=on'])
        and (p.proname <> 'restore_symmy_job_plan' or p.provolatile = 's') as safe_settings
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'symmy_integration' order by p.proname
  `;
  const routineMismatches = symmyExecutionRoutineMismatches(routines);
  if (routineMismatches.length > 0) {
    yield* new SymmySchemaVerificationError({
      reason: ['Symmy execution routine inventory or runtime grants mismatch', ...routineMismatches].join('\n'),
    });
  }
});

const adminClientLive = Layer.unwrap(
  loadDatabaseConnectionPair().pipe(
    Effect.map((connections) => PgClient.layer({ url: Redacted.make(connections.admin.connectionString) })),
  ),
);
export const databaseVerification = Layer.effectDiscard(verification).pipe(
  Layer.provide(adminClientLive),
  Layer.provide(Layer.mergeAll(NodeServices.layer, Reactivity.layer)),
);
if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(Layer.build(databaseVerification)));
}
