import { Array as EffectArray, Order } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  BEARER_ASSERTION_ROLE_SETTINGS,
  DATABASE_IDENTITIES,
} from '../../packages/core-runtime/src/db/database-identities.ts';
import {
  DATABASE_ROLE_GRANT_MANIFEST,
  TRUST_ROUTINES,
  manifestEntryForRole,
} from '../postgres/database-role-manifest.mts';
import { SHARED_RUNTIME_REVOKED_SEQUENCES } from '../postgres/runtime-role-grants.mts';

const nodeFs = process.getBuiltinModule('node:fs');

const explicitEntries = DATABASE_ROLE_GRANT_MANIFEST.flatMap((entry) => (entry.kind === 'explicit' ? [entry] : []));
const schemaOf = (qualifiedName: string): string => qualifiedName.slice(0, qualifiedName.indexOf('.'));
const openSourceExecutionFenceSignature = 'trust.open_source_execution_fence(uuid,uuid)';
const openGatedSourceExecutionFenceSignature = 'trust.open_source_execution_fence(uuid,uuid,uuid,text,text)';
const sourceExecutionGateAdminSignatures = [
  'trust.register_source_execution_gated_action(text,text)',
  'trust.publish_source_execution_gate(uuid,uuid,text,uuid,uuid,text,text,boolean,boolean)',
];
const cancelSourceExecutionFenceSignature = 'trust.cancel_source_execution_fence(uuid,uuid)';
const lockSourceExecutionFenceSignature = 'trust.lock_source_execution_fence(uuid,uuid)';
const readSourceExecutionFenceSignature = 'trust.read_source_execution_fence(uuid,uuid)';
const registeredWorkloadDeliverySignature = 'trust.registered_workload_delivery_is_active(uuid,text,text,text,uuid)';
const lockAccessScopeFenceSignature = 'trust.lock_access_scope_fence(uuid,uuid)';
const sourceEffectOutcome = 'trust.source_effect_outcome(text,text,jsonb)';
const sharedRuntimeTrustRoutines = [
  sourceEffectOutcome,
  openSourceExecutionFenceSignature,
  openGatedSourceExecutionFenceSignature,
  cancelSourceExecutionFenceSignature,
  lockSourceExecutionFenceSignature,
  readSourceExecutionFenceSignature,
  registeredWorkloadDeliverySignature,
  lockAccessScopeFenceSignature,
];

it('reserves the Catalog source impact sequence for the owner fence', () => {
  expect(SHARED_RUNTIME_REVOKED_SEQUENCES).toEqual(['catalog.search_source_impacts_impact_seq_seq']);
});

it('records every owner-published read function the owner migrations grant to the shared runtime', () => {
  const entry = manifestEntryForRole('ontos_runtime');
  const schemaOwner = new Map([
    ['assortment', 'assortment'],
    ['catalog', 'catalog'],
    ['commerce_customer_context', 'commerce-customer-context'],
    ['commerce_market_catalog', 'commerce-market-catalog'],
    ['content', 'content'],
    ['storefront_registry', 'storefront-registry'],
  ]);
  const functions = entry?.kind === 'legacy_shared' ? (entry.ownerReadFunctions ?? []) : [];
  expect(functions.map(({ signature }) => signature.split('(')[0])).toEqual([
    'catalog.guest_search_fence',
    'catalog.guest_search_fence_v2',
    'catalog.public_category_hits',
    'content.published_page_hits',
    'content.published_page_hits',
    'assortment.decision_set_generation',
    'storefront_registry.registry_generation',
    'commerce_market_catalog.completeness_generation',
    'commerce_customer_context.guest_admission_generation',
  ]);
  for (const { security, signature } of functions) {
    const [schema = '', rest = ''] = signature.split('.');
    const [name = '', args = ''] = rest.split('(');
    const drizzle = new URL(`../../verticals/${schemaOwner.get(schema) ?? ''}/drizzle/`, import.meta.url);
    const sql = nodeFs
      .readdirSync(drizzle)
      .map((directory) => nodeFs.readFileSync(new URL(`${directory}/migration.sql`, drizzle), 'utf-8'))
      .join('\n');
    const definition = sql.split(`CREATE FUNCTION "${schema}"."${name}"(`)[1]?.split('$function$;')[0] ?? '';
    expect(definition, signature).toContain('STABLE');
    expect(definition, signature).toContain(security === 'definer' ? 'SECURITY DEFINER' : 'SECURITY INVOKER');
    expect(definition, signature).toMatch(/SET search_path = pg_catalog, (?:\w+, )?pg_temp\n/u);
    expect(sql, signature).toContain(
      `GRANT EXECUTE ON FUNCTION "${schema}"."${name}"(${args.replace(')', '').replaceAll(',', ', ')}) TO ontos_runtime;`,
    );
  }
});

