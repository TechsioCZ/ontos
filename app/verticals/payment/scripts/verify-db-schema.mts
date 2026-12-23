import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Array as EffectArray, Console, Effect, Layer, Order, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import {
  PAYMENT_SCHEMA_NAME,
  PAYMENT_TABLE_INVENTORY,
  PAYMENT_TABLES,
  paymentRelations,
} from '../src/database/schema.ts';
import { PSP_WORKER_ROUTINES } from '../src/persistence/psp-worker-routines.ts';

class PaymentSchemaVerificationFailed extends Schema.TaggedError<PaymentSchemaVerificationFailed>()(
  'PaymentSchemaVerificationFailed',
  { reason: Schema.String },
) {}
const failure = (reason: string, cause?: unknown) => {
  const error = new PaymentSchemaVerificationFailed({ reason });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { value: cause });
};
const sortedTableInventory = EffectArray.sort(PAYMENT_TABLE_INVENTORY, Order.String);
const redemptionTable = 'gateway_assertion_redemptions';
/** Worker-owned C17 rows: readable by the runtime role, written only through the scoped routines. */
const routineWrittenTables = ['psp_provider_dispatches', 'psp_provider_evidence'] as const;
/** Transient payer contacts: the runtime role may only insert; the scoped routines read and delete them. */
const insertOnlyTables = ['psp_operation_payer_contacts'] as const;
/** Cross-Tenant maintenance routines of the reconciliation driver; they refuse inside an operational scope. */
const crossTenantRoutines = ['list_due_gateway_reconciliation', 'purge_expired_payer_contacts'] as const;
/** Tenant-only route resolution of the workload binding route Read; it refuses under a Legal Entity scope. */
const tenantScopedRoutines = ['psp_resolve_binding_route'] as const;
/** The only Payment routines the runtime role may execute: SECURITY DEFINER with a pinned search_path. */
const executableRoutines = EffectArray.sort(
  [...PSP_WORKER_ROUTINES.map((routine) => routine.name), ...crossTenantRoutines, ...tenantScopedRoutines],
  Order.String,
);
const expectedTriggers = EffectArray.sort(
  [
    'payment_authorizations_append_only',
    'payment_economic_effect_attributions_append_only',
    'payment_method_enablement_revisions_append_only',
    'payment_method_enablements_no_delete',
    'payment_method_enablements_transition',
    'payment_observations_append_only',
    'payment_operations_lineage',
    'payment_operations_no_delete',
    'payment_operations_transition',
    'payment_outcome_transitions_append_only',
    'payment_outcome_transitions_durable_work',
    'payment_payments_no_delete',
    'payment_payments_transition',
    'payment_psp_binding_revisions_append_only',
    'payment_psp_bindings_credential',
    'payment_psp_bindings_no_delete',
    'payment_psp_binding_routes_append_only',
    'payment_psp_bindings_transition',
    'payment_psp_credentials_binding',
    'payment_psp_credentials_no_delete',
    'payment_psp_credentials_transition',
    'payment_psp_dispatches_insert',
    'payment_psp_dispatches_no_delete',
    'payment_psp_dispatches_transition',
    'payment_psp_enablement_revisions_append_only',
    'payment_psp_enablements_no_delete',
    'payment_psp_enablements_transition',
    'payment_psp_evidence_insert',
    'payment_psp_evidence_no_delete',
    'payment_psp_evidence_transition',
    'payment_psp_notifications_insert',
    'payment_psp_notifications_no_delete',
    'payment_psp_notifications_transition',
    'payment_reconciliation_cases_no_delete',
    'payment_reconciliation_cases_transition',
    'payment_reconciliation_decisions_append_only',
    'payment_recovery_requests_append_only',
    'payment_refund_item_claims_no_delete',
    'payment_refund_item_claims_transition',
    'payment_source_authorities_no_delete',
    'payment_source_authorities_transition',
    'payment_source_authority_revisions_append_only',
  ],
  Order.String,
);
/** The only runtime-updatable columns; every other business column is insert-once. */
const updatableColumns = EffectArray.sort(
  [
    'method_enablements.action_invocation_id',
    'method_enablements.actor_principal_id',
    'method_enablements.composition_revision',
    'method_enablements.configured_at',
    'method_enablements.enabled',
    'method_enablements.reason',
    'method_enablements.revision',
    'payment_operations.outcome',
    'payment_operations.outcome_revision',
    'payments.aggregate_version',
    'payments.coverage_revision',
    'psp_credential_revisions.retired_at',
    'psp_credential_revisions.retired_by_action_invocation_id',
    'psp_credential_revisions.status',
    'psp_gateway_enablements.action_invocation_id',
    'psp_gateway_enablements.actor_principal_id',
    'psp_gateway_enablements.binding_id',
    'psp_gateway_enablements.composition_revision',
    'psp_gateway_enablements.configured_at',
    'psp_gateway_enablements.enabled',
    'psp_gateway_enablements.environment',
    'psp_gateway_enablements.reason',
    'psp_gateway_enablements.return_url',
    'psp_gateway_enablements.revision',
    'psp_provider_account_bindings.action_invocation_id',
    'psp_provider_account_bindings.actor_principal_id',
    'psp_provider_account_bindings.composition_revision',
    'psp_provider_account_bindings.configured_at',
    'psp_provider_account_bindings.current_credential_revision',
    'psp_provider_account_bindings.notification_url',
    'psp_provider_account_bindings.reason',
    'psp_provider_account_bindings.revision',
    'psp_provider_account_bindings.status',
    'reconciliation_cases.closed_at',
    'reconciliation_cases.revision',
    'reconciliation_cases.status',
    'refund_item_claims.active',
    'refund_item_claims.released_at',
    'refund_item_claims.released_by_action_invocation_id',
    'source_authorities.action_invocation_id',
    'source_authorities.actor_principal_id',
    'source_authorities.composition_revision',
    'source_authorities.configured_at',
    'source_authorities.reason',
    'source_authorities.refund_route',
    'source_authorities.revision',
    'source_authorities.status',
  ],
  Order.String,
);
const requiredUniqueIndexes = [
  'payment_operations_one_collect_lineage_uk',
  'payment_refund_item_claims_active_item_uk',
  'payment_psp_bindings_current_uk',
  'payment_psp_credentials_active_uk',
  'payment_psp_dispatches_return_token_uk',
] as const;

