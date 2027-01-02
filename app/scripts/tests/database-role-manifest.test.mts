import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR } from '@app/party-registry-identity-contracts';
import { APP_DATABASE_IDENTITY_ENROLLMENT, DATABASE_IDENTITIES } from '../../database/identity-enrollment.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Array as EffectArray, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parseSync } from 'oxc-parser';

import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../apps/shell-super-app/api/database-identity-enrollment.ts';
import {
  BEARER_ASSERTION_ROLE_SETTINGS,
  SHARED_RUNTIME_IDENTITY,
} from '../../packages/core-runtime/src/db/database-identities.ts';
import {
  DATABASE_ROLE_GRANT_MANIFEST,
  DatabaseRoleGrantManifestConfigurationError,
  TRUST_ROUTINES,
  defineDatabaseRoleGrantManifest,
  manifestEntryForRole,
} from '../postgres/database-role-manifest.mts';
import { SHARED_RUNTIME_REVOKED_SEQUENCES } from '../postgres/runtime-role-grants.mts';

const explicitEntries = DATABASE_ROLE_GRANT_MANIFEST.flatMap((entry) => (entry.kind === 'explicit' ? [entry] : []));
const FIXTURE_OWNER_MODULE_KEY = 'fixture.owner';
const schemaOf = (qualifiedName: string): string => qualifiedName.slice(0, qualifiedName.indexOf('.'));
const rolesWhere = (matches: (identity: (typeof DATABASE_IDENTITIES)[number]) => boolean): readonly string[] =>
  EffectArray.sort(
    DATABASE_IDENTITIES.filter(matches).map(({ role }) => role),
    Order.String,
  );

it('lets the Party request identity verify native registered executor identity without reading personal fields', () => {
  const entry = manifestEntryForRole('party_registry_runtime');
  expect(entry?.kind).toBe('explicit');
  if (entry?.kind !== 'explicit') {
    return;
  }
  const grants = entry.grants.tables.filter(({ table }) => table === 'core.principals');
  const readable = new Set(grants.flatMap((grant) => grant.columns?.select ?? []));
  for (const column of ['tenant_id', 'principal_id', 'kind', 'status', 'platform_role']) {
    expect(readable.has(column), `registeredGatewayExecutorEligibility reads ${column}`).toBe(true);
  }
  for (const grant of grants) {
    expect(grant.privileges).toEqual(['select']);
    expect(grant.columns?.select).toBeDefined();
  }
  expect(readable.has('display_name')).toBe(false);
});

it('keeps Shell runtime composition inside its declaration root and uses package contracts for other owners', () => {
  const shellRoot = fileURLToPath(new URL('../../apps/shell-super-app/', import.meta.url));
  const entry = path.join(shellRoot, 'api/index.ts');
  const imports = parseSync(entry, readFileSync(entry, 'utf-8')).module.staticImports;
  for (const statement of imports) {
    const specifier = statement.moduleRequest.value;
    if (specifier.startsWith('.')) {
      expect(path.relative(shellRoot, path.resolve(path.dirname(entry), specifier)), specifier).not.toMatch(
        /^\.\.(?:\/|$)/u,
      );
    }
  }
});

it('reserves the Catalog source impact sequence for the owner fence', () => {
  expect(SHARED_RUNTIME_REVOKED_SEQUENCES).toEqual(['catalog.search_source_impacts_impact_seq_seq']);
});

it('records the shared runtime owner read functions', () => {
  const entry = manifestEntryForRole('ontos_runtime');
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
});

