import type { DatabaseTableGrant } from '../../packages/core-runtime/src/db/database-identities.ts';

const promotionMutableStateReason = 'Promotion scoped mutable management state; no deletion';
const promotionImmutableEvidenceReason = 'Promotion immutable publication, attribution and issued evidence';
const assortmentGuestCoverageReason = 'Guest coverage evidence is reserved for the dedicated Assortment request login';
const catalogDiscoveryDecisionReason =
  'Catalog appends discovery authority decisions; a recorded decision is never changed or deleted';
const catalogDiscoveryHeadReason = 'Catalog advances discovery head pointers; heads are never deleted';
const catalogSearchSourceFenceReason = 'Only the Catalog change fence may write Search source stamps; runtime reads';
const commerceSearchImmutableConfigurationReason =
  'Commerce Search configuration evidence is appended once and never changed or deleted';

const commerceSearchProjectionReason = 'Runtime reads projection state; direct runtime writes are not allowed';

/**
 * Owner-published SQL read functions (approved contract category, DATABASE_TRUST_BOUNDARIES "Owner-published read
 * functions"): STABLE, read-only, session-scoped functions an owner migration grants to `ontos_runtime` so the
 * storefront search fast path reads owner state in its own one fence statement. Each owner's contract package
 * exports the function name; the owner keeps the body, the tables and the RLS.
 */
export const SHARED_RUNTIME_OWNER_READ_FUNCTIONS = [
  { security: 'invoker', signature: 'catalog.guest_search_fence(bigint,uuid[])' },
  { security: 'invoker', signature: 'catalog.guest_search_fence_v2(bigint,uuid[])' },
  { security: 'invoker', signature: 'catalog.public_category_hits(text,uuid[],integer[],bigint)' },
  { security: 'invoker', signature: 'content.published_page_hits(text,text[],uuid[],uuid[],bigint)' },
  {
    security: 'invoker',
    signature: 'content.published_page_hits(text,text[],text[],uuid[],uuid[],bigint,text,text,uuid)',
  },
  { security: 'definer', signature: 'assortment.decision_set_generation()' },
  { security: 'definer', signature: 'storefront_registry.registry_generation()' },
  { security: 'definer', signature: 'commerce_market_catalog.completeness_generation()' },
  { security: 'definer', signature: 'commerce_customer_context.guest_admission_generation()' },
] as const;

// Only the Catalog change fence may reserve impact sequence values.
export const SHARED_RUNTIME_REVOKED_SEQUENCES = ['catalog.search_source_impacts_impact_seq_seq'] as const;

