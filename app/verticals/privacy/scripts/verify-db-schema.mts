import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Array as EffectArray, Console, Effect, Layer, Order, Redacted, Schema } from 'effect';
import { PgClient } from '@effect/sql-pg';
import { Reactivity } from 'effect/reactivity';

import {
  PRIVACY_SCHEMA_NAME,
  PRIVACY_TABLE_INVENTORY,
  PRIVACY_TABLES,
  PRIVACY_INGRESS_TABLE_INVENTORY,
} from '../src/database/schema.ts';

const INGRESS_TABLES: ReadonlySet<string> = new Set(PRIVACY_INGRESS_TABLE_INVENTORY);

const EXPECTED_TABLES = EffectArray.sort(
  PRIVACY_TABLES.map((table) => getTableConfig(table).name),
  Order.String,
);

const IMMUTABLE_TABLES = [
  'anti_resurrection_protections',
  'applicability_decisions',
  'applicability_policies',
  'consent_decisions',
  'consent_scope_bindings',
  'disposition_decisions',
  'dsr_deadlines',
  'dsr_delivery_evidence',
  'dsr_resolver_assignments',
  'dsr_responses',
  'dsr_substantive_decisions',
  'dsr_verifications',
  'eligibility_evidence',
  'legal_basis_assignments',
  'legal_holds',
  'notice_acknowledgements',
  'notice_provisions',
  'notice_versions',
  'owner_contributions',
  'owner_execution_outcomes',
  'processing_activity_lifecycle_events',
  'processing_interventions',
  'purpose_versions',
  'privacy_representations',
  'responsibility_assignments',
  'retention_exceptions',
  'retention_rules',
] as const;

const IMMUTABLE_TABLE_SET = new Set<string>(IMMUTABLE_TABLES);

const EXPECTED_IMMUTABLE_TRIGGERS = [
  'anti_resurrection_protections:privacy_anti_resurrection_immutable',
  'applicability_decisions:privacy_applicability_decisions_immutable',
  'applicability_policies:privacy_applicability_policies_immutable',
  'consent_decisions:privacy_consent_decisions_immutable',
  'consent_decisions:privacy_consent_subject_binding_guard',
  'consent_scope_bindings:privacy_consent_scope_bindings_immutable',
  'disposition_decisions:privacy_disposition_decisions_immutable',
  'dsr_deadlines:privacy_dsr_deadlines_immutable',
  'dsr_delivery_evidence:privacy_dsr_delivery_evidence_immutable',
  'dsr_resolver_assignments:privacy_dsr_resolver_assignments_immutable',
  'dsr_responses:privacy_dsr_responses_immutable',
  'dsr_substantive_decisions:privacy_dsr_substantive_decisions_immutable',
  'dsr_verifications:privacy_dsr_verifications_immutable',
  'eligibility_evidence:privacy_eligibility_evidence_immutable',
  'legal_basis_assignments:privacy_legal_basis_assignments_immutable',
  'legal_holds:privacy_legal_holds_immutable',
  'notice_acknowledgements:privacy_notice_acknowledgements_immutable',
  'notice_provisions:privacy_notice_provisions_immutable',
  'notice_versions:privacy_notice_versions_immutable',
  'owner_contributions:privacy_owner_contributions_immutable',
  'owner_execution_outcomes:privacy_owner_execution_outcomes_immutable',
  'pre_verification_bindings:privacy_pre_verification_bindings_no_reopen',
  'privacy_representations:privacy_representations_immutable',
  'processing_activity_lifecycle_events:privacy_processing_activity_lifecycle_immutable',
  'processing_interventions:privacy_processing_interventions_immutable',
  'purpose_versions:privacy_purpose_versions_immutable',
  'responsibility_assignments:privacy_responsibility_assignments_immutable',
  'retention_exceptions:privacy_retention_exceptions_immutable',
  'retention_rules:privacy_retention_rules_immutable',
] as const;