it('keeps every shared runtime exception within its exact owner privileges', () => {
  const entry = manifestEntryForRole('ontos_runtime');
  expect(entry?.kind).toBe('legacy_shared');
  if (entry?.kind !== 'legacy_shared') {
    return;
  }
  expect(entry.tableGrantExceptions?.map(({ privileges, table }) => ({ privileges, table }))).toEqual([
    { privileges: ['select', 'insert'], table: 'core.access_write_provenance' },
    // An approval decides a proposal once; its frozen command and mandate are never rewritten.
    { privileges: ['select', 'insert', 'update'], table: 'core.access_proposals' },
    { privileges: ['select', 'insert'], table: 'core.access_frozen_commands' },
    { privileges: ['select', 'insert'], table: 'core.access_mandates' },
    { privileges: ['select', 'insert'], table: 'core.access_mandate_grants' },
    // Releases are published by the promotion step over the administrative identity; the runtime role only reads.
    { privileges: ['select'], table: 'core.access_catalog_snapshots' },
    { privileges: ['select'], table: 'core.access_catalog_entries' },
    { privileges: ['select'], table: 'core.access_catalog_field_paths' },
    { privileges: ['select'], table: 'catalog.product_inventory_epochs' },
    { privileges: ['select', 'insert', 'update', 'delete'], table: 'catalog.products' },
    { privileges: ['select', 'insert'], table: 'core.search_projection_invalidations' },
    { privileges: ['select', 'insert', 'update'], table: 'core.search_representation_sources' },
    { privileges: ['select', 'insert', 'update'], table: 'core.search_representations' },
    { privileges: [], table: 'core.source_execution_fences' },
    { privileges: [], table: 'core.source_execution_gate_actions' },
    { privileges: [], table: 'core.source_execution_gates' },
    {
      privileges: [],
      table: 'assortment.gateway_assertion_redemptions',
    },
    { privileges: [], table: 'assortment.guest_coverage_builds' },
    { privileges: [], table: 'assortment.guest_coverage_members' },
    { privileges: [], table: 'assortment.guest_coverage_pages' },
    { privileges: [], table: 'assortment.guest_coverage_seals' },
    {
      privileges: ['select', 'insert', 'delete'],
      table: 'commerce_search.gateway_assertion_redemptions',
    },
    {
      privileges: ['select', 'insert', 'update'],
      table: 'delivery.configurations',
    },
    {
      privileges: ['insert'],
      table: 'delivery.configuration_audit',
    },
    {
      privileges: ['select', 'insert', 'delete'],
      table: 'delivery.gateway_assertion_redemptions',
    },
    {
      privileges: ['select', 'insert'],
      table: 'delivery.health_observations',
    },
    {
      privileges: ['select', 'insert'],
      table: 'delivery.service_decisions',
    },
    {
      privileges: ['select', 'insert', 'delete'],
      table: 'inventory.gateway_assertion_redemptions',
    },
    {
      privileges: ['select', 'insert', 'delete'],
      table: 'privacy.gateway_assertion_redemptions',
    },
    {
      privileges: ['select', 'insert', 'delete'],
      table: 'tax.gateway_assertion_redemptions',
    },
    {
      privileges: ['select', 'insert'],
      table: 'symmy_integration.job_effects',
    },
    { privileges: ['select', 'insert'], table: 'promotion.policy_changes' },
    { privileges: ['select', 'insert', 'update'], table: 'promotion.tenant_generations' },
    { privileges: ['select', 'insert', 'update'], table: 'promotion.promotion_drafts' },
    { privileges: ['select', 'insert', 'update'], table: 'promotion.selection_policies' },
    { privileges: ['select', 'insert', 'update'], table: 'promotion.basis_policies' },
    { privileges: ['select', 'insert'], table: 'promotion.published_promotions' },
    { privileges: ['select', 'insert'], table: 'promotion.lifecycle_facts' },
    { privileges: ['select', 'insert'], table: 'promotion.vouchers' },
    { privileges: ['select', 'insert'], table: 'promotion.voucher_disable_facts' },
    { privileges: ['select', 'insert'], table: 'promotion.issued_proofs' },
    { privileges: ['select', 'insert', 'delete'], table: 'promotion.gateway_assertion_redemptions' },
    { privileges: ['select', 'insert', 'update', 'delete'], table: 'promotion.purchase_candidate_admissions' },
    { privileges: ['select', 'insert', 'update', 'delete'], table: 'promotion.voucher_choice_confirmations' },
    {
      privileges: ['select', 'insert', 'update'],
      table: 'commerce_market_catalog.market_retirement_admissions',
    },
    {
      privileges: ['select', 'insert', 'delete'],
      table: 'symmy_integration.gateway_assertion_redemptions',
    },
    {
      privileges: ['select', 'insert'],
      table: 'symmy_integration.import_jobs',
    },
    {
      privileges: ['select'],
      table: 'symmy_integration.job_routes',
    },
    { privileges: ['select', 'insert'], table: 'catalog.discovery_field_grant_revisions' },
    { privileges: ['select', 'insert'], table: 'catalog.discovery_localized_label_revisions' },
    { privileges: ['select', 'insert'], table: 'catalog.discovery_unit_binding_revisions' },
    { privileges: ['select', 'insert', 'update'], table: 'catalog.discovery_field_grants' },
    { privileges: ['select', 'insert', 'update'], table: 'catalog.discovery_localized_labels' },
    { privileges: ['select', 'insert', 'update'], table: 'catalog.discovery_unit_bindings' },
    { privileges: ['select'], table: 'catalog.search_source_epochs' },
    { privileges: ['select'], table: 'catalog.search_source_impacts' },
    { privileges: ['select'], table: 'catalog.publication_source_epochs' },
    // Catalog's standard symbol facts change only by migration; the runtime reads them.
    { privileges: ['select'], table: 'catalog.standard_symbol_conversions' },
    { privileges: ['select', 'insert'], table: 'commerce_search.configuration_activations' },
    { privileges: ['select', 'insert', 'update'], table: 'commerce_search.configuration_heads' },
    { privileges: ['select', 'insert'], table: 'commerce_search.configuration_revisions' },
    { privileges: ['select', 'insert'], table: 'commerce_search.configuration_sections' },
    { privileges: ['select', 'insert'], table: 'commerce_search.configuration_validations' },
    { privileges: ['select', 'insert'], table: 'commerce_search.lexicon_rule_retirements' },
    { privileges: ['select'], table: 'commerce_search.discovery_slices' },
    { privileges: ['select'], table: 'commerce_search.projection_runners' },
    { privileges: ['select'], table: 'commerce_search.slice_lanes' },
    { privileges: ['select'], table: 'commerce_search.slice_run_pages' },
    { privileges: ['select'], table: 'commerce_search.slice_runs' },
  ]);
  expect(
    entry.tableGrantExceptions?.find(({ table }) => table === 'core.search_representation_sources')?.columns,
  ).toEqual({ update: ['admission', 'fence', 'snapshot'] });
  expect(entry.tableGrantExceptions?.find(({ table }) => table === 'core.search_representations')?.columns).toEqual({
    update: ['snapshot', 'status'],
  });
  for (const exception of entry.tableGrantExceptions ?? []) {
    expect(exception.reason.trim()).not.toBe('');
  }
  for (const explicit of explicitEntries) {
    expect('tableGrantExceptions' in explicit).toBe(false);
  }
});