export const SHARED_RUNTIME_TABLE_GRANT_EXCEPTIONS = [
  {
    privileges: ['insert'],
    reason: 'Only incident administrators may read staff security events; runtime only appends',
    table: 'auth.staff_security_events',
  },
  {
    privileges: [],
    reason: 'Only the security alert worker reads or writes the alerts it raises',
    table: 'auth.security_alerts',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'Access write provenance is append-only evidence',
    table: 'core.access_write_provenance',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: 'An access proposal is decided by compare-and-set and never deleted',
    table: 'core.access_proposals',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'The frozen command of an approval is never changed after it is proposed',
    table: 'core.access_frozen_commands',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'An execution mandate is append-only authority evidence',
    table: 'core.access_mandates',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'The grants named by an execution mandate are append-only authority evidence',
    table: 'core.access_mandate_grants',
  },
  {
    privileges: ['select'],
    reason:
      'Access catalog releases are global and published only by the promotion step over the administrative identity; the runtime role reads them',
    table: 'core.access_catalog_snapshots',
  },
  {
    privileges: ['select'],
    reason:
      'Access catalog releases are global and published only by the promotion step over the administrative identity; the runtime role reads them',
    table: 'core.access_catalog_entries',
  },
  {
    privileges: ['select'],
    reason:
      'An operator records the field paths of releases published before releases carried them; the runtime reads them',
    table: 'core.access_catalog_field_paths',
  },
  {
    privileges: ['select'],
    reason: 'Only Catalog Product mutation triggers may advance the inventory epoch',
    table: 'catalog.product_inventory_epochs',
  },
  {
    privileges: ['select', 'insert', 'update', 'delete'],
    reason: 'Product writes retain owner guards; TRUNCATE cannot bypass the inventory epoch',
    table: 'catalog.products',
  },
  {
    columns: { update: ['committed_reply_json', 'completed_at', 'status'] },
    privileges: ['select', 'insert', 'update'],
    reason: 'Action settlement and media disposal may change only lifecycle state and the committed reply',
    table: 'core.action_invocations',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'Core audit evidence is append-only',
    table: 'core.audit_events',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'Core data access evidence is append-only',
    table: 'core.data_access_events',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'Append-only Search invalidation receipts fence delayed projection work',
    table: 'core.search_projection_invalidations',
  },
  {
    columns: { update: ['admission', 'fence', 'snapshot'] },
    privileges: ['select', 'insert', 'update'],
    reason: 'Core representation sources: runtime appends rows and advances only admission, fence and snapshot',
    table: 'core.search_representation_sources',
  },
  {
    columns: { update: ['snapshot', 'status'] },
    privileges: ['select', 'insert', 'update'],
    reason: 'Core representations: runtime appends rows and advances only status and snapshot',
    table: 'core.search_representations',
  },
  {
    privileges: [],
    reason: 'Only hardened trust routines may access source execution fence state',
    table: 'core.source_execution_fences',
  },
  {
    privileges: [],
    reason: 'Only admin migrations may declare the Actions requiring an execution gate',
    table: 'core.source_execution_gate_actions',
  },
  {
    privileges: [],
    reason: 'Only admin publication and scoped trust routines may access execution gates',
    table: 'core.source_execution_gates',
  },
  {
    privileges: [],
    reason: 'Only the dedicated Assortment request login may redeem or prune its gateway assertions',
    table: 'assortment.gateway_assertion_redemptions',
  },
  {
    privileges: [],
    reason: assortmentGuestCoverageReason,
    table: 'assortment.guest_coverage_builds',
  },
  {
    privileges: [],
    reason: assortmentGuestCoverageReason,
    table: 'assortment.guest_coverage_members',
  },
  {
    privileges: [],
    reason: assortmentGuestCoverageReason,
    table: 'assortment.guest_coverage_pages',
  },
  {
    privileges: [],
    reason: assortmentGuestCoverageReason,
    table: 'assortment.guest_coverage_seals',
  },
  {
    privileges: ['select', 'insert', 'delete'],
    reason: 'Commerce Search redeems one-use assertions before Tenant scope and deletes expired receipts',
    table: 'commerce_search.gateway_assertion_redemptions',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: 'Delivery updates configuration in place and retains its history',
    table: 'delivery.configurations',
  },
  {
    privileges: ['insert'],
    reason: 'Delivery appends configuration audit records without reading or changing them',
    table: 'delivery.configuration_audit',
  },
  {
    privileges: ['select', 'insert', 'delete'],
    reason: 'Delivery redeems one-use assertions before Tenant scope and deletes expired receipts',
    table: 'delivery.gateway_assertion_redemptions',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'Delivery records and reads provider health observations without changing prior observations',
    table: 'delivery.health_observations',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'Delivery records and reads exact service decisions without changing prior decisions',
    table: 'delivery.service_decisions',
  },
  {
    privileges: ['select', 'insert', 'delete'],
    reason: 'Inventory atomically redeems one-use assertions before Tenant scope without storing business data',
    table: 'inventory.gateway_assertion_redemptions',
  },
  {
    privileges: ['select', 'insert', 'delete'],
    reason: 'Privacy atomically redeems one-use assertions before Tenant scope without storing business data',
    table: 'privacy.gateway_assertion_redemptions',
  },
  {
    privileges: ['select'],
    reason: 'Only administrative stage provisioning may authorize synthetic demo source processing',
    table: 'privacy.demo_source_processing_policies',
  },
  {
    privileges: ['select', 'insert', 'delete'],
    reason: 'Tax atomically redeems one-use assertions before Tenant scope without storing business data',
    table: 'tax.gateway_assertion_redemptions',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'Symmy workers pin original effect claims and settle them only through scoped owner routines',
    table: 'symmy_integration.job_effects',
  },
  {
    privileges: ['select'],
    reason: 'The serving VAT classification release; only demo_merchandise.record_tax_classification_live() writes it',
    table: 'demo_merchandise.tax_classification_live',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'Immutable before/after Promotion selection and basis policy evidence',
    table: 'promotion.policy_changes',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: promotionMutableStateReason,
    table: 'promotion.tenant_generations',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: promotionMutableStateReason,
    table: 'promotion.promotion_drafts',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: promotionMutableStateReason,
    table: 'promotion.selection_policies',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: promotionMutableStateReason,
    table: 'promotion.basis_policies',
  },
  {
    privileges: ['select', 'insert'],
    reason: promotionImmutableEvidenceReason,
    table: 'promotion.published_promotions',
  },
  {
    privileges: ['select', 'insert'],
    reason: promotionImmutableEvidenceReason,
    table: 'promotion.lifecycle_facts',
  },
  {
    privileges: ['select', 'insert'],
    reason: promotionImmutableEvidenceReason,
    table: 'promotion.vouchers',
  },
  {
    privileges: ['select', 'insert'],
    reason: promotionImmutableEvidenceReason,
    table: 'promotion.voucher_disable_facts',
  },
  {
    privileges: ['select', 'insert'],
    reason: promotionImmutableEvidenceReason,
    table: 'promotion.issued_proofs',
  },
  {
    privileges: ['select', 'insert', 'delete'],
    reason: 'Single-use authentication receipts and expired receipt cleanup',
    table: 'promotion.gateway_assertion_redemptions',
  },
  {
    privileges: ['select', 'insert', 'update', 'delete'],
    reason: 'Short-lived customer admission of a purchase candidate and its expiry cleanup',
    table: 'promotion.purchase_candidate_admissions',
  },
  {
    privileges: ['select', 'insert', 'update', 'delete'],
    reason: 'Short-lived storefront confirmation of the holder Voucher choices and its expiry cleanup',
    table: 'promotion.voucher_choice_confirmations',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: 'Market retirement transitions preserve durable aborted and committed admission fences without deletion',
    table: 'commerce_market_catalog.market_retirement_admissions',
  },
  {
    privileges: ['select', 'insert', 'delete'],
    reason:
      'The Symmy receiver records one-use gateway assertions before opening business scope and sweeps expired ones',
    table: 'symmy_integration.gateway_assertion_redemptions',
  },
  {
    privileges: ['select', 'insert'],
    reason: 'Symmy job admission writes immutable receipts and polling reads their current projection',
    table: 'symmy_integration.import_jobs',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason:
      'Symmy admission reads route registrations; integration.symmy.manage-symmy-routes enrolls, replaces and deactivates them in its Tenant scope',
    table: 'symmy_integration.job_routes',
  },
  {
    privileges: ['select', 'insert'],
    reason: catalogDiscoveryDecisionReason,
    table: 'catalog.discovery_field_grant_revisions',
  },
  {
    privileges: ['select', 'insert'],
    reason: catalogDiscoveryDecisionReason,
    table: 'catalog.discovery_localized_label_revisions',
  },
  {
    privileges: ['select', 'insert'],
    reason: catalogDiscoveryDecisionReason,
    table: 'catalog.discovery_unit_binding_revisions',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: catalogDiscoveryHeadReason,
    table: 'catalog.discovery_field_grants',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: catalogDiscoveryHeadReason,
    table: 'catalog.discovery_localized_labels',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: catalogDiscoveryHeadReason,
    table: 'catalog.discovery_unit_bindings',
  },
  {
    privileges: ['select'],
    reason: catalogSearchSourceFenceReason,
    table: 'catalog.search_source_epochs',
  },
  {
    privileges: ['select'],
    reason: catalogSearchSourceFenceReason,
    table: 'catalog.search_source_impacts',
  },
  {
    privileges: ['select'],
    reason: 'Only the Catalog publication source fence triggers may advance its epoch',
    table: 'catalog.publication_source_epochs',
  },
  {
    privileges: ['select'],
    reason: "Catalog's standard symbol conversions are reference facts only a migration records; runtime reads",
    table: 'catalog.standard_symbol_conversions',
  },
  {
    privileges: ['select', 'insert'],
    reason: commerceSearchImmutableConfigurationReason,
    table: 'commerce_search.configuration_activations',
  },
  {
    privileges: ['select', 'insert', 'update'],
    reason: 'Commerce Search advances the current configuration head pointer; heads are never deleted',
    table: 'commerce_search.configuration_heads',
  },
  {
    privileges: ['select', 'insert'],
    reason: commerceSearchImmutableConfigurationReason,
    table: 'commerce_search.configuration_revisions',
  },
  {
    privileges: ['select', 'insert'],
    reason: commerceSearchImmutableConfigurationReason,
    table: 'commerce_search.configuration_sections',
  },
  {
    privileges: ['select', 'insert'],
    reason: commerceSearchImmutableConfigurationReason,
    table: 'commerce_search.configuration_validations',
  },
  {
    privileges: ['select', 'insert'],
    reason: commerceSearchImmutableConfigurationReason,
    table: 'commerce_search.lexicon_rule_retirements',
  },
  {
    privileges: ['select'],
    reason: commerceSearchProjectionReason,
    table: 'commerce_search.discovery_slices',
  },
  {
    privileges: ['select'],
    reason: commerceSearchProjectionReason,
    table: 'commerce_search.projection_runners',
  },
  {
    privileges: ['select'],
    reason: commerceSearchProjectionReason,
    table: 'commerce_search.slice_lanes',
  },
  {
    privileges: ['select'],
    reason: commerceSearchProjectionReason,
    table: 'commerce_search.slice_run_pages',
  },
  {
    privileges: ['select'],
    reason: commerceSearchProjectionReason,
    table: 'commerce_search.slice_runs',
  },
] as const satisfies readonly DatabaseTableGrant[];