it('keeps every shared runtime exception within its exact owner privileges', () => {
  const entry = manifestEntryForRole('ontos_runtime');
  expect(entry?.kind).toBe('legacy_shared');
  if (entry?.kind !== 'legacy_shared') {
    return;
  }
  const actionInvocationsTable = 'core.action_invocations';
  expect(entry.tableGrantExceptions?.map(({ privileges, table }) => ({ privileges, table }))).toEqual([
    { privileges: ['insert'], table: 'auth.staff_security_events' },
    { privileges: [], table: 'auth.security_alerts' },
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
    { privileges: ['select', 'insert', 'update'], table: actionInvocationsTable },
    { privileges: ['select', 'insert'], table: 'core.audit_events' },
    { privileges: ['select', 'insert'], table: 'core.data_access_events' },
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
      privileges: ['select'],
      table: 'privacy.demo_source_processing_policies',
    },
    {
      privileges: ['select', 'insert', 'delete'],
      table: 'tax.gateway_assertion_redemptions',
    },
    {
      privileges: ['select', 'insert'],
      table: 'symmy_integration.job_effects',
    },
    { privileges: ['select'], table: 'demo_merchandise.tax_classification_live' },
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
      privileges: ['select', 'insert', 'update'],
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
  expect(entry.tableGrantExceptions?.find(({ table }) => table === actionInvocationsTable)?.columns).toEqual({
    update: ['committed_reply_json', 'completed_at', 'status'],
  });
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

it('keeps the Shell gateway identity graph equal to the application migration enrollment', () => {
  expect(SHELL_DATABASE_IDENTITY_ENROLLMENT).toEqual(APP_DATABASE_IDENTITY_ENROLLMENT);
});

it('gives every database identity exactly one grant manifest entry', () => {
  expect(DATABASE_ROLE_GRANT_MANIFEST).toHaveLength(DATABASE_IDENTITIES.length);
  for (const identity of DATABASE_IDENTITIES) {
    expect(DATABASE_ROLE_GRANT_MANIFEST.filter((entry) => entry.identity.role === identity.role)).toHaveLength(1);
    expect(manifestEntryForRole(identity.role)?.identity).toBe(identity);
  }
  expect(manifestEntryForRole('ontos_admin')).toBeUndefined();
});

it('rejects an enrolled owner without explicit application grant descriptors', () => {
  const enrollment = defineDatabaseIdentityEnrollment([
    PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR,
    {
      moduleKey: FIXTURE_OWNER_MODULE_KEY,
      policyPrefix: 'fixture_owner',
      request: {
        ...PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR.request,
        cloudflareHyperdrive: null,
        gatewayScopeAudiences: ['fixture-owner'],
        id: 'fixture_request',
        ownerModuleKey: FIXTURE_OWNER_MODULE_KEY,
        role: 'fixture_runtime',
        urlKey: 'FIXTURE_DATABASE_URL',
      },
      schemas: ['fixture_owner'],
      worker: {
        ...PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR.worker,
        id: 'fixture_worker',
        ownerModuleKey: FIXTURE_OWNER_MODULE_KEY,
        role: 'fixture_worker',
        urlKey: 'FIXTURE_WORKER_DATABASE_URL',
      },
    },
  ]);
  const entries = DATABASE_ROLE_GRANT_MANIFEST.map((entry) =>
    entry.kind === 'legacy_shared'
      ? { ...entry, revokedSchemas: enrollment.owners.flatMap(({ schemas }) => schemas) }
      : entry,
  );
  expect(() => defineDatabaseRoleGrantManifest(enrollment, entries)).toThrow(
    DatabaseRoleGrantManifestConfigurationError,
  );
});

it('rejects duplicate or missing grant descriptors instead of publishing a partial catalog', () => {
  expect(() => defineDatabaseRoleGrantManifest(APP_DATABASE_IDENTITY_ENROLLMENT, [])).toThrow(
    DatabaseRoleGrantManifestConfigurationError,
  );
  expect(() =>
    defineDatabaseRoleGrantManifest(APP_DATABASE_IDENTITY_ENROLLMENT, [
      ...DATABASE_ROLE_GRANT_MANIFEST,
      ...DATABASE_ROLE_GRANT_MANIFEST,
    ]),
  ).toThrow(DatabaseRoleGrantManifestConfigurationError);
});

it('rejects grant identities whose roles or authority facts differ from application enrollment', () => {
  for (const replacement of [
    { role: 'unregistered_runtime' },
    { id: 'unregistered_request' },
    { ownerModuleKey: FIXTURE_OWNER_MODULE_KEY },
    { urlKey: 'UNREGISTERED_DATABASE_URL' },
    { scopeAuthority: 'session_setting' as const },
  ]) {
    const entries = DATABASE_ROLE_GRANT_MANIFEST.map((entry) =>
      entry.identity.id === PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR.request.id
        ? { ...entry, identity: { ...entry.identity, ...replacement } }
        : entry,
    );
    expect(() => defineDatabaseRoleGrantManifest(APP_DATABASE_IDENTITY_ENROLLMENT, entries)).toThrow(
      DatabaseRoleGrantManifestConfigurationError,
    );
  }
});

it('rejects schemas outside the enrolled owner mapping', () => {
  const entries = DATABASE_ROLE_GRANT_MANIFEST.map((entry) =>
    entry.kind === 'explicit' && entry.identity.id === PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR.request.id
      ? { ...entry, grants: { ...entry.grants, schemas: [...entry.grants.schemas, 'foreign_owner'] } }
      : entry,
  );
  expect(() => defineDatabaseRoleGrantManifest(APP_DATABASE_IDENTITY_ENROLLMENT, entries)).toThrow(
    DatabaseRoleGrantManifestConfigurationError,
  );
});

it('rejects table, sequence, and routine grants without their declared schema usage', () => {
  for (const grants of [
    { tables: [{ privileges: ['select'] as const, reason: 'invalid fixture', table: 'contacts.unmapped' }] },
    {
      sequences: [{ privileges: ['usage'] as const, reason: 'invalid fixture', sequence: 'contacts.unmapped' }],
    },
    { routines: ['contacts.unmapped()'] },
  ]) {
    const entries = DATABASE_ROLE_GRANT_MANIFEST.map((entry) =>
      entry.kind === 'explicit' && entry.identity.id === PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR.worker.id
        ? { ...entry, grants: { ...entry.grants, ...grants } }
        : entry,
    );
    expect(() => defineDatabaseRoleGrantManifest(APP_DATABASE_IDENTITY_ENROLLMENT, entries)).toThrow(
      DatabaseRoleGrantManifestConfigurationError,
    );
  }
});

it('rejects undeclared trust executors and missing enrolled trust routines', () => {
  for (const routines of [[], ['trust.register_gateway_scope_grant(text,text,uuid,uuid,uuid,uuid,timestamptz)']]) {
    const entries = DATABASE_ROLE_GRANT_MANIFEST.map((entry) =>
      entry.kind === 'explicit' && entry.identity.id === PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR.request.id
        ? { ...entry, grants: { ...entry.grants, routines } }
        : entry,
    );
    expect(() => defineDatabaseRoleGrantManifest(APP_DATABASE_IDENTITY_ENROLLMENT, entries)).toThrow(
      DatabaseRoleGrantManifestConfigurationError,
    );
  }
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
      if (entry?.kind === 'explicit') {
        expect(entry.grants.routines, `${role} executes ${routine.signature}`).toContain(routine.signature);
        continue;
      }
      // Only the legacy shared runtime executes a trust routine without a declared routine grant, and its
      // broad pre-pilot authority is recorded as an accepted finding rather than left unaccounted for.
      expect(entry?.kind, `${role} executes ${routine.signature}`).toBe('legacy_shared');
      expect(role, `${role} executes ${routine.signature}`).toBe(SHARED_RUNTIME_IDENTITY.role);
      if (entry?.kind === 'legacy_shared') {
        expect(entry.acceptedFindings, `${role} executes ${routine.signature}`).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: 'runtime_role_can_execute_security_definer', objects: 'all' }),
          ]),
        );
      }
    }
  }
});