it('gives every database identity exactly one grant manifest entry', () => {
  expect(DATABASE_ROLE_GRANT_MANIFEST).toHaveLength(DATABASE_IDENTITIES.length);
  for (const identity of DATABASE_IDENTITIES) {
    expect(DATABASE_ROLE_GRANT_MANIFEST.filter((entry) => entry.identity.role === identity.role)).toHaveLength(1);
    expect(manifestEntryForRole(identity.role)?.identity).toBe(identity);
  }
  expect(manifestEntryForRole('ontos_admin')).toBeUndefined();
});

it('names explicit tables once each as schema.table inside the granted schemas', () => {
  expect(explicitEntries.length).toBeGreaterThan(0);
  for (const { grants, identity } of explicitEntries) {
    const tables = grants.tables.map(({ table }) => table);
    for (const table of tables) {
      expect(table, `${identity.role} table ${table}`).toMatch(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/u);
      expect(grants.schemas, `${identity.role} schema for ${table}`).toContain(schemaOf(table));
    }
    expect(new Set(tables).size, `${identity.role} duplicate tables`).toBe(tables.length);
    for (const { sequence } of grants.sequences) {
      expect(sequence, `${identity.role} sequence ${sequence}`).toMatch(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/u);
      expect(grants.schemas, `${identity.role} schema for ${sequence}`).toContain(schemaOf(sequence));
    }
  }
});

