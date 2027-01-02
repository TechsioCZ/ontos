import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Array as EffectArray, Effect, Order } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  COMMERCE_CUSTOMER_CONTEXT_SCHEMA_NAME,
  COMMERCE_CUSTOMER_CONTEXT_TABLE_INVENTORY,
  commerceCustomerContextRelations,
} from '../../src/database/schema.ts';

const runtimeRole = 'ontos_runtime';
const securityDefinerSearchPath = 'search_path=pg_catalog, commerce_customer_context, pg_temp';

/** Routines the owner boundary keeps private: reachable only from another routine's definer context. */
const privateRoutines = [
  'access_grant_row',
  'admit_reconciliation_ending',
  'assert_customer_commerce_policy_scope',
  'assert_customer_payment_terms_scope',
  'assert_profile_operation_scope',
  'canonical_market_retirement_json',
  'ccc_portal_enrollment_attempts_identity_guard',
  'ccc_portal_enrollment_owner_operations_identity_guard',
  'customer_group_document',
  'customer_group_membership_document',
  'customer_payment_terms_state_json',
  'derive_customer_commerce_policy_applicability',
  'guard_payment_term_retirement_reservation',
  'guard_market_bootstrap_retirement_reference',
  'guard_market_proposal_retirement_reference',
  'guard_market_retirement_reference',
  'guard_commerce_quantity_rule_assignment',
  'guard_customer_commerce_policy_revision_mutation',
  'invalidate_invitation_claim_proofs',
  'invitation_grant_progress',
  'portal_enrollment_attempt_projection',
  'lock_customer_commerce_policy_generation',
  'record_claim_reset_marker',
  'reject_address_book_reconciliation_receipt_mutation',
  'reject_append_only_mutation',
  'store_customer_commerce_policy_generation',
] as const;

const privateInvokerSearchPaths = {
  admit_reconciliation_ending: securityDefinerSearchPath,
  apply_partial_membership_set_locked: securityDefinerSearchPath,
  customer_group_membership_snapshot_digest: 'search_path=pg_catalog, pg_temp',
  customer_profile_source_search_match: 'search_path=pg_catalog, pg_temp',
  customer_source_route_document: 'search_path=pg_catalog, pg_temp',
  customer_source_route_state: 'search_path=pg_catalog, pg_temp',
  follow_customer_profile_alias: securityDefinerSearchPath,
  lock_customer_group_membership_scope: 'search_path=pg_catalog, pg_temp',
  project_membership_source_result: 'search_path=pg_catalog, pg_temp',
  project_organization_membership_result: 'search_path=pg_catalog, pg_temp',
  project_organization_profile_ico: securityDefinerSearchPath,
  project_organization_profile_ico_receipt: securityDefinerSearchPath,
  resource_uuid: securityDefinerSearchPath,
  retail_portal_self_service_codes: 'search_path=pg_catalog, pg_temp',
} as const;

