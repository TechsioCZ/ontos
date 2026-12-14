// @effect-diagnostics nodeBuiltinImport:off -- Contract test reads checked-in generated SQL; expires: 2027-03-31.
import { ASSORTMENT_REQUEST_IDENTITY, SHARED_RUNTIME_IDENTITY } from '@app/core-runtime';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';
import { Array as EffectArray, Order } from 'effect';
import { readdirSync, readFileSync } from 'node:fs';
import {
  ASSORTMENT_SCHEMA_NAME,
  ASSORTMENT_TABLE_INVENTORY,
  ASSORTMENT_TABLES,
  DECISION_SET_FENCE_SOURCE_TABLES,
  admissionSetEntries,
  admissionSets,
  closedBoundaries,
  collectionRevisions,
  commitmentConfirmations,
  decisionEvidence,
  decisionSetFences,
  gatewayAssertionRedemptions,
  ruleRevisions,
  stableRules,
} from '../../src/database/schema.ts';

const migrationRoot = new URL('../../drizzle/', import.meta.url);
const migrations = () =>
  EffectArray.sort(readdirSync(migrationRoot), Order.String)
    .map((folder) => readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8').replaceAll('\r\n', '\n'))
    .join('\n');

const requestCommandsFor = (tableName: string): readonly string[] => {
  if (tableName === 'assortment_decision_set_fences' || tableName === 'assortment_guest_browse_contexts') {
    return [];
  }
  return tableName === 'assortment_stable_rules' ? ['select', 'insert', 'update'] : ['select', 'insert'];
};

it('owns the Assortment policy catalog and scopes every business table with RLS', () => {
  const names = EffectArray.sort(
    ASSORTMENT_TABLES.map((table) => {
      const config = getTableConfig(table);
      return `${config.schema}.${config.name}`;
    }),
    Order.String,
  );
  expect(ASSORTMENT_SCHEMA_NAME).toBe('assortment');
  expect(names).toEqual(
    EffectArray.sort(
      ASSORTMENT_TABLE_INVENTORY.map((name) => `assortment.${name}`),
      Order.String,
    ),
  );
  for (const table of ASSORTMENT_TABLES) {
    if (getTableConfig(table).name === 'gateway_assertion_redemptions') {
      continue;
    }
    const config = getTableConfig(table);
    expect(config.enableRLS, `${config.name} enables RLS`).toBe(true);
    expect(config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
    const isTenantOwned =
      config.name.startsWith('assortment_stable_rules') ||
      config.name.startsWith('assortment_rule_') ||
      config.name === 'assortment_decision_set_fences';
    expect(config.columns.some(({ name, notNull }) => name === 'legal_entity_id' && notNull)).toBe(!isTenantOwned);
    const regularPolicies = config.policies.filter((policy) => !policy.name.endsWith('_c14_fixture_insert'));
    const sharedCommands =
      config.name === 'assortment_decision_set_fences'
        ? ['select', 'insert', 'update', 'delete', 'all']
        : ['select', 'insert', 'update', 'delete'];
    const requestCommands = requestCommandsFor(config.name);
    expect(regularPolicies.map((policy) => policy.for)).toEqual([...sharedCommands, ...requestCommands]);
    expect(regularPolicies.map((policy) => policy.to)).toEqual([
      ...sharedCommands.map((command) => (command === 'all' ? 'public' : SHARED_RUNTIME_IDENTITY.role)),
      ...requestCommands.map(() => ASSORTMENT_REQUEST_IDENTITY.role),
    ]);
  }
});

it('permits only the scoped internal fixture routine to insert its policy records', () => {
  const targets = ASSORTMENT_TABLES.flatMap((table) => {
    const config = getTableConfig(table);
    return config.policies
      .filter((policy) => policy.name.endsWith('_c14_fixture_insert'))
      .map((policy) => ({ command: policy.for, table: config.name }));
  });
  expect(targets).toEqual([
    { command: 'insert', table: 'assortment_stable_rules' },
    { command: 'insert', table: 'assortment_rule_revisions' },
    { command: 'insert', table: 'assortment_applicability_bindings' },
  ]);
  const sql = migrations();
  expect(sql).toContain("source.action_key = 'integration.symmy.admit-symmy-job'");
  expect(sql).toContain('SET search_path = pg_catalog, assortment, pg_temp');
  expect(sql).toContain('GRANT EXECUTE ON FUNCTION "assortment"."import_c14_rule_fixture"');
  expect(sql).not.toMatch(
    /GRANT (?:SELECT|INSERT|UPDATE|DELETE).*ON TABLE "assortment"\."assortment_(?:stable_rules|rule_revisions|applicability_bindings)"/u,
  );
});

it('records gateway replay identities separately from tenant policy data', () => {
  const redemption = getTableConfig(gatewayAssertionRedemptions);
  expect(redemption.enableRLS).toBe(false);
  expect(redemption.columns.map(({ name }) => name)).toEqual([
    'audience',
    'expires_at',
    'issuer',
    'jti',
    'redeemed_at',
  ]);
  expect(redemption.uniqueConstraints.map(({ columns }) => columns.map(({ name }) => name))).toEqual([
    ['issuer', 'audience', 'jti'],
  ]);
  const sql = migrations();
  expect(sql).toContain('REVOKE ALL ON TABLE "assortment"."gateway_assertion_redemptions" FROM PUBLIC, ontos_runtime');
  expect(sql).toContain(
    'GRANT SELECT, INSERT, DELETE ON TABLE "assortment"."gateway_assertion_redemptions" TO ontos_runtime',
  );
});

it('models immutable lifecycle facts and collection provenance', () => {
  expect(getTableConfig(closedBoundaries).columns.some(({ name }) => name === 'effective_from')).toBe(true);
  expect(getTableConfig(admissionSets).columns.some(({ name }) => name === 'collection_revision_id')).toBe(true);
  expect(getTableConfig(admissionSets).columns.some(({ name }) => name === 'closed_boundary_id')).toBe(true);
  expect(getTableConfig(admissionSets).foreignKeys.map((key) => key.getName())).toContain(
    'assortment_admission_sets_boundary_fk',
  );
  expect(getTableConfig(admissionSets).foreignKeys.map((key) => key.getName())).toContain(
    'assortment_admission_sets_collection_fk',
  );
  expect(getTableConfig(collectionRevisions).columns.some(({ name }) => name === 'purpose')).toBe(true);
  expect(getTableConfig(collectionRevisions).foreignKeys.map((key) => key.getName())).toContain(
    'assortment_collection_revisions_boundary_fk',
  );
  expect(getTableConfig(admissionSets).columns.some(({ name }) => name === 'legal_entity_id')).toBe(true);
  expect(getTableConfig(closedBoundaries).columns.some(({ name }) => name === 'admission_set_id')).toBe(false);
  expect(getTableConfig(admissionSetEntries).columns.some(({ name }) => name === 'target_resource_id')).toBe(true);
  const sql = migrations();
  expect(sql).toContain('FORCE ROW LEVEL SECURITY');
  expect(sql).toContain('assortment_stable_rules_append_only');
  expect(sql).toContain('assortment_admission_entries_append_only');
  expect(sql).toContain("set_kind <> 'ENTRIES'");
  expect(sql).toContain("coverage_kind = 'ALL'");
  expect(sql).toContain('CREATE CONSTRAINT TRIGGER "assortment_admission_sets_complete_ct"');
  expect(sql).toContain('member_count <> 0');
  expect(sql).toContain('v_count <> v_collection.member_count');
  expect(sql).toContain('v_collection.aggregate_id <> v_set.closed_boundary_id');
  const evidence = getTableConfig(decisionEvidence);
  expect(evidence.columns.map(({ name }) => name)).toContain('request_json');
  expect(evidence.columns.map(({ name }) => name)).toContain('decision_json');
  expect(evidence.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
  expect(evidence.columns.some(({ name, notNull }) => name === 'legal_entity_id' && notNull)).toBe(true);
  expect(
    evidence.policies.filter((policy) => policy.to === SHARED_RUNTIME_IDENTITY.role).map((policy) => policy.for),
  ).toEqual(['select', 'insert', 'update', 'delete']);
  expect(sql).toContain('assortment_decision_evidence_append_only');
  expect(sql).toContain('assortment_decision_evidence_lookup_idx');
  const confirmations = getTableConfig(commitmentConfirmations);
  expect(confirmations.columns.map(({ name }) => name)).toEqual(
    expect.arrayContaining([
      'attempt_module_id',
      'attempt_resource_id',
      'attempt_resource_type',
      'prospective_meaning_json',
      'constituent_json',
      'candidate_json',
      'decision_evidence_json',
      'issued_at',
      'expires_at',
      'action_invocation_id',
      'actor_principal_id',
    ]),
  );
  expect(
    confirmations.policies.filter((policy) => policy.to === SHARED_RUNTIME_IDENTITY.role).map((policy) => policy.for),
  ).toEqual(['select', 'insert', 'update', 'delete']);
  expect(sql).toContain('assortment_commitment_confirmations_append_only');
  expect(sql).toContain('assortment_commitment_confirmations_active_idx');
  expect(sql).toContain('assortment_commitment_confirmations_validity_ck');
  const initialMigration = readFileSync(
    new URL(`${EffectArray.sort(readdirSync(migrationRoot), Order.String)[0]}/migration.sql`, migrationRoot),
    'utf-8',
  );
  expect(initialMigration).not.toContain('FORCE ROW LEVEL SECURITY');
  expect(initialMigration).not.toContain('CREATE TRIGGER');
  expect(sql).not.toContain('"assortment_closed_boundaries"."admission_set_id"');
});

it('uses a tenant fence whose database triggers invalidate exact sets atomically', () => {
  const fence = getTableConfig(decisionSetFences);
  expect(fence.columns.map(({ name }) => name)).toEqual(['generation', 'tenant_id', 'updated_at']);
  expect(fence.enableRLS).toBe(true);
  expect(fence.policies.map((policy) => policy.for)).toEqual(['select', 'insert', 'update', 'delete', 'all']);
  expect(fence.policies.map((policy) => policy.to)).toEqual([
    'ontos_runtime',
    'ontos_runtime',
    'ontos_runtime',
    'ontos_runtime',
    'public',
  ]);
  const sql = migrations();
  expect(sql).toContain('CREATE FUNCTION "assortment"."advance_decision_set_fence"()');
  expect(sql).toContain('CREATE FUNCTION "assortment"."lock_decision_set_fence"(p_tenant_id uuid)');
  expect(sql).toContain('SECURITY DEFINER');
  expect(sql).toContain('SET search_path = pg_catalog, assortment, pg_temp');
  expect(sql).toContain("current_setting('ontos.tenant_id', true) IS DISTINCT FROM p_tenant_id::text");
  expect(sql).toContain('FOR SHARE');
  expect(sql).toContain('GRANT EXECUTE ON FUNCTION "assortment"."lock_decision_set_fence"(uuid) TO "ontos_runtime"');
  expect(sql).toContain('GRANT USAGE ON SCHEMA "assortment" TO "ontos_runtime"');
  expect(sql).not.toContain('GRANT SELECT ON TABLE "assortment"."assortment_decision_set_fences" TO "ontos_runtime"');
  expect(sql).not.toContain('GRANT EXECUTE ON FUNCTION "assortment"."advance_decision_set_fence"() TO "ontos_runtime"');
  expect(sql).toContain('CREATE POLICY "assortment_decision_set_fences_owner_routine"');
  expect(sql).toContain('INSERT INTO "assortment"."assortment_decision_set_fences" (tenant_id)');
  expect(sql).toContain('ON CONFLICT (tenant_id) DO NOTHING');
  expect(sql).toContain('ON CONFLICT (tenant_id) DO UPDATE');
  expect(sql).toContain('SET generation = gen_random_uuid(), updated_at = now()');
  expect(sql).toContain('LOCK TABLE\n  "assortment"."assortment_decision_set_fences"');
  const fenceBackfillStart = sql.indexOf('INSERT INTO "assortment"."assortment_decision_set_fences" (tenant_id)');
  const fenceRelaxation = sql.indexOf(
    'ALTER TABLE "assortment"."assortment_decision_set_fences" NO FORCE ROW LEVEL SECURITY',
  );
  const fenceRestoration = sql.indexOf(
    'ALTER TABLE "assortment"."assortment_decision_set_fences" FORCE ROW LEVEL SECURITY',
    fenceBackfillStart,
  );
  expect(fenceRelaxation).toBeGreaterThan(-1);
  expect(fenceRestoration).toBeGreaterThan(fenceBackfillStart);
  expect(sql.indexOf('ALTER TABLE "assortment"."assortment_stable_rules" NO FORCE ROW LEVEL SECURITY')).toBeGreaterThan(
    -1,
  );
  expect(
    sql.indexOf('ALTER TABLE "assortment"."assortment_stable_rules" FORCE ROW LEVEL SECURITY', fenceBackfillStart),
  ).toBeGreaterThan(fenceBackfillStart);
  for (const table of DECISION_SET_FENCE_SOURCE_TABLES) {
    expect(sql).toContain(`assortment_decision_set_fence_${table.replace('assortment_', '')}`);
  }
});

it('reaches anonymous visibility only through scoped owner routines, never raw table privileges', () => {
  const sql = migrations();
  for (const routine of [
    'read_guest_visibility_candidates',
    'record_guest_browse_context',
    'record_guest_visibility_decision_evidence',
  ]) {
    expect(sql).toContain(`REVOKE ALL ON FUNCTION "assortment"."${routine}"(uuid, uuid, jsonb) FROM PUBLIC`);
    expect(sql).toContain(`GRANT EXECUTE ON FUNCTION "assortment"."${routine}"(uuid, uuid, jsonb) TO "ontos_runtime"`);
  }
  expect(sql).toContain("current_setting('ontos.legal_entity_id', true)");
  expect(sql).toContain('assortment_guest_browse_contexts_append_only');
  expect(sql).toContain('ALTER TABLE "assortment"."assortment_guest_browse_contexts" FORCE ROW LEVEL SECURITY');
  expect(sql).not.toMatch(/GRANT (?:SELECT|INSERT|UPDATE).*"assortment"\."assortment_/u);
});

it('keeps the tenant-owned Rule lineage reusable across Selling Legal Entities', () => {
  for (const table of [getTableConfig(stableRules), getTableConfig(ruleRevisions)]) {
    expect(table.columns.some(({ name }) => name === 'legal_entity_id')).toBe(false);
    expect(
      table.policies
        .filter((policy) => !policy.name.endsWith('_c14_fixture_insert'))
        .every(
          (policy) => policy.to === SHARED_RUNTIME_IDENTITY.role || policy.to === ASSORTMENT_REQUEST_IDENTITY.role,
        ),
    ).toBe(true);
  }
  const selectorOwner = getTableConfig(ruleRevisions).columns.find(
    ({ name }) => name === 'selector_target_owner_module_id',
  );
  expect(selectorOwner?.notNull).toBe(false);
  const migration = migrations();
  expect(migration).toContain('ADD COLUMN "selector_target_owner_module_id" text');
  expect(migration).not.toMatch(/UPDATE\s+"assortment"\."assortment_rule_revisions"/u);
});

it('keeps gateway assertion replay identities global, unique and expiry-indexed', () => {
  // Main's operational inventory (ASSORTMENT_TABLES) leaves the redemption store out; prove the table itself.
  const config = getTableConfig(gatewayAssertionRedemptions);
  expect(config.name).toBe('gateway_assertion_redemptions');
  expect(config.schema).toBe('assortment');
  expect(config.enableRLS).toBe(false);
  expect(config.policies).toEqual([]);
  expect(config.columns.some((column) => column.name === 'tenant_id')).toBe(false);
  expect(config.columns.map(({ name, notNull }) => [name, notNull])).toEqual([
    ['audience', true],
    ['expires_at', true],
    ['issuer', true],
    ['jti', true],
    ['redeemed_at', true],
  ]);
  expect(config.primaryKeys).toEqual([]);
  expect(config.uniqueConstraints.map((key) => [key.name, key.columns.map(({ name }) => name)])).toEqual([
    ['assortment_gateway_redemptions_identity_uk', ['issuer', 'audience', 'jti']],
  ]);
  expect(config.indexes.map(({ config: index }) => index.name)).toEqual(['assortment_gateway_redemptions_expiry_idx']);
});