it('restricts column grants to privileges the table grant already names', () => {
  for (const { grants, identity } of explicitEntries) {
    for (const { columns, privileges, table } of grants.tables) {
      for (const [privilege, names] of Object.entries(columns ?? {})) {
        expect(privileges, `${identity.role} ${table} column privilege ${privilege}`).toContain(privilege);
        expect(names?.length ?? 0, `${identity.role} ${table} ${privilege} columns`).toBeGreaterThan(0);
      }
    }
  }
});

it('grants trust routines only to their executors and owner routines only inside granted schemas', () => {
  for (const { grants, identity } of explicitEntries) {
    for (const signature of grants.routines) {
      expect(signature, `${identity.role} routine ${signature}`).toMatch(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*\(.*\)$/u);
      const routine = TRUST_ROUTINES.find((candidate) => candidate.signature === signature);
      if (schemaOf(signature) === 'trust') {
        expect(routine, `${identity.role} trust routine ${signature}`).toBeDefined();
        expect(routine?.executableBy, `${identity.role} executes ${signature}`).toContain(identity.role);
      } else {
        expect(grants.schemas, `${identity.role} schema for ${signature}`).toContain(schemaOf(signature));
      }
    }
    expect(new Set(grants.routines).size, `${identity.role} duplicate routines`).toBe(grants.routines.length);
  }
  for (const routine of TRUST_ROUTINES) {
    for (const role of routine.executableBy) {
      const entry = manifestEntryForRole(role);
      expect(entry, `${role} executes ${routine.signature}`).toBeDefined();
      if (entry?.kind === 'explicit') {
        expect(entry.grants.routines).toContain(routine.signature);
      } else {
        // The legacy shared role holds no routine list, so pin its trust surface here.
        expect(role).toBe('ontos_runtime');
        expect(sharedRuntimeTrustRoutines, `${role} executes ${routine.signature}`).toContain(routine.signature);
      }
    }
  }
});

it('derives trust routine executors from the identity flags', () => {
  const registrars = EffectArray.sort(
    DATABASE_IDENTITIES.filter(({ registersGatewayScopeGrants }) => registersGatewayScopeGrants).map(
      ({ role }) => role,
    ),
    Order.String,
  );
  const gatewayGrantRoles = EffectArray.sort(
    DATABASE_IDENTITIES.filter(({ scopeAuthority }) => scopeAuthority === 'gateway_grant').map(({ role }) => role),
    Order.String,
  );
  const actionRunners = EffectArray.sort(
    DATABASE_IDENTITIES.filter(({ runsActions }) => runsActions).map(({ role }) => role),
    Order.String,
  );
  for (const routine of TRUST_ROUTINES) {
    const executors = EffectArray.sort(routine.executableBy, Order.String);
    if (routine.signature.startsWith('trust.register_gateway_scope_grant(')) {
      expect(executors).toEqual(registrars);
      expect(routine.securityDefiner).toBe(true);
    } else if (
      routine.signature === lockAccessScopeFenceSignature ||
      routine.signature === lockSourceExecutionFenceSignature ||
      routine.signature === readSourceExecutionFenceSignature
    ) {
      expect(executors).toEqual(actionRunners);
      expect(executors).toEqual(['assortment_runtime', 'ontos_runtime', 'party_registry_runtime']);
      expect(routine.securityDefiner).toBe(true);
    } else if (
      routine.signature === openSourceExecutionFenceSignature ||
      routine.signature === openGatedSourceExecutionFenceSignature ||
      routine.signature === cancelSourceExecutionFenceSignature
    ) {
      expect(executors, routine.signature).toEqual(['ontos_runtime']);
      expect(routine.securityDefiner).toBe(true);
    } else if (routine.signature === sourceEffectOutcome) {
      expect(executors).toEqual(['ontos_runtime']);
      expect(routine.securityDefiner).toBe(false);
    } else if (sourceExecutionGateAdminSignatures.includes(routine.signature)) {
      expect(executors, routine.signature).toEqual([]);
      expect(routine.securityDefiner).toBe(true);
    } else if (routine.signature === registeredWorkloadDeliverySignature) {
      expect(executors).toEqual(EffectArray.sort(['ontos_runtime', ...gatewayGrantRoles], Order.String));
      expect(executors).toEqual(['assortment_runtime', 'ontos_runtime', 'party_registry_runtime']);
      expect(routine.securityDefiner).toBe(true);
    } else if (routine.securityDefiner) {
      expect(executors, routine.signature).toEqual(gatewayGrantRoles);
    } else {
      expect(executors, routine.signature).toEqual([]);
    }
  }
  expect(TRUST_ROUTINES.map(({ signature }) => signature)).toEqual([
    openSourceExecutionFenceSignature,
    openGatedSourceExecutionFenceSignature,
    ...sourceExecutionGateAdminSignatures,
    cancelSourceExecutionFenceSignature,
    lockSourceExecutionFenceSignature,
    readSourceExecutionFenceSignature,
    registeredWorkloadDeliverySignature,
    'trust.register_gateway_scope_grant(text,text,uuid,uuid,uuid,uuid,timestamptz)',
    'trust.establish_gateway_scope(text)',
    'trust.current_tenant_id()',
    'trust.current_legal_entity_id()',
    lockAccessScopeFenceSignature,
    sourceEffectOutcome,
    'trust.source_effect_commitment(text,jsonb)',
    'trust.hold_admitted_source_effect(uuid,uuid,uuid,text,text,jsonb)',
    'trust.verified_scope()',
    'trust.scope_payload(xid8,timestamptz,uuid,uuid)',
    'trust.scope_mac(text)',
  ]);
  expect(new Set(TRUST_ROUTINES.map(({ signature }) => signature)).size).toBe(TRUST_ROUTINES.length);
});