/** Routines the runtime role must be able to execute; every owner surface reaches the database through one. */
const grantedRoutines = [
  'add_saved_address',
  'admit_portal_enrollment_attempt',
  'admit_customer_group_membership_snapshot',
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
  'fail_portal_enrollment',
  'ensure_source_customer_profile',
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
  'list_profile_reconciliation_blockers',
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
  'read_invitation_acceptance_replay',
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
  'read_demo_newsletter_choice',
  'read_customer_profile_organization_business_facts',
  'read_customer_profile_organization_ico_facts',
  'read_customer_profile_source',
  'read_customer_profile_source_associations',
  'read_customer_profile_source_page',
  'read_customer_profile_source_parties',
  'read_customer_source_route',
  'read_effective_customer_group_memberships',
  'read_enrollment_invitation_claim',
  'read_guest_attribution',
  'read_guest_session',
  'read_invitation_b2b_approval',
  'read_invitation_claim_redemptions',
  'read_invitation_delivery_state',
  'read_invitation_proof_release',
  'read_market_retirement_reservation',
  'read_order_commitment_approval_evidence',
  'read_order_service_approval_proof',
  'read_original_portal_enrollment',
  'read_organization_customer_profile_source_receipt',
  'read_portal_enrollment_attempt',
  'read_portal_enrollment_originator',
  'read_portal_enrollment_owner_operation',
  'read_portal_enrollment_storefront_origin',
  'read_price_group_assignment_compatibility_evidence',
  'read_price_group_assignments',
  'read_privacy_measure_execution',
  'read_profile_reconciliation',
  'read_profile_dealer_discount',
  'read_customer_profile_source_facts',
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
  'record_portal_enrollment_outcome',
  'record_privacy_measure_execution',
  'record_profile_reconciliation_owner_outcome',
  'record_purchase_candidate_evidence',
  'record_saved_address_source_receipt',
  'recover_buyer_approval_revalidation',
  'recover_market_retirement_reservation',
  'record_invitation_proof_recipient',
  'redeem_invitation_claim_secret',
  'set_customer_profile_note',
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

const appendOnlyTriggers = [
  ['access_mutation_journal', 'ccc_access_journal_append_only'],
  ['address_book_reconciliation_receipts', 'ccc_address_reconciliation_receipts_append_only_trg'],
  ['counterparty_access_invitations', 'ccc_invitation_claim_proofs_lifecycle_trg'],
  ['customer_group_revisions', 'ccc_group_revisions_append_only'],
  ['customer_profile_aliases', 'ccc_profile_aliases_append_only'],
  ['customer_profile_lifecycle_history', 'ccc_profile_history_append_only'],
  ['customer_source_route_history', 'ccc_source_route_history_append_only'],
  ['customer_source_route_history', 'ccc_source_route_history_no_truncate'],
  ['guest_retail_attributions', 'ccc_guest_attributions_append_only'],
  ['market_bootstrap_policy_revisions', 'ccc_market_bootstrap_policy_revision_guard'],
  ['market_bootstrap_policy_revisions', 'market_bootstrap_policy_retirement_guard'],
  ['party_merge_profile_observations', 'ccc_party_merge_observations_append_only_trg'],
  ['payment_term_policy_revisions', 'ccc_payment_term_policy_revision_guard'],
  ['portal_enrollment_attempts', 'ccc_portal_enrollment_attempts_identity_guard'],
  ['portal_enrollment_owner_operations', 'ccc_portal_enrollment_owner_operations_identity_guard'],
  ['profile_reconciliation_case_members', 'ccc_reconciliation_members_append_only'],
  ['profile_reconciliation_owner_outcomes', 'ccc_reconciliation_owner_outcomes_append_only_trg'],
  ['purchase_currency_policy_revisions', 'ccc_purchase_currency_policy_revision_guard'],
  ['purchase_proposal_revisions', 'purchase_proposal_market_retirement_guard'],
  ['commerce_quantity_rule_assignments', 'ccc_quantity_rule_assignment_guard'],
  ['commerce_quantity_rule_revisions', 'ccc_quantity_rule_revision_guard'],
  ['retail_portal_permission_grant_transitions', 'ccc_portal_permission_grants_append_only'],
  ['retail_portal_profile_binding_history', 'ccc_portal_binding_history_append_only'],
  ['retail_portal_profile_bindings', 'ccc_portal_bindings_enrollment_grants'],
] as const;

const temporalExclusionConstraints = [
  'ccc_address_defaults_no_overlap_excl',
  'ccc_group_lifecycle_no_overlap_excl',
  'ccc_memberships_no_overlap_excl',
  'ccc_payment_entitlements_no_overlap_excl',
  'ccc_payment_preferences_no_overlap_excl',
  'ccc_price_assignments_no_overlap_excl',
  'ccc_market_bootstrap_policy_no_overlap_excl',
  'ccc_payment_term_policy_no_overlap_excl',
  'ccc_purchase_currency_policy_no_overlap_excl',
  'ccc_quantity_rule_assignments_no_overlap_excl',
  'ccc_quantity_rule_no_overlap_excl',
] as const;

const requiredUniqueIndexes = [
  'ccc_approval_requests_active_proposal_uk',
  'ccc_counterparty_profiles_business_key_uk',
  'ccc_invitation_claim_proofs_current_uk',
  'ccc_limit_defaults_current_uk',
  'ccc_limit_overrides_current_uk',
  'ccc_portal_binding_history_revision_uk',
  'ccc_portal_bindings_current_profile_principal_uk',
] as const;

/** Superseded by the profile-principal pair; a reappearance would silently re-broaden binding uniqueness. */
const retiredUniqueIndexes = ['ccc_portal_bindings_current_auth_uk', 'ccc_portal_bindings_current_profile_uk'] as const;

const names = (rows: readonly { readonly name: string }[]): readonly string[] =>
  EffectArray.sort(
    rows.map(({ name }) => name),
    Order.String,
  );

it.live('governs business tables through forced RLS and limits global ingress replay grants', () =>
  Effect.scoped(
    Effect.gen(function* databaseSecurityCatalog() {
      const connections = yield* loadDatabaseConnectionPair();
      const adminClient = yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 });
      const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
      const schema = COMMERCE_CUSTOMER_CONTEXT_SCHEMA_NAME;

      const tables = yield* admin.execute<{
        readonly enabled: boolean;
        readonly forced: boolean;
        readonly name: string;
      }>(
        sql`select relname as name, relrowsecurity as enabled, relforcerowsecurity as forced
            from pg_class
            join pg_namespace on pg_namespace.oid = pg_class.relnamespace
            where nspname = ${schema} and relkind = 'r'`,
        'objects',
      );
      expect(names(tables)).toEqual(EffectArray.sort([...COMMERCE_CUSTOMER_CONTEXT_TABLE_INVENTORY], Order.String));
      expect(
        tables.filter(({ enabled, forced, name }) => name !== 'gateway_assertion_redemptions' && (!enabled || !forced)),
      ).toEqual([]);
      expect(tables.find(({ name }) => name === 'gateway_assertion_redemptions')).toEqual({
        enabled: false,
        forced: false,
        name: 'gateway_assertion_redemptions',
      });

      const tableGrants = yield* admin.execute<{ readonly name: string }>(
        sql`select format('%s.%s:%s', table_schema, table_name, privilege_type) as name
            from information_schema.role_table_grants
            where grantee = ${runtimeRole} and table_schema = ${schema}`,
        'objects',
      );
      expect(names(tableGrants)).toEqual([
        'commerce_customer_context.gateway_assertion_redemptions:DELETE',
        'commerce_customer_context.gateway_assertion_redemptions:INSERT',
        'commerce_customer_context.gateway_assertion_redemptions:SELECT',
      ]);

      const sequenceGrants = yield* admin.execute<{ readonly name: string }>(
        sql`select sequence_name as name
            from information_schema.sequences
            where sequence_schema = ${schema}
              and has_sequence_privilege(${runtimeRole}, format('%I.%I', sequence_schema, sequence_name), 'USAGE, SELECT, UPDATE')`,
        'objects',
      );
      expect(sequenceGrants).toEqual([]);

      const routines = yield* admin.execute<{
        readonly definer: boolean;
        readonly executable: boolean;
        readonly name: string;
        readonly returnsTrigger: boolean;
        readonly searchPath: string | null;
      }>(
        sql`select proname as name,
                   prosecdef as definer,
                   prorettype = 'pg_catalog.trigger'::regtype as "returnsTrigger",
                   has_function_privilege(${runtimeRole}, pg_proc.oid, 'EXECUTE') as executable,
                   (select config from unnest(coalesce(proconfig, '{}'::text[])) as config where config like 'search_path=%') as "searchPath"
            from pg_proc
            join pg_namespace on pg_namespace.oid = pg_proc.pronamespace
            where nspname = ${schema}`,
        'objects',
      );
      const callable = routines.filter(({ returnsTrigger }) => !returnsTrigger);
      const definerRoutines = callable.filter(({ definer }) => definer);
      expect(definerRoutines.filter(({ searchPath }) => searchPath !== securityDefinerSearchPath)).toEqual([]);
      const invokerRoutines = callable.filter(({ definer }) => !definer);
      expect(invokerRoutines.filter(({ executable }) => executable)).toEqual([]);
      expect(names(invokerRoutines)).toEqual(EffectArray.sort(Object.keys(privateInvokerSearchPaths), Order.String));
      expect(Object.fromEntries(invokerRoutines.map(({ name, searchPath }) => [name, searchPath]))).toEqual(
        privateInvokerSearchPaths,
      );
      expect(routines.filter(({ executable, returnsTrigger }) => returnsTrigger && executable)).toEqual([]);
      expect(names(routines.filter(({ executable }) => executable))).toEqual(
        EffectArray.sort([...grantedRoutines], Order.String),
      );
      const declared = new Set(routines.map(({ name }) => name));
      for (const routine of privateRoutines) {
        expect(declared.has(routine), routine).toBe(true);
      }

      const triggers = yield* admin.execute<{ readonly name: string }>(
        sql`select format('%s:%s', relname, tgname) as name
            from pg_trigger
            join pg_class on pg_class.oid = pg_trigger.tgrelid
            join pg_namespace on pg_namespace.oid = pg_class.relnamespace
            where nspname = ${schema} and not tgisinternal`,
        'objects',
      );
      const triggerNames = new Set(triggers.map(({ name }) => name));
      for (const [table, trigger] of appendOnlyTriggers) {
        expect(triggerNames.has(`${table}:${trigger}`), `${table}.${trigger}`).toBe(true);
      }

      const constraints = yield* admin.execute<{ readonly name: string }>(
        sql`select conname as name
            from pg_constraint
            join pg_namespace on pg_namespace.oid = pg_constraint.connamespace
            where nspname = ${schema} and contype = 'x'`,
        'objects',
      );
      const exclusionNames = new Set(constraints.map(({ name }) => name));
      for (const constraint of temporalExclusionConstraints) {
        expect(exclusionNames.has(constraint), constraint).toBe(true);
      }

      const businessKey = yield* admin.execute<{ readonly columns: string; readonly name: string }>(
        sql`select conname as name,
                   (select string_agg(attname, ',' order by position)
                    from unnest(conkey) with ordinality as key(attnum, position)
                    join pg_attribute on attrelid = conrelid and pg_attribute.attnum = key.attnum) as columns
            from pg_constraint
            join pg_namespace on pg_namespace.oid = pg_constraint.connamespace
            where nspname = ${schema} and conname = 'ccc_counterparty_profiles_business_key_uk'`,
        'objects',
      );
      expect(businessKey.at(0)?.columns).toBe('tenant_id,counterparty_resource_id');

      const indexes = yield* admin.execute<{ readonly name: string }>(
        sql`select indexname as name from pg_indexes where schemaname = ${schema}`,
        'objects',
      );
      const indexNames = new Set(indexes.map(({ name }) => name));
      for (const index of requiredUniqueIndexes) {
        expect(indexNames.has(index), index).toBe(true);
      }
      for (const index of retiredUniqueIndexes) {
        expect(indexNames.has(index), index).toBe(false);
      }

      const descriptionCheck = yield* admin.execute<{ readonly name: string }>(
        sql`select conname as name
            from pg_constraint
            join pg_namespace on pg_namespace.oid = pg_constraint.connamespace
            where nspname = ${schema} and conname = 'ccc_group_revisions_description_ck'`,
        'objects',
      );
      expect(names(descriptionCheck)).toEqual(['ccc_group_revisions_description_ck']);
    }),
  ),
);