const EXPECTED_GOVERNANCE_TRIGGERS = EffectArray.sort(
  [
    ...EXPECTED_IMMUTABLE_TRIGGERS,
    ...[
      'source_processing_authorizations',
      'source_processing_admissions',
      'privacy_subjects',
      'processing_purposes',
      'purpose_versions',
      'responsibility_assignments',
      'applicability_decisions',
      'applicability_policies',
      'legal_basis_assignments',
      'legal_holds',
      'consent_decisions',
      'consent_scope_bindings',
      'processing_interventions',
      'anti_resurrection_protections',
    ].map((table) => `${table}:source_eligibility_change`),
  ],
  Order.String,
);

const EXPECTED_FOREIGN_KEYS = [
  'privacy_activity_lifecycle_activity_fk',
  'privacy_consent_scope_bindings_subject_fk',
  'privacy_disposition_rule_fk',
  'privacy_dsr_deadlines_case_fk',
  'privacy_dsr_delivery_evidence_access_fk',
  'privacy_dsr_owner_tasks_case_fk',
  'privacy_dsr_resolver_assignments_case_fk',
  'privacy_dsr_responses_case_fk',
  'privacy_dsr_substantive_decisions_case_fk',
  'privacy_dsr_verifications_case_fk',
  'privacy_external_obligations_measure_fk',
  'privacy_notice_ack_notice_fk',
  'privacy_notice_ack_subject_fk',
  'privacy_owner_outcomes_measure_fk',
  'privacy_purpose_versions_purpose_fk',
  'privacy_retention_work_rule_fk',
  'privacy_source_admissions_authorization_fk',
  'privacy_source_admissions_subject_fk',
] as const;

const EXPECTED_POLICIES = EffectArray.sort(
  PRIVACY_TABLES.flatMap((table) => {
    const config = getTableConfig(table);
    return config.policies.map((policy) => {
      const role = policy.to === 'ontos_runtime' ? policy.to : '__invalid_role__';
      return `${config.name}:${policy.name}:${policy.for}:${role}`;
    });
  }),
  Order.String,
);

class PrivacyDatabaseVerificationError extends Schema.TaggedError<PrivacyDatabaseVerificationError>()(
  'PrivacyDatabaseVerificationError',
  {
    reason: Schema.String,
  },
) {}

interface CatalogRow {
  readonly can_delete: boolean;
  readonly can_insert: boolean;
  readonly can_select: boolean;
  readonly can_update: boolean;
  readonly owner_name: string;
  readonly rls_enabled: boolean;
  readonly rls_forced: boolean;
  readonly table_name: string;
}

const ingressTableIsUnsafe = (table: CatalogRow, adminUser: string) =>
  table.owner_name !== adminUser ||
  table.rls_enabled ||
  table.rls_forced ||
  !table.can_select ||
  !table.can_insert ||
  table.can_update ||
  !table.can_delete;

interface ForeignKeyRow {
  readonly constraint_name: string;
}

interface ConstraintRow {
  readonly constraint_definition: string;
  readonly constraint_name: string;
}

interface JournalRow {
  readonly journal_name: string;
}

interface RoutineRow {
  readonly function_definition: string;
}

interface PolicyRow {
  readonly command: string;
  readonly permissive: boolean;
  readonly policy_name: string;
  readonly roles: string;
  readonly table_name: string;
  readonly using_expression: string | null;
  readonly with_check_expression: string | null;
}

interface ReplayLedgerRow {
  readonly expiry_index_count: number;
  readonly identity_constraint_count: number;
  readonly identity_unique_count: number;
  readonly public_privilege_count: number;
  readonly required_column_count: number;
}

/** The owner migration's replay ledger: five required columns, one named identity, its expiry index, no PUBLIC grant. */
const replayLedgerMatchesMigration = (row: ReplayLedgerRow | undefined): boolean =>
  row?.required_column_count === 5 &&
  row.identity_constraint_count === 1 &&
  row.identity_unique_count === 1 &&
  row.expiry_index_count === 1 &&
  row.public_privilege_count === 0;

