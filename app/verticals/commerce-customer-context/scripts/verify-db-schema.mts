import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Console, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { compareCommerceCustomerContextCatalog } from '../src/database/catalog.ts';
import { COMMERCE_CUSTOMER_CONTEXT_SCHEMA_NAME, COMMERCE_CUSTOMER_CONTEXT_TABLES } from '../src/database/schema.ts';

class CommerceCustomerContextSchemaVerificationError extends Schema.TaggedError<CommerceCustomerContextSchemaVerificationError>()(
  'CommerceCustomerContextSchemaVerificationError',
  { reason: Schema.String },
) {}

interface VerificationRow {
  readonly append_only_trigger_count: number;
  readonly applicability_constraint_count: number;
  readonly applicability_projection_column_count: number;
  readonly exclusion_count: number;
  readonly forced_rls_count: number;
  readonly group_description_column_count: number;
  readonly group_description_constraint_count: number;
  readonly journal_count: number;
  readonly policy_count: number;
  readonly profile_export_routine_count: number;
  readonly raw_runtime_privilege_count: number;
  readonly replay_infrastructure_safe: boolean;
  readonly routine_count: number;
  readonly runtime_bypass_rls: boolean;
  readonly runtime_create: boolean;
  readonly runtime_routines: readonly string[];
  readonly runtime_super: boolean;
  readonly runtime_usage: boolean;
  readonly trigger_count: number;
  readonly trigger_names: readonly string[];
  readonly unsafe_routine_count: number;
  readonly unsafe_routines: readonly string[];
}