export const PRICING_RUNTIME_TABLE_GRANTS = [
  { privileges: ['select'], table: 'contractual_discount_action_invocation_receipts' },
  { privileges: ['select'], table: 'contractual_discount_revisions' },
  { privileges: ['select'], table: 'contractual_discount_schedule_acknowledgements' },
  { privileges: ['select'], table: 'contractual_discount_schedule_heads' },
  { privileges: ['select'], table: 'contractual_discount_set_heads' },
  { privileges: ['select'], table: 'contractual_discount_set_revisions' },
  { privileges: ['select'], table: 'contractual_discount_set_roots' },
  { privileges: ['select'], table: 'contractual_discounts' },
  { privileges: ['select'], table: 'currency_support_action_result_receipts' },
  {
    privileges: ['select', 'insert'],
    table: 'currency_support_roots',
  },
  {
    privileges: ['select', 'insert'],
    table: 'currency_support_schedule_entries',
  },
  {
    privileges: ['select', 'insert', 'update'],
    table: 'currency_support_schedule_heads',
  },
  {
    privileges: ['select', 'insert'],
    table: 'currency_support_schedule_revisions',
  },
  {
    privileges: ['select', 'insert'],
    table: 'currency_support_value_revisions',
  },
  {
    privileges: ['select', 'insert'],
    table: 'fee_action_invocation_receipts',
  },
  {
    privileges: ['select', 'insert'],
    table: 'fee_revisions',
  },
  {
    privileges: ['select', 'insert'],
    table: 'external_price_source_authority_grants',
  },
  {
    privileges: ['select', 'insert'],
    table: 'external_price_source_policies',
  },
  {
    privileges: ['select', 'insert'],
    table: 'external_price_source_policy_ends',
  },
  { privileges: ['select', 'insert'], table: 'price_reduction_declarations' },
  { privileges: ['select', 'insert'], table: 'price_definition_refusal_receipts' },
  { privileges: ['delete', 'insert', 'select', 'update'], table: 'purchase_candidate_admissions' },
  { privileges: ['select'], table: 'fee_set_heads' },
  { privileges: ['select'], table: 'fee_set_revisions' },
  { privileges: ['select'], table: 'fee_set_roots' },
  {
    privileges: ['select', 'insert'],
    table: 'fee_schedule_acknowledgements',
  },
  {
    privileges: ['select', 'insert'],
    table: 'fee_schedule_entries',
  },
  {
    privileges: ['select', 'insert', 'update'],
    table: 'fee_schedule_heads',
  },
  {
    privileges: ['select', 'insert'],
    table: 'fee_schedule_revisions',
  },
  {
    privileges: ['select', 'insert'],
    table: 'fees',
  },
  {
    privileges: ['delete', 'insert', 'select'],
    table: 'gateway_assertion_redemptions',
  },
  { privileges: ['select'], table: 'price_candidate_set_heads' },
  { privileges: ['select'], table: 'price_candidate_set_revisions' },
  { privileges: ['select'], table: 'price_candidate_set_roots' },
  { privileges: ['select'], table: 'price_fee_action_invocation_claims' },
  { privileges: ['select'], table: 'price_fee_action_result_receipts' },
  {
    privileges: ['select', 'insert'],
    table: 'price_invocation_receipts',
  },
  {
    privileges: ['select', 'insert'],
    table: 'price_revisions',
  },
  {
    privileges: ['select', 'insert'],
    table: 'price_schedule_acknowledgements',
  },
  {
    privileges: ['select', 'insert'],
    table: 'price_schedule_entries',
  },
  {
    privileges: ['select', 'insert', 'update'],
    table: 'price_schedule_heads',
  },
  {
    privileges: ['select', 'insert'],
    table: 'price_schedule_revisions',
  },
  {
    privileges: ['select', 'insert'],
    table: 'price_source_assertion_deliveries',
  },
  {
    privileges: ['select', 'insert'],
    table: 'price_source_assertions',
  },
  {
    privileges: ['select', 'insert'],
    table: 'prices',
  },
  { privileges: ['select', 'insert'], table: 'pricing_commitment_confirmation_issuance_receipts' },
  { privileges: ['select', 'insert'], table: 'pricing_commitment_confirmations' },
  { privileges: ['select', 'insert'], table: 'pricing_quotations' },
  { privileges: ['select'], table: 'quantity_tier_action_result_receipts' },
  {
    privileges: ['select', 'insert'],
    table: 'quantity_tier_revisions',
  },
  {
    privileges: ['select', 'insert'],
    table: 'quantity_tier_schedule_acknowledgements',
  },
  {
    privileges: ['select', 'insert'],
    table: 'quantity_tier_schedule_entries',
  },
  {
    privileges: ['select', 'insert', 'update'],
    table: 'quantity_tier_schedule_heads',
  },
  {
    privileges: ['select', 'insert'],
    table: 'quantity_tier_schedule_revisions',
  },
  {
    privileges: ['select', 'insert'],
    table: 'quantity_tiers',
  },
  { privileges: ['select', 'insert', 'update'], table: 'quantity_tier_set_heads' },
  { privileges: ['select', 'insert'], table: 'quantity_tier_set_revisions' },
  { privileges: ['select', 'insert'], table: 'quantity_tier_set_roots' },
  { privileges: ['select'], table: 'zero_floor_action_invocation_receipts' },
  { privileges: ['select'], table: 'zero_floor_authorization_revisions' },
  { privileges: ['select'], table: 'zero_floor_authorization_schedule_heads' },
  { privileges: ['select'], table: 'zero_floor_authorizations' },
  { privileges: ['select'], table: 'zero_floor_governance_approvals' },
  { privileges: ['select'], table: 'zero_floor_schedule_acknowledgements' },
  { privileges: ['select'], table: 'zero_floor_set_heads' },
  { privileges: ['select'], table: 'zero_floor_set_revisions' },
  { privileges: ['select'], table: 'zero_floor_set_roots' },
] as const;