interface RoleRow {
  readonly runtime_bypass_rls: boolean;
  readonly runtime_create: boolean;
  readonly runtime_super: boolean;
  readonly runtime_usage: boolean;
}

interface TriggerRow {
  readonly holds_scope: boolean;
  readonly table_name: string;
  readonly trigger_name: string;
}

const sameStrings = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((value, index) => value === expected[index]);

const failure = (reason: string, cause?: unknown) => {
  const error = new PrivacyDatabaseVerificationError({ reason });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { value: cause });
};

const scopedExpression = (expression: string | null): boolean =>
  expression?.includes("current_setting('ontos.tenant_id'") === true &&
  expression.includes("current_setting('ontos.legal_entity_id'");

const policyHasExactScope = (policy: PolicyRow): boolean => {
  if (!policy.permissive || policy.roles !== 'ontos_runtime') {
    return false;
  }
  if (policy.command === 'insert') {
    return policy.using_expression === null && scopedExpression(policy.with_check_expression);
  }
  if (policy.command === 'update') {
    return scopedExpression(policy.using_expression) && scopedExpression(policy.with_check_expression);
  }
  return scopedExpression(policy.using_expression) && policy.with_check_expression === null;
};

/** The replay ledger keeps its owner migration shape; it is checked apart from the RLS-protected tables. */
const verifyReplayLedger = Effect.fn('PrivacySchema.verifyReplayLedger')(function* verifyReplayLedger(
  connected: Pick<PgClient.PgClient, 'unsafe'>,
) {
  const [replayLedger] = yield* connected
    .unsafe<ReplayLedgerRow>(
      `select (select count(*)::integer
                 from information_schema.columns
                where table_schema = $1 and table_name = 'gateway_assertion_redemptions'
                  and is_nullable = 'NO'
                  and ((column_name = 'jti' and data_type = 'uuid')
                    or (column_name = 'redeemed_at' and column_default = 'now()')
                    or column_name in ('audience', 'expires_at', 'issuer'))) as required_column_count,
              (select count(*)::integer
                 from pg_catalog.pg_constraint as constraint_record
                 join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
                 join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                where namespace.nspname = $1 and relation.relname = 'gateway_assertion_redemptions'
                  and constraint_record.contype in ('p', 'u')) as identity_constraint_count,
              (select count(*)::integer
                 from pg_catalog.pg_constraint as constraint_record
                 join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
                 join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                where namespace.nspname = $1 and relation.relname = 'gateway_assertion_redemptions'
                  and constraint_record.conname = 'privacy_gateway_redemptions_identity_uk'
                  and constraint_record.contype = 'u') as identity_unique_count,
              (select count(*)::integer
                 from pg_catalog.pg_indexes
                where schemaname = $1 and tablename = 'gateway_assertion_redemptions'
                  and indexname = 'privacy_gateway_redemptions_expiry_idx') as expiry_index_count,
              (select count(*)::integer
                 from pg_catalog.pg_class as relation
                 join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                cross join lateral pg_catalog.aclexplode(
                  coalesce(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
                ) as privilege
                where namespace.nspname = $1 and relation.relname = 'gateway_assertion_redemptions'
                  and privilege.grantee = 0) as public_privilege_count`,
      [PRIVACY_SCHEMA_NAME],
    )
    .pipe(Effect.mapError((cause) => failure('Unable to inspect the Privacy replay ledger', cause)));
  if (!replayLedgerMatchesMigration(replayLedger)) {
    yield* failure('Privacy gateway assertion replay ledger does not match its owner migration shape');
  }
});

