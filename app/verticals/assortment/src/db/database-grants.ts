import {
  ACCESS_DECISION_REQUEST_GRANTS,
  ASSORTMENT_REQUEST_IDENTITY,
  STRUCTURED_SEARCH_STAFF_ROUTINES,
  trustRoutinesForIdentities,
} from '@app/core-runtime';
import type { DatabaseRoleGrants } from '@app/core-runtime';

const decisionReadTables = [
  'assortment_admission_set_entries',
  'assortment_admission_sets',
  'assortment_applicability_binding_end_facts',
  'assortment_closed_boundaries',
  'assortment_closed_boundary_end_facts',
  'assortment_collection_revisions',
  'assortment_commitment_confirmations',
  'assortment_rule_retirement_facts',
] as const;

const ordinaryWriteTables = [
  'assortment_applicability_bindings',
  'assortment_decision_evidence',
  'assortment_purchase_evidence_bindings',
  'assortment_rule_revisions',
] as const;

/** Staged pages, positive Product proofs and seals are written once; no coverage row is updated or deleted. */
const guestCoverageTables = [
  {
    reason: 'The coverage build read opens a staged build and reads its slice under sealed RLS.',
    table: 'guest_coverage_builds',
  },
  {
    reason: 'The coverage build read appends one receipt per staged page, also for a page without a positive Product.',
    table: 'guest_coverage_pages',
  },
  {
    reason: 'The coverage build read appends exact positive Product proofs; the verifier joins served members.',
    table: 'guest_coverage_members',
  },
  {
    reason: 'The coverage build read issues one immutable seal per build; the verifier reads it.',
    table: 'guest_coverage_seals',
  },
] as const;