const EXPECTED_RUNTIME_ROUTINES = [
  'add_saved_address',
  'admit_customer_group_membership_snapshot',
  'admit_portal_enrollment_attempt',
  'apply_customer_group_definition_source',
  'apply_customer_group_membership_source',
  'archive_customer_group',
  'assess_market_retirement_affected_use',
  'assess_payment_term_entitlement_use',
  'assign_customer_group_membership',
  'assign_organization_price_group',
  'assign_price_group',
  'authorize_portal_enrollment_account_creation',
  'authorize_saved_address_source',
  'bind_price_group_assignment_compatibility_evidence',
  'change_address_default',
  'change_customer_profile_ico',
  'change_organization_profile_ico',
  'change_purchase_limit_policy',
  'claim_portal_enrollment_sweep',
  'claim_portal_enrollment_transition',
  'configure_customer_source_route',
  'consume_invitation_claim_proof',
  'consume_purchase_approval',
  'create_access_invitation',
  'create_approval_hierarchy',
  'create_customer_group',
  'create_portal_enrollment_attempt',
  'create_purchase_proposal_revision',
  'customer_profile_ico_state',
  'decide_purchase_approval_request',
  'end_reconciliation_address_facts',
  'ensure_counterparty_profile',
  'ensure_retail_profile',
  'ensure_source_customer_profile',
  'fail_portal_enrollment',
  'grant_access',
  'guest_admission_generation',
  'inspect_commerce_quantity_assignment_profile',
  'inspect_price_group_profile',
  'issue_guest_session',
  'list_access_grants',
  'list_active_retail_portal_bindings',
  'list_b2b_discovery_counterparties',
  'list_counterparty_portal_principal_subjects',
  'list_customer_portal_accounts',
  'list_due_portal_enrollment_attempts',
  'list_profile_reconciliation_blockers',
  'list_retail_portal_principal_profiles',
  'list_saved_addresses',
  'load_commerce_quantity_rule_assignments',
  'load_commerce_quantity_rule_state',
  'load_current_market_bootstrap_policy_candidates',
  'load_market_bootstrap_policy_state',
  'load_payment_term_policy_state',
  'load_purchase_currency_policy_state',
  'lock_access_grant_authority',
  'lock_customer_source_route',
  'lock_profile_ico_correlation',
  'lock_retail_portal_binding',
  'migrate_customer_profile_ico',
  'migrate_price_group_assignments',
  'mutate_access_invitation',
  'mutate_retail_portal_binding',
  'mutate_retail_portal_permission',
  'observe_party_merge_reconciliation',
  'open_profile_reconciliation',
  'organization_profile_ico_state',
  'persist_commerce_quantity_rule_assignments',
  'persist_commerce_quantity_rule_state',
  'persist_customer_payment_terms',
  'persist_market_bootstrap_policy_state',
  'persist_payment_term_policy_state',
  'persist_purchase_currency_policy_state',
  'persist_reconciliation_payment_terms',
  'profile_ico_target_inventory',
  'purchase_proposal_basis_state',
  'reactivate_customer_group',
  'read_access_invitation',
  'read_access_invitation_claim_reconciliation',
  'read_address_defaults',
  'read_counterparty_customer_group_memberships',
  'read_counterparty_invitation_claimability',
  'read_current_purchase_approval_revalidation',
  'read_current_purchase_proposal_revision',
  'read_current_retail_enrollment',
  'read_customer_consent_receipt',
  'read_customer_group',
  'read_customer_group_definition_source',
  'read_customer_group_history',
  'read_customer_group_members',
  'read_customer_group_membership_source_receipt',
  'read_customer_payment_terms',
  'read_customer_price_group_assignment_receipt',
  'read_customer_profile',
  'read_customer_profile_export_candidates',
  'read_customer_profile_export_eligibility',
  'read_customer_profile_organization_business_facts',
  'read_customer_profile_organization_ico_facts',
  'read_customer_profile_source',
  'read_customer_profile_source_associations',
  'read_customer_profile_source_facts',
  'read_customer_profile_source_page',
  'read_customer_profile_source_parties',
  'read_customer_source_route',
  'read_demo_newsletter_choice',
  'read_effective_customer_group_memberships',
  'read_enrollment_invitation_claim',
  'read_guest_attribution',
  'read_guest_session',
  'read_invitation_acceptance_replay',
  'read_invitation_b2b_approval',
  'read_invitation_claim_redemptions',
  'read_invitation_delivery_state',
  'read_invitation_proof_release',
  'read_market_retirement_reservation',
  'read_order_commitment_approval_evidence',
  'read_order_service_approval_proof',
  'read_organization_customer_profile_source_receipt',
  'read_original_portal_enrollment',
  'read_portal_enrollment_attempt',
  'read_portal_enrollment_originator',
  'read_portal_enrollment_owner_operation',
  'read_portal_enrollment_storefront_origin',
  'read_price_group_assignment_compatibility_evidence',
  'read_price_group_assignments',
  'read_privacy_measure_execution',
  'read_profile_dealer_discount',
  'read_profile_reconciliation',
  'read_profile_trading_gate',
  'read_purchase_candidate_evidence',
  'read_purchase_limit_policies',
  'read_reconciliation_payment_terms',
  'read_retail_access_snapshot',
  'read_retail_enrollment_account_party',
  'read_retail_enrollment_registration',
  'read_retail_enrollment_restart_context',
  'read_retail_portal_binding',
  'read_retail_portal_binding_grants',
  'read_retail_portal_permission_states',
  'read_retail_profile_by_party',
  'read_saved_address',
  'read_saved_address_source_bindings',
  'read_saved_address_source_receipt',
  'read_source_profile_address_candidates',
  'read_source_profile_subject',
  'reconcile_portal_enrollment_outcome',
  'reconcile_profile_reconciliation_owner',
  'record_address_book_reconciliation_receipt',
  'record_customer_price_group_assignment_receipt',
  'record_guest_attribution',
  'record_invitation_communication_outcome',
  'record_invitation_proof_recipient',
  'record_portal_enrollment_outcome',
  'record_privacy_measure_execution',
  'record_profile_reconciliation_owner_outcome',
  'record_purchase_candidate_evidence',
  'record_saved_address_source_receipt',
  'recover_buyer_approval_revalidation',
  'recover_market_retirement_reservation',
  'redeem_invitation_claim_secret',
  'register_invitation_claim_proof',
  'remove_customer_group_membership',
  'remove_price_group_assignment',
  'remove_saved_address',
  'reroute_purchase_approval_request',
  'reserve_market_retirement',
  'reserve_payment_term_retirement',
  'resolve_legacy_payment_term_grant_intent_v1',
  'resolve_price_group_assignments',
  'resolve_profile_reconciliation',
  'resolve_retail_principal',
  'retire_reconciliation_retail_bindings',
  'revalidate_purchase_approval',
  'revoke_access',
  'revoke_guest_session',
  'set_customer_profile_note',
  'set_portal_enrollment_verification_state',
  'staff_search_customer_groups',
  'staff_search_saved_addresses',
  'staff_search_visible_saved_addresses',
  'stage_invitation_claim_proof_delivery',
  'submit_purchase_approval_request',
  'terminate_portal_enrollment',
  'transition_profile',
  'update_customer_group',
  'update_saved_address',
  'verify_address_book_reconciliation',
  'verify_invitation_claim_authority',
  'verify_invitation_proof_recipient',
  'verify_payment_terms_reconciliation_owner',
  'write_customer_consent_receipt',
  'write_demo_newsletter_choice',
  'write_portal_enrollment_storefront_origin',
  'write_retail_enrollment_registration',
] as const;