it('never accepts findings for all objects on an explicit identity', () => {
  for (const { grants, identity } of explicitEntries) {
    for (const finding of grants.acceptedFindings) {
      expect(finding.objects, `${identity.role} ${finding.code}`).not.toBe('all');
      expect(Array.isArray(finding.objects) && finding.objects.length > 0).toBe(true);
      expect(finding.reason.trim()).not.toBe('');
    }
  }
});

it('pins no JIT on every login and the bearer-assertion logging settings exactly where bearer assertions are handled', () => {
  for (const entry of DATABASE_ROLE_GRANT_MANIFEST) {
    expect(entry.roleSettings, entry.identity.role).toEqual(
      entry.identity.handlesBearerAssertions ? ['jit=off', ...BEARER_ASSERTION_ROLE_SETTINGS] : ['jit=off'],
    );
    expect(entry.databaseTemporary, entry.identity.role).toBe(entry.kind === 'legacy_shared');
  }
});

it('enrolls Assortment without giving the shared login owner data or giving the request login broad writes', () => {
  const request = manifestEntryForRole('assortment_runtime');
  expect(request?.kind).toBe('explicit');
  if (request?.kind !== 'explicit') {
    throw new Error('Assortment must have an explicit grant manifest');
  }
  expect(request.identity.gatewayScopeAudiences).toEqual(['assortment']);
  const ownerTables = request.grants.tables.filter(({ table }) => table.startsWith('assortment.assortment_'));
  expect(
    EffectArray.sort(
      ownerTables.filter(({ privileges }) => privileges.includes('insert')).map(({ table }) => table),
      Order.String,
    ),
  ).toEqual([
    'assortment.assortment_applicability_binding_end_facts',
    'assortment.assortment_applicability_bindings',
    'assortment.assortment_decision_evidence',
    'assortment.assortment_purchase_admissions',
    'assortment.assortment_purchase_evidence_bindings',
    'assortment.assortment_rule_revisions',
    'assortment.assortment_stable_rules',
  ]);
  expect(ownerTables.filter(({ privileges }) => privileges.includes('delete'))).toEqual([]);
  expect(
    ownerTables
      .filter(({ privileges }) => privileges.includes('update'))
      .map(({ columns, table }) => ({ columns, table })),
  ).toEqual([
    { columns: { update: ['expires_at'] }, table: 'assortment.assortment_purchase_admissions' },
    { columns: { update: ['applicability_binding_id'] }, table: 'assortment.assortment_applicability_bindings' },
    { columns: { update: ['stable_rule_id'] }, table: 'assortment.assortment_stable_rules' },
  ]);
  expect(
    EffectArray.sort(
      request.grants.tables
        .filter(({ table }) => table.startsWith('assortment.guest_coverage_'))
        .map(({ privileges, table }) => ({ privileges, table })),
      Order.mapInput(Order.String, ({ table }: { readonly table: string }) => table),
    ),
  ).toEqual([
    { privileges: ['select', 'insert'], table: 'assortment.guest_coverage_builds' },
    { privileges: ['select', 'insert'], table: 'assortment.guest_coverage_members' },
    { privileges: ['select', 'insert'], table: 'assortment.guest_coverage_pages' },
    { privileges: ['select', 'insert'], table: 'assortment.guest_coverage_seals' },
  ]);
  expect(request.grants.tables.find(({ table }) => table === 'core.action_invocations')).toMatchObject({
    columns: { update: ['status', 'completed_at', 'committed_reply_json'] },
    privileges: ['select', 'insert', 'update'],
  });
});