export const ASSORTMENT_REQUEST_DATABASE_GRANTS: DatabaseRoleGrants = {
  acceptedFindings: [],
  routines: [
    ...trustRoutinesForIdentities([ASSORTMENT_REQUEST_IDENTITY]).flatMap(({ executableBy, signature }) =>
      executableBy.includes(ASSORTMENT_REQUEST_IDENTITY.role) ? [signature] : [],
    ),
    ...STRUCTURED_SEARCH_STAFF_ROUTINES,
    'assortment.lock_closed_assortment_boundary_scope(uuid,uuid,text,text,text,text)',
    'assortment.retire_rule(uuid,jsonb)',
    'assortment.end_binding(uuid,uuid,jsonb)',
    'assortment.end_boundary(uuid,uuid,jsonb)',
    'assortment.create_boundary(uuid,uuid,jsonb)',
    'assortment.lock_binding(uuid,uuid,uuid)',
    'assortment.lock_decision_set_fence(uuid)',
    // The live Guest coverage verifier: one nonlocking statement over the fence, the seal and its requested members.
    'assortment.read_guest_coverage_verification(uuid,uuid,jsonb)',
    'assortment.import_c14_rule_fixture(uuid,uuid,uuid,uuid,uuid,uuid,uuid,jsonb)',
    // The storefront browse and purchase routines: the only way to read Guest candidates and append browse and decision
    // evidence.
    'assortment.read_guest_purchase_candidates(uuid,uuid,jsonb)',
    'assortment.record_guest_purchase_decision_evidence(uuid,uuid,jsonb)',
    'assortment.read_guest_visibility_candidates(uuid,uuid,jsonb)',
    // The public publication read: the only way to read the SHARED visibility rules of several sellers at once.
    'assortment.read_publication_visibility_rules(uuid,jsonb)',
    'assortment.record_guest_browse_context(uuid,uuid,jsonb)',
    'assortment.record_guest_visibility_decision_evidence(uuid,uuid,jsonb)',
  ],
  schemas: ['assortment', 'core', 'trust', 'public'],
  sequences: [
    {
      privileges: ['usage'],
      reason: 'Assortment Actions append Core domain events.',
      sequence: 'core.domain_event_tenant_sequence_no_seq',
    },
  ],
  tables: [
    ...ACCESS_DECISION_REQUEST_GRANTS.filter(
      ({ table }) => table !== 'core.principals' && table !== 'core.legal_entities',
    ),
    ...decisionReadTables.map((table) => ({
      privileges: ['select'] as const,
      reason: 'Assortment decision readers inspect current immutable facts under sealed RLS.',
      table: `assortment.${table}`,
    })),
    ...ordinaryWriteTables.map((table) => ({
      privileges: ['select', 'insert'] as const,
      reason: 'Reads and governed mutations use immutable owner facts under sealed RLS.',
      table: `assortment.${table}`,
    })),
    {
      columns: { update: ['expires_at'] },
      privileges: ['select', 'insert', 'update'],
      reason:
        "The customer's own admission of a Cart candidate is recorded once per key and its expiry moved on asking again, under sealed RLS.",
      table: 'assortment.assortment_purchase_admissions',
    },
    ...guestCoverageTables.map(({ reason, table }) => ({
      privileges: ['select', 'insert'] as const,
      reason,
      table: `assortment.${table}`,
    })),
    {
      columns: { update: ['stable_rule_id'] },
      privileges: ['select', 'insert', 'update'],
      reason: 'Binding and revision creation lock the stable Rule; RLS and immutable trigger forbid mutation.',
      table: 'assortment.assortment_stable_rules',
    },
    {
      privileges: ['select', 'insert', 'delete'],
      reason: 'The existing redemption ledger records a gateway assertion once and prunes expiry.',
      table: 'assortment.gateway_assertion_redemptions',
    },
    {
      columns: { select: ['tenant_id', 'status'], update: ['tenant_id'] },
      privileges: ['select', 'update'],
      reason:
        'Core checks tenant status and locks the tenant row with SELECT FOR NO KEY UPDATE, which requires an UPDATE column grant',
      table: 'core.tenants',
    },
    {
      columns: { select: ['legal_entity_id', 'tenant_id', 'status'] },
      privileges: ['select'],
      reason: 'Core auth/legal-entity-context and operations/context check legal-entity membership and status',
      table: 'core.legal_entities',
    },
    {
      columns: { select: ['kind', 'platform_role', 'principal_id', 'tenant_id', 'status'] },
      privileges: ['select'],
      reason: 'Core checks principal status and whether a registered workload uses its canonical internal service',
      table: 'core.principals',
    },
    {
      columns: {
        select: [
          'principal_auth_binding_id',
          'tenant_id',
          'principal_id',
          'authentication_namespace_id',
          'subject_type',
          'status',
          'binding_revision',
          'revoked_at',
        ],
      },
      privileges: ['select'],
      reason: 'Core auth/principal-resolver resolves the active authentication binding of the acting principal',
      table: 'core.principal_auth_bindings',
    },
    {
      columns: { select: ['tenant_id', 'module_key', 'state'] },
      privileges: ['select'],
      reason: 'Core modules/module-state-gate checks that commerce.assortment is enabled for the tenant',
      table: 'core.tenant_module_states',
    },
    {
      privileges: ['select'],
      reason: 'Core modules/application-composition-authority reads the active composition revision',
      table: 'core.application_composition_authority',
    },
    {
      columns: { update: ['status', 'completed_at', 'committed_reply_json'] },
      privileges: ['select', 'insert', 'update'],
      reason: 'Core actions/repository records and completes commerce.assortment action invocations (idempotency)',
      table: 'core.action_invocations',
    },
    {
      columns: { select: ['action_invocation_id', 'event_type', 'outcome_code', 'outcome_stage'] },
      privileges: ['select', 'insert'],
      reason: 'Core actions/repository writes audit events and reads outcome columns for idempotent replay',
      table: 'core.audit_events',
    },
    {
      privileges: ['insert'],
      reason: 'Core reads/repository and actions/collector record data access evidence for commerce.assortment',
      table: 'core.data_access_events',
    },
    {
      privileges: ['insert'],
      reason: 'Core actions/events appends commerce.assortment domain events',
      table: 'core.domain_events',
    },
    {
      privileges: ['insert'],
      reason: 'Core actions/events enqueues commerce.assortment outbox messages',
      table: 'core.outbox_messages',
    },
  ],
};

/**
 * The Assortment worker login (`assortment_worker`): the migrator's release step builds Assortment's OntOS Search staff
 * units with it, under a session-set Tenant scope. It holds no table: it reads the Tenant's Assortment records only
 * through the paged staff search build routines and writes only Assortment's staff units through Core's staff routines,
 * which bind this login to `commerce.assortment`.
 */
export const ASSORTMENT_WORKER_DATABASE_GRANTS: DatabaseRoleGrants = {
  acceptedFindings: [],
  routines: [
    ...STRUCTURED_SEARCH_STAFF_ROUTINES,
    'assortment.staff_search_stable_rules(uuid,uuid,integer)',
    'assortment.staff_search_rule_revisions(uuid,uuid,integer)',
    'assortment.staff_search_applicability_bindings(uuid,uuid,integer)',
    'assortment.staff_search_closed_boundaries(uuid,uuid,integer)',
  ],
  schemas: ['assortment', 'core'],
  sequences: [],
  tables: [],
};