// Exact runtime contracts introduced by 20261130150000_customer-profile-export-page.
const EXPECTED_PROFILE_EXPORT_ROUTINES = [
  'read_customer_profile_export_candidates(uuid, uuid, jsonb)',
  'read_customer_profile_export_eligibility(uuid, uuid, uuid, text)',
  'read_customer_profile_source_associations(uuid, uuid, uuid, jsonb)',
] as const;

const SECURITY_DEFINER_SEARCH_PATH = 'search_path=pg_catalog, commerce_customer_context, pg_temp';

const EXPECTED_TRIGGER_NAMES = [
  'a_ccc_membership_source_receipt_processing',
  'ccc_access_invitations_claim_reset_marker',
  'ccc_access_journal_append_only',
  'ccc_address_reconciliation_receipts_append_only_trg',
  'ccc_consent_receipts_append_only',
  'ccc_counterparty_ico_inventory_lock',
  'ccc_counterparty_ico_inventory_refresh',
  'ccc_group_def_source_receipts_append_only',
  'ccc_group_revisions_append_only',
  'ccc_guest_attributions_append_only',
  'ccc_ico_reconciliation_case_lock',
  'ccc_ico_reconciliation_member_lock',
  'ccc_invitation_claim_proofs_lifecycle_trg',
  'ccc_market_bootstrap_policy_revision_guard',
  'ccc_market_retirement_original_provenance_immutable',
  'ccc_membership_snapshot_proof_processing',
  'ccc_membership_source_receipt_projection',
  'ccc_party_merge_observations_append_only_trg',
  'ccc_payment_term_policy_revision_guard',
  'ccc_portal_binding_history_append_only',
  'ccc_portal_bindings_enrollment_grants',
  'ccc_portal_enrollment_attempts_composition_fence',
  'ccc_portal_enrollment_attempts_identity_guard',
  'ccc_portal_enrollment_owner_operations_composition_fence',
  'ccc_portal_enrollment_owner_operations_identity_guard',
  'ccc_portal_permission_grants_append_only',
  'ccc_privacy_measure_executions_immutable',
  'ccc_profile_aliases_append_only',
  'ccc_profile_history_append_only',
  'ccc_profile_ico_authority_history',
  'ccc_profile_ico_inventory_lock',
  'ccc_profile_ico_inventory_refresh',
  'ccc_profile_ico_migration_history_append_only',
  'ccc_profile_source_receipts_append_only',
  'ccc_purchase_candidate_evidence_append_only',
  'ccc_purchase_currency_policy_revision_guard',
  'ccc_quantity_rule_assignment_guard',
  'ccc_quantity_rule_revision_guard',
  'ccc_reconciliation_members_append_only',
  'ccc_reconciliation_owner_outcomes_append_only_trg',
  'ccc_retail_ico_inventory_lock',
  'ccc_retail_ico_inventory_refresh',
  'ccc_saved_address_source_receipts_append_only',
  'ccc_source_route_history_append_only',
  'ccc_source_route_history_no_truncate',
  'customer_payment_term_entitlements_retirement_guard',
  'customer_payment_term_preferences_retirement_guard',
  'market_bootstrap_policy_retirement_guard',
  'price_group_assignment_receipt_immutable',
  'purchase_proposal_market_retirement_guard',
] as const;