export const PRICING_RUNTIME_ROUTINE_SIGNATURES = [
  'pricing.assess_external_price_source_authority_v1(uuid,uuid,jsonb)',
  'pricing.bind_price_source_provenance_v1(uuid,uuid,uuid,uuid,jsonb)',
  'pricing.catalog_page_currency_proof_v1(uuid,jsonb)',
  'pricing.compensate_tenant_currency_support_recovery_v1(uuid,jsonb)',
  'pricing.currency_support_schedule_acknowledgement_v1(uuid,uuid,uuid,integer,uuid,timestamptz,jsonb,uuid)',
  'pricing.currency_support_scheduled_revision_json_v1(uuid,uuid,uuid,timestamptz,timestamptz)',
  'pricing.define_commercial_fee_v1(uuid,uuid,jsonb)',
  'pricing.define_price_v2(uuid,uuid,jsonb)',
  'pricing.lookup_exact_current_price_v1(uuid,uuid,jsonb)',
  'pricing.lookup_exact_current_price_v2(uuid,uuid,jsonb)',
  'pricing.lookup_exact_current_prices_v1(uuid,uuid,jsonb)',
  'pricing.fee_id_for_identity_v1(uuid,uuid,jsonb)',
  'pricing.fee_identity_json_v1(uuid,uuid,uuid)',
  'pricing.price_identity_hash_v1(jsonb,text,text,text,jsonb,numeric,jsonb)',
  'pricing.price_source_provenance_json_v1(uuid,uuid,uuid,uuid)',
  'pricing.price_schedule_acknowledgement_v1(uuid,uuid,uuid,uuid,integer,uuid,timestamptz,text,numeric,text,uuid)',
  'pricing.quantity_tier_id_for_identity_v1(uuid,uuid,jsonb)',
  'pricing.quantity_tier_identity_json_v1(uuid,uuid,uuid)',
  'pricing.read_commercial_fee_schedule_v1(uuid,uuid,jsonb)',
  'pricing.read_current_commercial_fee_v1(uuid,uuid,jsonb)',
  'pricing.read_current_quantity_tier_v1(uuid,uuid,jsonb)',
  'pricing.read_current_supported_currencies(uuid,uuid,jsonb)',
  'pricing.read_current_price_definition_v1(uuid,uuid,uuid)',
  'pricing.read_price_group_source_prices_v1(uuid,uuid,jsonb)',
  'pricing.current_price_revision_source_v1(uuid,uuid,uuid,uuid)',
  'pricing.read_current_prices_by_identity_v1(uuid,uuid,jsonb)',
  'pricing.read_price_schedule_v1(uuid,uuid,jsonb)',
  'pricing.read_quantity_tier_schedule_v1(uuid,uuid,jsonb)',
  'pricing.read_tenant_currency_support_v1(uuid,jsonb)',
  'pricing.read_tenant_supported_currencies_v2(uuid,uuid,jsonb)',
  'pricing.revalidate_tenant_currency_support_v1(uuid)',
  'pricing.issue_tenant_currency_support_proof_v1(uuid,jsonb)',
  'pricing.resolve_tenant_currency_support_proof_v1(uuid,jsonb)',
  'pricing.revise_price_v2(uuid,uuid,jsonb)',
  'pricing.revise_commercial_fee_v1(uuid,uuid,jsonb)',
  'pricing.manage_commercial_fee_revision_v1(uuid,uuid,jsonb)',
  'pricing.scheduled_fee_revision_json_v1(uuid,uuid,uuid,uuid,timestamp with time zone,timestamp with time zone)',
  'pricing.scheduled_quantity_tier_revision_json_v1(uuid,uuid,uuid,uuid,timestamp with time zone,timestamp with time zone)',
  'pricing.scheduled_price_revision_json_v1(uuid,uuid,uuid,uuid,timestamptz,timestamptz)',
  'pricing.set_supported_currencies(uuid,uuid,jsonb)',
  'pricing.set_tenant_currency_support_v1(uuid,jsonb)',
  // #797 set authorities and governed owner-result lookup.
  'pricing.read_current_quantity_tier_set_v1(uuid,uuid,jsonb)',
  'pricing.read_current_quantity_tier_sets_v1(uuid,uuid,jsonb)',
  'pricing.resolve_quantity_tier_set_proof_v1(uuid,uuid,jsonb)',
  'pricing.verify_quantity_tier_set_generation_v1(uuid,uuid,jsonb)',
  'pricing.read_exact_price_candidate_set_v1(uuid,uuid,jsonb)',
  'pricing.verify_exact_price_candidate_set_generation_v1(uuid,uuid,jsonb)',
  'pricing.read_current_commercial_fee_set_v1(uuid,uuid,jsonb)',
  'pricing.verify_commercial_fee_set_generation_v1(uuid,uuid,jsonb)',
  'pricing.encode_uri_component_v1(text)',
  'pricing.canonicalize_management_json_v1(jsonb)',
  'pricing.management_instant_v1(timestamptz)',
  'pricing.management_fingerprint_v1(jsonb)',
  'pricing.zero_floor_predicate_ref_v1(jsonb)',
  'pricing.zero_floor_authorization_fingerprint_v1(jsonb)',
  'pricing.zero_floor_schedule_at_v1(jsonb)',
  'pricing.uri_encode_component_v1(text)',
  'pricing.contractual_discount_identity_ref_v1(jsonb)',
  'pricing.contractual_discount_predicate_ref_v1(jsonb)',
  'pricing.contractual_discount_schedule_at_v1(jsonb,timestamptz)',
  'pricing.manage_contractual_discount_v1(uuid,uuid,jsonb)',
  'pricing.lookup_contractual_discount_result_v1(uuid,uuid,jsonb)',
  'pricing.read_current_contractual_discount_set_v1(uuid,uuid,jsonb)',
  'pricing.resolve_contractual_discount_set_proof_v1(uuid,uuid,jsonb)',
  'pricing.verify_contractual_discount_set_generation_v1(uuid,uuid,jsonb)',
  'pricing.zero_floor_current_revision_v1(jsonb,timestamptz)',
  'pricing.zero_floor_instant_v1(timestamptz)',
  'pricing.zero_floor_approval_for_v1(uuid,uuid,jsonb,timestamptz)',
  'pricing.zero_floor_governance_proof_matches_v1(uuid,uuid,jsonb,jsonb,timestamptz)',
  'pricing.create_zero_floor_authorization_v1(uuid,uuid,jsonb)',
  'pricing.manage_zero_floor_authorization_v1(uuid,uuid,jsonb)',
  'pricing.read_current_zero_floor_authorization_set_v1(uuid,uuid,jsonb)',
  'pricing.read_current_zero_floor_authorization_set_for_query_v1(uuid,uuid,jsonb)',
  'pricing.read_current_zero_floor_authorization_governance_proof_v1(uuid,uuid,jsonb)',
  'pricing.verify_zero_floor_authorization_set_generation_v1(uuid,uuid,jsonb)',
  'pricing.resolve_material_proof_v1(uuid,uuid,jsonb)',
  'pricing.read_zero_floor_authorization_schedule_v1(uuid,uuid,jsonb)',
  'pricing.lookup_zero_floor_authorization_result_v1(uuid,uuid,jsonb)',
  'pricing.define_price_v3(uuid,uuid,jsonb)',
  'pricing.revise_price_v3(uuid,uuid,jsonb)',
  'pricing.define_commercial_fee_v2(uuid,uuid,jsonb)',
  'pricing.revise_commercial_fee_v2(uuid,uuid,jsonb)',
  'pricing.manage_commercial_fee_revision_v2(uuid,uuid,jsonb)',
  'pricing.lookup_price_action_result_v1(uuid,uuid,jsonb)',
  'pricing.lookup_commercial_fee_action_result_v1(uuid,uuid,jsonb)',
  'pricing.lookup_quantity_tier_action_result_v1(uuid,uuid,jsonb)',
  'pricing.define_quantity_tier_v2(uuid,uuid,jsonb)',
  'pricing.revise_quantity_tier_v2(uuid,uuid,jsonb)',
  'pricing.set_tenant_currency_support_v2(uuid,jsonb)',
  'pricing.store_external_price_source_authority_grant_v1(uuid,uuid,jsonb)',
  'pricing.store_external_price_source_policy_v1(uuid,uuid,jsonb)',
  'pricing.end_external_price_source_policy_v1(uuid,uuid,jsonb)',
  'pricing.lookup_tenant_currency_support_result_v1(uuid,jsonb)',
  'pricing.verify_tenant_currency_support_generation_v1(uuid,jsonb)',
  'pricing.persist_pricing_commitment_confirmation_v1(uuid,uuid,jsonb)',
  'pricing.persist_pricing_quotation_v1(uuid,uuid,uuid,uuid,text,jsonb)',
  'pricing.read_pricing_commitment_confirmation_v1(uuid,uuid,text)',
  'pricing.read_pricing_quotation_v1(uuid,uuid,uuid,text)',
  'pricing.lookup_pricing_quotation_invocation_v1(uuid,uuid,uuid,uuid)',
  'pricing.read_pricing_quotation_history_v1(uuid,uuid,uuid,integer)',
  'pricing.find_valid_pricing_quotations_v1(uuid,uuid,text,text,timestamptz)',
] as const;