const verify = Effect.gen(function* verifyPrivacyDatabase() {
  if (!sameStrings(EXPECTED_TABLES, PRIVACY_TABLE_INVENTORY)) {
    yield* failure(
      `Typed Privacy inventory mismatch; refs=[${EXPECTED_TABLES.join(',')}], inventory=[${PRIVACY_TABLE_INVENTORY.join(',')}]`,
    );
  }

  const connections = yield* loadDatabaseConnectionPair();
  const connected = yield* PgClient.makeClient({ url: Redacted.make(connections.admin.connectionString) });
  yield* Effect.gen(function* inspectPrivacyDatabase() {
    const catalog = yield* connected
      .unsafe<CatalogRow>(
        `select relation.relname as table_name,
                      pg_catalog.pg_get_userbyid(relation.relowner) as owner_name,
                      relation.relrowsecurity as rls_enabled,
                      relation.relforcerowsecurity as rls_forced,
                      has_table_privilege('ontos_runtime', relation.oid, 'SELECT') as can_select,
                      has_table_privilege('ontos_runtime', relation.oid, 'INSERT') as can_insert,
                      has_table_privilege('ontos_runtime', relation.oid, 'UPDATE') as can_update,
                      has_table_privilege('ontos_runtime', relation.oid, 'DELETE') as can_delete
                 from pg_catalog.pg_class as relation
                 join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                where namespace.nspname = $1 and relation.relkind in ('r', 'p')
                order by relation.relname`,
        [PRIVACY_SCHEMA_NAME],
      )
      .pipe(
        Effect.map((rows) => ({ rows })),
        Effect.mapError((cause) => failure('Unable to inspect the Privacy table catalog', cause)),
      );
    const actualTables = catalog.rows.map(({ table_name }) => table_name);
    if (!sameStrings(actualTables, EXPECTED_TABLES)) {
      yield* failure(
        `Privacy table catalog mismatch; expected=[${EXPECTED_TABLES.join(',')}], actual=[${actualTables.join(',')}]`,
      );
    }
    const unsafeTables = catalog.rows.filter((table) => {
      if (INGRESS_TABLES.has(table.table_name)) {
        return ingressTableIsUnsafe(table, connections.admin.user);
      }
      const mutable = !IMMUTABLE_TABLE_SET.has(table.table_name);
      if (table.table_name === 'demo_source_processing_policies') {
        return (
          table.owner_name !== connections.admin.user ||
          !table.rls_enabled ||
          !table.rls_forced ||
          !table.can_select ||
          table.can_insert ||
          table.can_update ||
          table.can_delete
        );
      }
      return (
        table.owner_name !== connections.admin.user ||
        !table.rls_enabled ||
        !table.rls_forced ||
        !table.can_select ||
        !table.can_insert ||
        table.can_update !== mutable ||
        table.can_delete !== mutable
      );
    });
    if (unsafeTables.length > 0) {
      yield* failure(
        `Privacy table ownership, RLS, or runtime privilege mismatch; tables=[${unsafeTables
          .map(({ table_name }) => table_name)
          .join(',')}]`,
      );
    }

    yield* verifyReplayLedger(connected);

    const policies = yield* connected
      .unsafe<PolicyRow>(
        `select relation.relname as table_name,
                      policy.polname as policy_name,
                      case policy.polcmd
                        when 'r' then 'select'
                        when 'a' then 'insert'
                        when 'w' then 'update'
                        when 'd' then 'delete'
                        else policy.polcmd::text
                      end as command,
                      policy.polpermissive as permissive,
                      array_to_string(array(select role.rolname
                              from unnest(policy.polroles) as policy_role(role_oid)
                              join pg_catalog.pg_roles as role on role.oid = policy_role.role_oid
                             order by role.rolname), ',') as roles,
                      pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) as using_expression,
                      pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) as with_check_expression
                 from pg_catalog.pg_policy as policy
                 join pg_catalog.pg_class as relation on relation.oid = policy.polrelid
                 join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                where namespace.nspname = $1
                order by relation.relname, policy.polname`,
        [PRIVACY_SCHEMA_NAME],
      )
      .pipe(
        Effect.map((rows) => ({ rows })),
        Effect.mapError((cause) => failure('Unable to inspect Privacy RLS policies', cause)),
      );
    const actualPolicies = EffectArray.sort(
      policies.rows.map(
        ({ command, policy_name, roles, table_name }) => `${table_name}:${policy_name}:${command}:${roles}`,
      ),
      Order.String,
    );
    if (
      !sameStrings(actualPolicies, EXPECTED_POLICIES) ||
      policies.rows.some((policy) => !policyHasExactScope(policy))
    ) {
      yield* failure(
        `Privacy RLS policy mismatch; expected=${EXPECTED_POLICIES.length}, actual=${actualPolicies.length}`,
      );
    }

    const triggers = yield* connected
      .unsafe<TriggerRow>(
        `select relation.relname as table_name, trigger_record.tgname as trigger_name,
                 (trigger_record.tgenabled='O' and trigger_record.tgtype=31 and trigger_record.tgfoid=to_regprocedure('privacy.serialize_source_eligibility_change()')) as holds_scope
                 from pg_catalog.pg_trigger as trigger_record
                 join pg_catalog.pg_class as relation on relation.oid = trigger_record.tgrelid
                 join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                where namespace.nspname = $1 and not trigger_record.tgisinternal
                order by relation.relname, trigger_record.tgname`,
        [PRIVACY_SCHEMA_NAME],
      )
      .pipe(
        Effect.map((rows) => ({ rows })),
        Effect.mapError((cause) => failure('Unable to inspect Privacy immutable triggers', cause)),
      );
    const actualTriggers = triggers.rows.map(({ holds_scope, table_name, trigger_name }) =>
      trigger_name === 'source_eligibility_change' && !holds_scope
        ? `${table_name}:invalid_interlock`
        : `${table_name}:${trigger_name}`,
    );
    if (!sameStrings(actualTriggers, EXPECTED_GOVERNANCE_TRIGGERS)) {
      yield* failure(
        `Privacy governance trigger mismatch; expected=[${EXPECTED_GOVERNANCE_TRIGGERS.join(',')}], actual=[${actualTriggers.join(',')}]`,
      );
    }

    const foreignKeys = yield* connected
      .unsafe<ForeignKeyRow>(
        `select constraint_record.conname as constraint_name
                 from pg_catalog.pg_constraint as constraint_record
                 join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
                 join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                where namespace.nspname = $1 and constraint_record.contype = 'f'
                order by constraint_record.conname`,
        [PRIVACY_SCHEMA_NAME],
      )
      .pipe(
        Effect.map((rows) => ({ rows })),
        Effect.mapError((cause) => failure('Unable to inspect Privacy foreign keys', cause)),
      );
    const actualForeignKeys = foreignKeys.rows.map(({ constraint_name }) => constraint_name);
    if (!sameStrings(actualForeignKeys, EXPECTED_FOREIGN_KEYS)) {
      yield* failure(
        `Privacy foreign-key mismatch; expected=${EXPECTED_FOREIGN_KEYS.length} [${EXPECTED_FOREIGN_KEYS.join(',')}], ` +
          `actual=${actualForeignKeys.length} [${actualForeignKeys.join(',')}]`,
      );
    }

    const dispositionConstraints = yield* connected
      .unsafe<ConstraintRow>(
        `select constraint_record.conname as constraint_name,
                      pg_catalog.pg_get_constraintdef(constraint_record.oid) as constraint_definition
                 from pg_catalog.pg_constraint as constraint_record
                 join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
                 join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                where namespace.nspname = $1
                  and relation.relname = 'disposition_decisions'
                  and constraint_record.conname = 'privacy_disposition_decisions_outcome_ck'`,
        [PRIVACY_SCHEMA_NAME],
      )
      .pipe(
        Effect.map((rows) => ({ rows })),
        Effect.mapError((cause) => failure('Unable to inspect the Privacy disposition outcome constraint', cause)),
      );
    const dispositionConstraint = dispositionConstraints.rows.at(0);
    if (
      dispositionConstraint === undefined ||
      !['RETAIN', 'RESTRICT', 'ANONYMIZE', 'DELETE'].every((outcome) =>
        dispositionConstraint.constraint_definition.includes(outcome),
      ) ||
      dispositionConstraint.constraint_definition.includes('INDETERMINATE')
    ) {
      yield* failure('Privacy disposition decisions must persist determinate outcomes only');
    }

    const retentionRoutines = yield* connected
      .unsafe<RoutineRow>(
        `select pg_catalog.pg_get_functiondef(function_record.oid) as function_definition
                 from pg_catalog.pg_proc as function_record
                 join pg_catalog.pg_namespace as namespace on namespace.oid = function_record.pronamespace
                where namespace.nspname = $1
                  and function_record.proname = 'process_retention_evaluation_work'
                  and function_record.pronargs = 5`,
        [PRIVACY_SCHEMA_NAME],
      )
      .pipe(
        Effect.map((rows) => ({ rows })),
        Effect.mapError((cause) => failure('Unable to inspect the Privacy retention evaluation routine', cause)),
      );
    const retentionRoutine = retentionRoutines.rows.at(0)?.function_definition;
    const requiredEvaluationFields = [
      'evaluationRef',
      'outcome',
      'policyRef',
      'policyVersion',
      'controllerRef',
      'evidenceRefs',
      'provenanceRef',
      'blockerRefs',
    ];
    if (
      retentionRoutine === undefined ||
      requiredEvaluationFields.some((field) => !retentionRoutine.includes(`'${field}'`)) ||
      !retentionRoutine.includes('AUTHORITATIVE_EVALUATION_INCOMPLETE')
    ) {
      yield* failure('Privacy retention evaluation routine does not persist authoritative worker evidence');
    }

    const journals = yield* connected
      .unsafe<JournalRow>(
        `select journal.relname as journal_name
                 from pg_catalog.pg_class as journal
                 join pg_catalog.pg_namespace as namespace on namespace.oid = journal.relnamespace
                where namespace.nspname = 'drizzle' and journal.relname = '__drizzle_migrations_privacy'
                  and journal.relkind in ('r', 'p')`,
      )
      .pipe(
        Effect.map((rows) => ({ rows })),
        Effect.mapError((cause) => failure('Unable to inspect the Privacy migration journal', cause)),
      );
    if (
      !sameStrings(
        journals.rows.map(({ journal_name }) => journal_name),
        ['__drizzle_migrations_privacy'],
      )
    ) {
      yield* failure('Privacy must own exactly one __drizzle_migrations_privacy journal');
    }

    const roles = yield* connected
      .unsafe<RoleRow>(
        `select has_schema_privilege('ontos_runtime', $1, 'USAGE') as runtime_usage,
                      has_schema_privilege('ontos_runtime', $1, 'CREATE') as runtime_create,
                      runtime.rolsuper as runtime_super,
                      runtime.rolbypassrls as runtime_bypass_rls
                 from pg_catalog.pg_roles as runtime
                where runtime.rolname = 'ontos_runtime'`,
        [PRIVACY_SCHEMA_NAME],
      )
      .pipe(
        Effect.map((rows) => ({ rows })),
        Effect.mapError((cause) => failure('Unable to inspect Privacy database roles', cause)),
      );
    const [role] = roles.rows;
    if (
      role === undefined ||
      !role.runtime_usage ||
      role.runtime_create ||
      role.runtime_super ||
      role.runtime_bypass_rls
    ) {
      yield* failure('Privacy runtime role or schema privileges are unsafe');
    }
    yield* Effect.void;
  });
}).pipe(Effect.scoped);

export const databaseVerification = Layer.effectDiscard(
  verify.pipe(
    Effect.tap(() =>
      Console.log(
        `Verified ${EXPECTED_TABLES.length - INGRESS_TABLES.size} governed tables, ${INGRESS_TABLES.size} ingress tables, ${EXPECTED_FOREIGN_KEYS.length} foreign keys, and ${EXPECTED_IMMUTABLE_TRIGGERS.length} immutable ledgers in ${PRIVACY_SCHEMA_NAME}`,
      ),
    ),
  ),
).pipe(Layer.provide(Reactivity.layer));
if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(Layer.build(databaseVerification)));
}