const sameStrings = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((value, index) => value === expected[index]);

const failure = (reason: string, cause?: unknown) => {
  const error = new CommerceCustomerContextSchemaVerificationError({ reason });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { value: cause });
};

const verify = Effect.gen(function* verifyCommerceCustomerContextSchema() {
  const connections = yield* loadDatabaseConnectionPair();
  const connected = yield* PgClient.makeClient({ url: Redacted.make(connections.admin.connectionString) }).pipe(
    Effect.mapError((cause) => failure('Unable to connect to PostgreSQL as the migration owner', cause)),
  );
  return yield* Effect.gen(function* inspectCatalog() {
    const catalog = yield* connected
      .unsafe<{ readonly table_name: string }>(
        `select relation.relname as table_name
               from pg_catalog.pg_class as relation
               join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
               where namespace.nspname = $1 and relation.relkind in ('r', 'p')
               order by relation.relname`,
        [COMMERCE_CUSTOMER_CONTEXT_SCHEMA_NAME],
      )
      .pipe(Effect.mapError((cause) => failure('Unable to read the owner table catalog', cause)));
    const difference = compareCommerceCustomerContextCatalog(
      catalog.map(({ table_name }) => `${COMMERCE_CUSTOMER_CONTEXT_SCHEMA_NAME}.${table_name}`),
    );
    if (difference.missing.length > 0 || difference.unexpected.length > 0) {
      return yield* failure(
        `Table catalog mismatch; missing=[${difference.missing.join(',')}], unexpected=[${difference.unexpected.join(',')}]`,
      );
    }

    const result = yield* connected
      .unsafe<VerificationRow>(
        `with validated_foreign_triggers as (
                   select trigger_record.oid
                     from pg_catalog.pg_trigger as trigger_record
                     join pg_catalog.pg_class as relation on relation.oid = trigger_record.tgrelid
                     join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                     join pg_catalog.pg_proc as routine on routine.oid = trigger_record.tgfoid
                     join pg_catalog.pg_namespace as routine_namespace on routine_namespace.oid = routine.pronamespace
                    where namespace.nspname = $1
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
                 )
                 select
                 (select count(*)::integer
                    from information_schema.columns as column_record
                   where column_record.table_schema = $1
                     and column_record.table_name = any(array[
                       'commerce_quantity_rule_assignments',
                       'market_bootstrap_policy_revisions',
                       'purchase_currency_policy_revisions',
                       'payment_term_policy_revisions',
                       'commerce_quantity_rule_revisions'
                     ])
                     and column_record.column_name = any(array['applicable_from', 'applicable_to']))
                   as applicability_projection_column_count,
                 (select count(*)::integer
                    from pg_catalog.pg_constraint as constraint_record
                    join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
                    join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                   where namespace.nspname = $1
                     and constraint_record.contype = 'c'
                     and constraint_record.conname = any(array[
                       'ccc_quantity_rule_assignments_applicability_ck',
                       'ccc_market_bootstrap_policy_applicability_ck',
                       'ccc_purchase_currency_policy_applicability_ck',
                       'ccc_payment_term_policy_applicability_ck',
                       'ccc_quantity_rule_applicability_ck'
                     ])) as applicability_constraint_count,
                 (select count(*)::integer
                    from pg_catalog.pg_class as relation
                    join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                   where namespace.nspname = $1 and relation.relkind in ('r', 'p')
                     and relation.relrowsecurity and relation.relforcerowsecurity) as forced_rls_count,
                 (select count(*)::integer
                    from pg_catalog.pg_policy as policy
                    join pg_catalog.pg_class as relation on relation.oid = policy.polrelid
                    join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                   where namespace.nspname = $1) as policy_count,
                 (select count(*)::integer
                    from pg_catalog.pg_class as relation
                    join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                   where namespace.nspname = $1 and relation.relkind in ('r', 'p')
                     and relation.relname <> 'gateway_assertion_redemptions'
                     and (has_table_privilege('ontos_runtime', relation.oid, 'SELECT')
                       or has_table_privilege('ontos_runtime', relation.oid, 'INSERT')
                       or has_table_privilege('ontos_runtime', relation.oid, 'UPDATE')
                       or has_table_privilege('ontos_runtime', relation.oid, 'DELETE'))) as raw_runtime_privilege_count,
                 (select not relation.relrowsecurity and not relation.relforcerowsecurity
                     and has_table_privilege('ontos_runtime', relation.oid, 'SELECT')
                     and has_table_privilege('ontos_runtime', relation.oid, 'INSERT')
                     and has_table_privilege('ontos_runtime', relation.oid, 'DELETE')
                     and not has_table_privilege('ontos_runtime', relation.oid, 'UPDATE')
                     and not has_table_privilege('ontos_runtime', relation.oid, 'TRUNCATE')
                     and not has_table_privilege('ontos_runtime', relation.oid, 'REFERENCES')
                     and not has_table_privilege('ontos_runtime', relation.oid, 'TRIGGER')
                    from pg_catalog.pg_class as relation
                    join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                   where namespace.nspname = $1 and relation.relname = 'gateway_assertion_redemptions') as replay_infrastructure_safe,
                 (select count(*)::integer
                    from pg_catalog.pg_constraint as constraint_record
                    join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
                    join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                   where namespace.nspname = $1 and constraint_record.contype = 'x') as exclusion_count,
                 (select count(*)::integer
                    from information_schema.columns as column_record
                   where column_record.table_schema = $1
                     and column_record.table_name = 'customer_group_revisions'
                     and column_record.column_name = 'description'
                     and column_record.data_type = 'text'
                     and column_record.is_nullable = 'NO') as group_description_column_count,
                 (select count(*)::integer
                    from pg_catalog.pg_constraint as constraint_record
                    join pg_catalog.pg_class as relation on relation.oid = constraint_record.conrelid
                    join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                   where namespace.nspname = $1
                     and relation.relname = 'customer_group_revisions'
                     and constraint_record.conname = 'ccc_group_revisions_description_ck'
                     and constraint_record.contype = 'c') as group_description_constraint_count,
                 (select count(*)::integer
                    from pg_catalog.pg_trigger as trigger_record
                    join pg_catalog.pg_class as relation on relation.oid = trigger_record.tgrelid
                    join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                   where namespace.nspname = $1 and not trigger_record.tgisinternal
                     and trigger_record.tgname in (
                       'price_group_assignment_receipt_immutable',
                       'ccc_saved_address_source_receipts_append_only',
                       'ccc_group_def_source_receipts_append_only',
                       'ccc_profile_source_receipts_append_only',
                       'ccc_source_route_history_append_only',
                       'ccc_source_route_history_no_truncate',
                       'ccc_profile_ico_migration_history_append_only',
                       'ccc_access_journal_append_only',
                       'ccc_address_reconciliation_receipts_append_only_trg',
                       'ccc_consent_receipts_append_only',
                       'ccc_group_revisions_append_only',
                       'ccc_guest_attributions_append_only',
                       'ccc_portal_binding_history_append_only',
                       'ccc_portal_permission_grants_append_only',
                       'ccc_profile_aliases_append_only',
                       'ccc_profile_history_append_only',
                       'ccc_reconciliation_members_append_only',
                       'ccc_party_merge_observations_append_only_trg',
                       'ccc_reconciliation_owner_outcomes_append_only_trg',
                       'ccc_purchase_candidate_evidence_append_only'
                     )) as append_only_trigger_count,
                 (select count(*)::integer
                    from pg_catalog.pg_trigger as trigger_record
                    join pg_catalog.pg_class as relation on relation.oid = trigger_record.tgrelid
                    join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                   where namespace.nspname = $1 and not trigger_record.tgisinternal
                     and trigger_record.oid not in (select oid from validated_foreign_triggers)) as trigger_count,
                 (select coalesce(
                           array_agg(trigger_record.tgname::text order by trigger_record.tgname),
                           array[]::text[]
                         )
                    from pg_catalog.pg_trigger as trigger_record
                    join pg_catalog.pg_class as relation on relation.oid = trigger_record.tgrelid
                    join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
                   where namespace.nspname = $1 and not trigger_record.tgisinternal
                     and trigger_record.oid not in (select oid from validated_foreign_triggers)) as trigger_names,
                 (select count(*)::integer
                    from pg_catalog.pg_class as journal
                    join pg_catalog.pg_namespace as namespace on namespace.oid = journal.relnamespace
                   where namespace.nspname = 'drizzle'
                     and journal.relname = '__drizzle_migrations_commerce_customer_context') as journal_count,
                 (select count(*)::integer
                    from pg_catalog.pg_proc as routine
                    join pg_catalog.pg_namespace as namespace on namespace.oid = routine.pronamespace
                   where namespace.nspname = $1
                     and has_function_privilege('ontos_runtime', routine.oid, 'EXECUTE')) as routine_count,
                 (select coalesce(
                           array_agg(routine.proname::text order by routine.proname),
                           array[]::text[]
                         )
                    from pg_catalog.pg_proc as routine
                    join pg_catalog.pg_namespace as namespace on namespace.oid = routine.pronamespace
                   where namespace.nspname = $1
                     and has_function_privilege('ontos_runtime', routine.oid, 'EXECUTE')) as runtime_routines,
                 (select count(*)::integer
                    from pg_catalog.pg_proc as routine
                    join pg_catalog.pg_namespace as namespace on namespace.oid = routine.pronamespace
                   where namespace.nspname = $1
                     and has_function_privilege('ontos_runtime', routine.oid, 'EXECUTE')
                     and (not routine.prosecdef
                       or not ($2::text = any(coalesce(routine.proconfig, array[]::text[]))))) as unsafe_routine_count,
                 (select coalesce(
                           array_agg(routine.proname::text order by routine.proname),
                           array[]::text[]
                         )
                    from pg_catalog.pg_proc as routine
                    join pg_catalog.pg_namespace as namespace on namespace.oid = routine.pronamespace
                   where namespace.nspname = $1
                     and has_function_privilege('ontos_runtime', routine.oid, 'EXECUTE')
                     and (not routine.prosecdef
                       or not ($2::text = any(coalesce(routine.proconfig, array[]::text[]))))) as unsafe_routines,
                 (select count(*)::integer
                    from pg_catalog.pg_proc as routine
                    join pg_catalog.pg_namespace as namespace on namespace.oid = routine.pronamespace
                   where namespace.nspname = $1
                     and format('%s(%s)', routine.proname, pg_catalog.oidvectortypes(routine.proargtypes)) = any($3::text[])
                     and has_function_privilege('ontos_runtime', routine.oid, 'EXECUTE')
                     and routine.prosecdef
                     and $2::text = any(coalesce(routine.proconfig, array[]::text[]))
                     and 'row_security=on' = any(coalesce(routine.proconfig, array[]::text[]))
                     and not exists (
                       select 1
                         from pg_catalog.aclexplode(coalesce(routine.proacl, pg_catalog.acldefault('f', routine.proowner))) as privilege
                        where privilege.grantee = 0 and privilege.privilege_type = 'EXECUTE'
                     )) as profile_export_routine_count,
                 has_schema_privilege('ontos_runtime', $1, 'USAGE') as runtime_usage,
                 has_schema_privilege('ontos_runtime', $1, 'CREATE') as runtime_create,
                 runtime.rolsuper as runtime_super,
                 runtime.rolbypassrls as runtime_bypass_rls
               from pg_catalog.pg_roles as runtime where runtime.rolname = 'ontos_runtime'`,
        [COMMERCE_CUSTOMER_CONTEXT_SCHEMA_NAME, SECURITY_DEFINER_SEARCH_PATH, EXPECTED_PROFILE_EXPORT_ROUTINES],
      )
      .pipe(Effect.mapError((cause) => failure('Unable to verify owner database infrastructure', cause)));
    const [row] = result;
    if (row === undefined) {
      return yield* failure('Commerce Customer Context database infrastructure is absent');
    }
    const unsafeInfrastructure = [
      row.applicability_projection_column_count !== 10,
      row.applicability_constraint_count !== 5,
      row.forced_rls_count !== COMMERCE_CUSTOMER_CONTEXT_TABLES.length - 1,
      row.policy_count !== (COMMERCE_CUSTOMER_CONTEXT_TABLES.length - 1) * 5 + 2,
      !row.replay_infrastructure_safe,
      row.raw_runtime_privilege_count !== 0,
      row.exclusion_count !== 11,
      row.group_description_column_count !== 1,
      row.group_description_constraint_count !== 1,
      row.append_only_trigger_count !== 20,
      row.trigger_count !== EXPECTED_TRIGGER_NAMES.length,
      !sameStrings(row.trigger_names, EXPECTED_TRIGGER_NAMES),
      row.journal_count !== 1,
      row.routine_count !== EXPECTED_RUNTIME_ROUTINES.length,
      !sameStrings(row.runtime_routines, EXPECTED_RUNTIME_ROUTINES),
      row.unsafe_routine_count !== 0,
      row.profile_export_routine_count !== EXPECTED_PROFILE_EXPORT_ROUTINES.length,
      !row.runtime_usage,
      row.runtime_create,
      row.runtime_super,
      row.runtime_bypass_rls,
    ].some(Boolean);
    if (unsafeInfrastructure) {
      const expectedRoutines = new Set<string>(EXPECTED_RUNTIME_ROUTINES);
      const actualRoutines = new Set(row.runtime_routines);
      const missingRoutines = EXPECTED_RUNTIME_ROUTINES.filter((routine) => !actualRoutines.has(routine));
      const unexpectedRoutines = row.runtime_routines.filter((routine) => !expectedRoutines.has(routine));
      const expectedTriggers = new Set<string>(EXPECTED_TRIGGER_NAMES);
      const actualTriggers = new Set(row.trigger_names);
      const missingTriggers = EXPECTED_TRIGGER_NAMES.filter((trigger) => !actualTriggers.has(trigger));
      const unexpectedTriggers = row.trigger_names.filter((trigger) => !expectedTriggers.has(trigger));
      return yield* failure(
        `Commerce Customer Context database infrastructure is unsafe; ` +
          `forcedRls=${row.forced_rls_count}/${COMMERCE_CUSTOMER_CONTEXT_TABLES.length - 1}, ` +
          `policies=${row.policy_count}/${(COMMERCE_CUSTOMER_CONTEXT_TABLES.length - 1) * 5 + 2}, ` +
          `replayInfrastructureSafe=${row.replay_infrastructure_safe}, rawRuntimePrivileges=${row.raw_runtime_privilege_count}, exclusions=${row.exclusion_count}/11, ` +
          `groupDescriptionColumn=${row.group_description_column_count}/1, ` +
          `groupDescriptionConstraint=${row.group_description_constraint_count}/1, ` +
          `appendOnlyTriggers=${row.append_only_trigger_count}/20, ` +
          `triggers=${row.trigger_count}/${EXPECTED_TRIGGER_NAMES.length}, ` +
          `missingTriggers=[${missingTriggers.join(',')}], unexpectedTriggers=[${unexpectedTriggers.join(',')}], ` +
          `journal=${row.journal_count}/1, ` +
          `runtimeRoutines=${row.routine_count}/${EXPECTED_RUNTIME_ROUTINES.length}, ` +
          `missingRoutines=[${missingRoutines.join(',')}], unexpectedRoutines=[${unexpectedRoutines.join(',')}], ` +
          `profileExportRoutines=${row.profile_export_routine_count}/${EXPECTED_PROFILE_EXPORT_ROUTINES.length}, ` +
          `unsafeRoutines=${row.unsafe_routine_count}[${row.unsafe_routines.join(',')}], runtimeUsage=${row.runtime_usage}, ` +
          `runtimeCreate=${row.runtime_create}, runtimeSuper=${row.runtime_super}, ` +
          `runtimeBypassRls=${row.runtime_bypass_rls}`,
      );
    }
    return row;
  });
});

export const databaseVerification = Layer.effectDiscard(
  verify.pipe(
    Effect.tap(() =>
      Console.log(
        `Verified ${COMMERCE_CUSTOMER_CONTEXT_TABLES.length} governed tables in ${COMMERCE_CUSTOMER_CONTEXT_SCHEMA_NAME}`,
      ),
    ),
  ),
).pipe(Layer.provide(Reactivity.layer));
if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(Layer.build(databaseVerification)));
}