const sameList = (actual: readonly string[], expected: readonly string[]) =>
  actual.length === expected.length && actual.every((value, index) => value === expected[index]);

const verify = Effect.gen(function* verifyPaymentSchema() {
  const client = yield* PgClient.PgClient;
  const database = yield* makeWithDefaults({ relations: paymentRelations });
  // Every owner table is also reached through its typed Drizzle reference.
  yield* Effect.forEach(PAYMENT_TABLES, (table) => database.select().from(table).limit(0), {
    concurrency: 1,
    discard: true,
  }).pipe(Effect.mapError((cause) => failure('A typed Payment table is unreachable', cause)));
  const tables = yield* client
    .unsafe<{ readonly name: string; readonly safe: boolean }>(
      `
    select c.relname as name,
      case when c.relname = $2 then
          not c.relrowsecurity and not c.relforcerowsecurity
          and has_table_privilege('ontos_runtime', c.oid, 'SELECT') and has_table_privilege('ontos_runtime', c.oid, 'INSERT')
          and has_table_privilege('ontos_runtime', c.oid, 'DELETE') and not has_table_privilege('ontos_runtime', c.oid, 'UPDATE')
        when c.relname = any($3::text[]) then
          c.relrowsecurity and c.relforcerowsecurity
          and has_table_privilege('ontos_runtime', c.oid, 'SELECT') and not has_table_privilege('ontos_runtime', c.oid, 'INSERT')
          and not has_table_privilege('ontos_runtime', c.oid, 'UPDATE')
          and not has_table_privilege('ontos_runtime', c.oid, 'DELETE')
          and (select count(*) from pg_catalog.pg_policy p where p.polrelid = c.oid) = 4
        when c.relname = any($4::text[]) then
          c.relrowsecurity and c.relforcerowsecurity
          and not has_table_privilege('ontos_runtime', c.oid, 'SELECT') and has_table_privilege('ontos_runtime', c.oid, 'INSERT')
          and not has_table_privilege('ontos_runtime', c.oid, 'UPDATE')
          and not has_table_privilege('ontos_runtime', c.oid, 'DELETE')
          and (select count(*) from pg_catalog.pg_policy p where p.polrelid = c.oid) = 4
        else
          c.relrowsecurity and c.relforcerowsecurity
          and has_table_privilege('ontos_runtime', c.oid, 'SELECT') and has_table_privilege('ontos_runtime', c.oid, 'INSERT')
          and not has_table_privilege('ontos_runtime', c.oid, 'DELETE')
          and (select count(*) from pg_catalog.pg_policy p where p.polrelid = c.oid) = 4
        end
      and not has_table_privilege('ontos_runtime', c.oid, 'TRUNCATE')
      and not has_table_privilege('ontos_runtime', c.oid, 'TRIGGER')
      and not has_table_privilege('ontos_runtime', c.oid, 'REFERENCES')
      and not exists (
        select 1 from pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
        where acl.grantee = 0
      ) as safe
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = $1 and c.relkind in ('r', 'p') order by c.relname`,
      [PAYMENT_SCHEMA_NAME, redemptionTable, `{${routineWrittenTables.join(',')}}`, `{${insertOnlyTables.join(',')}}`],
    )
    .pipe(Effect.mapError((cause) => failure('Unable to read the Payment table catalog', cause)));
  if (
    !sameList(
      tables.map((table) => table.name),
      sortedTableInventory,
    ) ||
    tables.some((table) => !table.safe)
  ) {
    return yield* failure('Payment tables, forced RLS, policies or table privileges differ from the owner contract');
  }
  const columns = yield* client
    .unsafe<{ readonly name: string }>(
      `
    select c.relname || '.' || a.attname as name
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where n.nspname = $1 and c.relkind in ('r', 'p') and c.relname <> $2
      and has_column_privilege('ontos_runtime', c.oid, a.attnum, 'UPDATE')
    order by 1`,
      [PAYMENT_SCHEMA_NAME, redemptionTable],
    )
    .pipe(Effect.mapError((cause) => failure('Unable to read Payment column privileges', cause)));
  if (
    !sameList(
      columns.map((column) => column.name),
      updatableColumns,
    )
  ) {
    return yield* failure('Payment runtime column update privileges differ from the owner contract');
  }
  const triggers = yield* client
    .unsafe<{ readonly name: string }>(
      `select t.tgname as name from pg_catalog.pg_trigger t join pg_catalog.pg_class c on c.oid = t.tgrelid
       join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and not t.tgisinternal order by t.tgname`,
      [PAYMENT_SCHEMA_NAME],
    )
    .pipe(Effect.mapError((cause) => failure('Unable to read Payment triggers', cause)));
  if (
    !sameList(
      triggers.map((trigger) => trigger.name),
      expectedTriggers,
    )
  ) {
    return yield* failure('Payment append-only and transition triggers differ from the owner contract');
  }
  const routines = yield* client
    .unsafe<{ readonly name: string; readonly safe: boolean }>(
      `select p.proname as name,
         p.prosecdef and coalesce('search_path=pg_catalog, pg_temp' = any(p.proconfig), false) as safe
       from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
       where n.nspname = $1 and has_function_privilege('ontos_runtime', p.oid, 'EXECUTE') order by p.proname`,
      [PAYMENT_SCHEMA_NAME],
    )
    .pipe(Effect.mapError((cause) => failure('Unable to read Payment routine privileges', cause)));
  if (
    !sameList(
      routines.map((routine) => routine.name),
      executableRoutines,
    ) ||
    routines.some((routine) => !routine.safe)
  ) {
    return yield* failure('Payment runtime routine privileges differ from the scoped worker routine contract');
  }
  const [infrastructure] = yield* client
    .unsafe<{
      readonly journal: number;
      readonly partial_unique_indexes: number;
      readonly public_routines: number;
      readonly safe_role: boolean;
      readonly safe_schema: boolean;
      readonly unvalidated_constraints: number;
    }>(
      `
    select
      (select count(*)::integer from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'drizzle' and c.relname = '__drizzle_migrations_payment') as journal,
      not r.rolsuper and not r.rolbypassrls as safe_role,
      has_schema_privilege('ontos_runtime', $1, 'USAGE') and not has_schema_privilege('ontos_runtime', $1, 'CREATE') as safe_schema,
      (select count(*)::integer from pg_catalog.pg_index i join pg_catalog.pg_class c on c.oid = i.indexrelid
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = $1 and i.indisunique and i.indpred is not null and c.relname = any($2::text[])) as partial_unique_indexes,
      (select count(*)::integer from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = $1
          and exists (select 1 from pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl where acl.grantee = 0)) as public_routines,
      (select count(*)::integer from pg_catalog.pg_constraint k join pg_catalog.pg_namespace n on n.oid = k.connamespace
        where n.nspname = $1 and not k.convalidated) as unvalidated_constraints
    from pg_catalog.pg_roles r where r.rolname = 'ontos_runtime'`,
      [PAYMENT_SCHEMA_NAME, `{${requiredUniqueIndexes.join(',')}}`],
    )
    .pipe(Effect.mapError((cause) => failure('Unable to read Payment infrastructure', cause)));
  if (
    infrastructure === undefined ||
    infrastructure.journal !== 1 ||
    !infrastructure.safe_role ||
    !infrastructure.safe_schema ||
    infrastructure.partial_unique_indexes !== requiredUniqueIndexes.length ||
    infrastructure.public_routines !== 0 ||
    infrastructure.unvalidated_constraints !== 0
  ) {
    return yield* failure(
      'Payment journal, role, schema, partial unique, routine privileges or constraint validation are unsafe',
    );
  }
  return PAYMENT_TABLES.length;
});

const databaseLayer = Layer.effect(
  PgClient.PgClient,
  Effect.gen(function* connectPaymentVerifier() {
    const connections = yield* loadDatabaseConnectionPair();
    return yield* PgClient.makeClient({ url: Redacted.make(connections.admin.connectionString) }).pipe(
      Effect.mapError((cause) => failure('Unable to connect the Payment verifier', cause)),
    );
  }),
).pipe(Layer.provide(Reactivity.layer));
export const databaseVerification = Layer.effectDiscard(
  verify.pipe(
    Effect.tap((tableCount) =>
      Console.log(
        `Verified ${tableCount} payment tables: forced RLS, least privilege, append-only ledgers, collect lineage, scoped worker routines and validated constraints`,
      ),
    ),
  ),
).pipe(Layer.provide(Layer.mergeAll(Reactivity.layer, databaseLayer)));
if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(Layer.build(databaseVerification)));
}