it('derives trust routine executors from the identity flags', () => {
  const registrars = rolesWhere(({ registersGatewayScopeGrants }) => registersGatewayScopeGrants);
  const gatewayGrantRoles = rolesWhere(({ scopeAuthority }) => scopeAuthority === 'gateway_grant');
  const actionRunners = rolesWhere(({ runsActions }) => runsActions);
  const sourceEffectRoutines = [
    'trust.source_effect_outcome(text,text,jsonb)',
    'trust.source_effect_commitment(text,jsonb)',
    'trust.hold_admitted_source_effect(uuid,uuid,uuid,text,text,jsonb)',
  ];
  const readOnlyHelpers = [
    'trust.verified_scope()',
    'trust.scope_payload(xid8,timestamptz,uuid,uuid)',
    'trust.scope_mac(text)',
  ];
  // Each routine names exactly the flag that admits it: the registrar, the gateway-scoped requests, the action
  // runners that fence a scope, and the read-only helpers no runtime executes.
  const expectedExecutors = new Map<string, readonly string[]>([
    ['trust.register_gateway_scope_grant(text,text,uuid,uuid,uuid,uuid,timestamptz)', registrars],
    ['trust.establish_gateway_scope(text)', gatewayGrantRoles],
    ['trust.current_tenant_id()', gatewayGrantRoles],
    ['trust.current_legal_entity_id()', gatewayGrantRoles],
    ['trust.auth_binding_issuing_legal_entity(uuid,uuid)', gatewayGrantRoles],
    ['trust.lock_access_scope_fence(uuid,uuid)', actionRunners],
    // The neutral source execution fence: the shared runtime opens and cancels it, Action runners lock and read it,
    // and only the migration owner administers its gates.
    ['trust.open_source_execution_fence(uuid,uuid)', [SHARED_RUNTIME_IDENTITY.role]],
    ['trust.open_source_execution_fence(uuid,uuid,uuid,text,text)', [SHARED_RUNTIME_IDENTITY.role]],
    ['trust.register_source_execution_gated_action(text,text)', []],
    ['trust.publish_source_execution_gate(uuid,uuid,text,uuid,uuid,text,text,boolean,boolean)', []],
    ['trust.cancel_source_execution_fence(uuid,uuid)', [SHARED_RUNTIME_IDENTITY.role]],
    ['trust.lock_source_execution_fence(uuid,uuid)', actionRunners],
    ['trust.read_source_execution_fence(uuid,uuid)', actionRunners],
    [
      'trust.registered_workload_delivery_is_active(uuid,text,text,text,uuid)',
      EffectArray.sort([SHARED_RUNTIME_IDENTITY.role, ...gatewayGrantRoles], Order.String),
    ],
    // Source effects run with their caller's rights: only the shared runtime records an outcome, and no runtime executes
    // the commitment or the admitted hold directly.
    ['trust.source_effect_outcome(text,text,jsonb)', [SHARED_RUNTIME_IDENTITY.role]],
    ['trust.source_effect_commitment(text,jsonb)', []],
    ['trust.hold_admitted_source_effect(uuid,uuid,uuid,text,text,jsonb)', []],
    ...readOnlyHelpers.map((signature): readonly [string, readonly string[]] => [signature, []]),
  ]);
  const invokerRoutines = new Set([...sourceEffectRoutines, ...readOnlyHelpers]);
  for (const routine of TRUST_ROUTINES) {
    const expected = expectedExecutors.get(routine.signature);
    expect(expected, routine.signature).toBeDefined();
    expect(EffectArray.sort(routine.executableBy, Order.String), routine.signature).toEqual(expected);
    expect(routine.securityDefiner, routine.signature).toBe(!invokerRoutines.has(routine.signature));
  }
  expect(TRUST_ROUTINES).toHaveLength(expectedExecutors.size);
  expect(new Set(TRUST_ROUTINES.map(({ signature }) => signature))).toEqual(new Set(expectedExecutors.keys()));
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

const MigrationSnapshotIdSchema = Schema.String.pipe(Schema.brand('MigrationSnapshotId'));
const snapshotSchema = Schema.Struct({
  ddl: Schema.Array(
    Schema.Struct({
      entityType: Schema.String,
      name: Schema.optionalKey(Schema.String),
      schema: Schema.optionalKey(Schema.String),
      table: Schema.optionalKey(Schema.String),
    }),
  ),
  id: MigrationSnapshotIdSchema,
  prevIds: Schema.Array(MigrationSnapshotIdSchema),
});
const readSnapshot = (root: string, folder: string) =>
  Schema.decodeUnknownSync(snapshotSchema)(
    JSON.parse(readFileSync(new URL(`../../${root}/${folder}/snapshot.json`, import.meta.url), 'utf-8')),
  );

for (const [root, history] of [
  [
    'packages/core-runtime/drizzle',
    [
      '20261023213100_person-invitation-email',
      '20261024090000_trusted-gateway-scope',
      '20261024090100_dedicated-identity-core-policies',
      '20261024090200_legal-entity-scope',
      '20261024223832_gateway-identity-attestation',
    ],
  ],
  [
    'verticals/party-registry/drizzle',
    ['20260914161805_marvelous_spirit', '20261024090300_party-gateway-scope-rls', '20261024090400_legal-entity-scope'],
  ],
  [
    'verticals/party-registry/drizzle-contacts',
    ['20260905112323_furry_dormammu', '20261024090301_contacts-gateway-scope-rls'],
  ],
] as const) {
  it(`appends hardening to the complete DEMO ${root} history without dropping existing entities`, () => {
    const snapshots = history.map((folder) => readSnapshot(root, folder));
    const priorIds = new Set<string>();
    for (const [index, snapshot] of snapshots.entries()) {
      expect(priorIds.has(snapshot.id)).toBe(false);
      priorIds.add(snapshot.id);
      const previous = snapshots[index - 1];
      if (previous !== undefined) {
        expect(snapshot.prevIds).toEqual([previous.id]);
        expect(snapshot.ddl).toEqual(expect.arrayContaining([...previous.ddl]));
      }
    }
  });
}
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
