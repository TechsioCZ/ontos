// @effect-diagnostics nodeBuiltinImport:off -- Contract test reads checked-in generated SQL; expires: 2027-03-31.
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';
import { Array as EffectArray, Order, Schema } from 'effect';
import { readdirSync, readFileSync } from 'node:fs';
import { ASSORTMENT_REQUEST_IDENTITY } from '@app/core-runtime';
import {
  GuestCoverageBuildIdSchema,
  GuestCoverageBuildRequestSchema,
  GuestCoveragePageIntervalSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { guestCoverageProofId } from '../../shared/domain/guest-coverage-set.ts';
import { ASSORTMENT_REQUEST_DATABASE_GRANTS } from '../../src/db/database-grants.ts';
import {
  ASSORTMENT_SCHEMA_NAME,
  ASSORTMENT_TABLE_INVENTORY,
  ASSORTMENT_TABLES,
  DECISION_SET_FENCE_SOURCE_TABLES,
  GUEST_COVERAGE_SCOPE_PREDICATE,
  GUEST_COVERAGE_TABLES,
  GUEST_COVERAGE_VERIFICATION_TABLES,
  GUEST_COVERAGE_TABLE_INVENTORY,
  admissionSetEntries,
  admissionSets,
  closedBoundaries,
  collectionRevisions,
  commitmentConfirmations,
  decisionEvidence,
  decisionSetFences,
  gatewayAssertionRedemptions,
  guestCoverageBuilds,
  guestCoverageMembers,
  guestCoveragePages,
  guestCoverageSeals,
  ruleRevisions,
  stableRules,
} from '../../src/database/schema.ts';

const migrationRoot = new URL('../../drizzle/', import.meta.url);
const migrations = () =>
  EffectArray.sort(readdirSync(migrationRoot), Order.String)
    .map((folder) => readFileSync(new URL(`${folder}/migration.sql`, migrationRoot), 'utf-8'))
    .join('\n');

// The admission consistency trigger reads the set, its entries and the referenced collection revision.
const lifecycleTables = [
  ['assortment_rule_retirement_facts', 'assortment_rule_retirement_facts', ['insert']],
  ['assortment_applicability_binding_end_facts', 'assortment_binding_end_facts', ['insert']],
  ['assortment_closed_boundaries', 'assortment_closed_boundaries', ['insert']],
  ['assortment_closed_boundary_end_facts', 'assortment_boundary_end_facts', ['insert']],
  ['assortment_admission_sets', 'assortment_admission_sets', ['insert', 'select']],
  ['assortment_admission_set_entries', 'assortment_admission_entries', ['insert', 'select']],
  ['assortment_collection_revisions', 'assortment_collection_revisions', ['insert', 'select']],
] as const;

it('owns only the private, tenant/legal-entity-scoped Assortment policy catalog', () => {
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
    const config = getTableConfig(table);
    expect(config.enableRLS, `${config.name} enables RLS`).toBe(true);
    expect(config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
    const isTenantOwned =
      config.name.startsWith('assortment_stable_rules') ||
      config.name.startsWith('assortment_rule_') ||
      config.name === 'assortment_decision_set_fences';
    expect(config.columns.some(({ name, notNull }) => name === 'legal_entity_id' && notNull)).toBe(!isTenantOwned);
    const regularPolicies = config.policies.filter((policy) => !policy.name.endsWith('_c14_fixture_insert'));
    const legacy = regularPolicies.filter((policy) => policy.to === 'ontos_runtime');
    const request = regularPolicies.filter((policy) => policy.to === 'assortment_runtime');
    const isFence = config.name === 'assortment_decision_set_fences';
    // The fence and the Guest browse contexts are reached only through owner routines, never by the request role.
    const isRoutineOnly = isFence || config.name === 'assortment_guest_browse_contexts';
    expect(legacy.map((policy) => policy.for)).toEqual(['select', 'insert', 'update', 'delete']);
    const requestCommands =
      config.name === 'assortment_stable_rules' ? ['select', 'insert', 'update'] : ['select', 'insert'];
    expect(request.map((policy) => policy.for)).toEqual(isRoutineOnly ? [] : requestCommands);
    const lifecycle = lifecycleTables.find(([name]) => name === config.name);
    expect(regularPolicies, config.name).toHaveLength(
      legacy.length + request.length + (isFence ? 1 : 0) + (lifecycle?.[2].length ?? 0),
    );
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
  expect(sql).toContain('REVOKE ALL ON TABLE assortment.gateway_assertion_redemptions FROM ontos_runtime');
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
  expect(evidence.policies.filter((policy) => policy.to === 'assortment_runtime').map((policy) => policy.for)).toEqual([
    'select',
    'insert',
  ]);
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
  expect(confirmations.policies.map((policy) => policy.for)).toEqual([
    'select',
    'insert',
    'update',
    'delete',
    'select',
    'insert',
  ]);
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

it('reaches anonymous visibility and purchase only through scoped owner routines, never raw table privileges', () => {
  const sql = migrations();
  // The visibility routines predate the Assortment request login and moved to it; the purchase routines start there.
  for (const [role, routine] of [
    ['assortment_runtime', 'read_guest_purchase_candidates'],
    ['ontos_runtime', 'read_guest_visibility_candidates'],
    ['ontos_runtime', 'record_guest_browse_context'],
    ['assortment_runtime', 'record_guest_purchase_decision_evidence'],
    ['ontos_runtime', 'record_guest_visibility_decision_evidence'],
  ]) {
    expect(sql).toContain(`REVOKE ALL ON FUNCTION "assortment"."${routine}"(uuid, uuid, jsonb) FROM PUBLIC`);
    expect(sql).toContain(`GRANT EXECUTE ON FUNCTION "assortment"."${routine}"(uuid, uuid, jsonb) TO "${role}"`);
  }
  expect(sql).toContain("current_setting('ontos.legal_entity_id', true)");
  expect(sql).toContain('assortment_guest_browse_contexts_append_only');
  expect(sql).toContain('ALTER TABLE "assortment"."assortment_guest_browse_contexts" FORCE ROW LEVEL SECURITY');
  expect(sql).not.toMatch(/GRANT (?:SELECT|INSERT|UPDATE).*"assortment"\."assortment_/u);
});

it('keeps the tenant-owned Rule lineage reusable across Selling Legal Entities', () => {
  for (const table of [getTableConfig(stableRules), getTableConfig(ruleRevisions)]) {
    expect(table.columns.some(({ name }) => name === 'legal_entity_id')).toBe(false);
    expect(table.policies.filter((policy) => policy.to === 'assortment_runtime').map((policy) => policy.for)).toEqual(
      table.name === 'assortment_stable_rules' ? ['select', 'insert', 'update'] : ['select', 'insert'],
    );
  }
  const selectorOwner = getTableConfig(ruleRevisions).columns.find(
    ({ name }) => name === 'selector_target_owner_module_id',
  );
  expect(selectorOwner?.notNull).toBe(false);
  const migration = migrations();
  expect(migration).toContain('ADD COLUMN "selector_target_owner_module_id" text');
  expect(migration).not.toMatch(/UPDATE\s+"assortment"\."assortment_rule_revisions"/u);
});

const columnNames = (table: (typeof GUEST_COVERAGE_TABLES)[number]) =>
  getTableConfig(table).columns.map(({ name }) => name);
const primaryKeyOf = (table: (typeof GUEST_COVERAGE_TABLES)[number]) => {
  const config = getTableConfig(table);
  const composite = config.primaryKeys.map((key) => key.columns.map(({ name }) => name));
  return composite.length > 0 ? composite : [config.columns.filter(({ primary }) => primary).map(({ name }) => name)];
};
/** The one migration folder with this suffix; none or several is a failure. */
const onlyMigration = (suffix: string) => {
  const folders = readdirSync(migrationRoot).filter((name) => name.endsWith(suffix));
  expect(folders, suffix).toHaveLength(1);
  return readFileSync(new URL(`${folders[0]}/migration.sql`, migrationRoot), 'utf-8');
};
/** The statements of the schema and routine migrations that touch a Guest coverage table. */
const coverageStatements = () =>
  [onlyMigration('_guest-coverage-set'), onlyMigration('_guest-coverage-routines')]
    .flatMap((sql) => sql.split('--> statement-breakpoint'))
    .filter((statement) => statement.includes('"guest_coverage_'));
const coverageMigration = () => coverageStatements().join('\n--> statement-breakpoint\n');

it('leaves the scoped Assortment routines to the Assortment request identity alone', () => {
  // The Assortment BFF is the only caller: after the delivery, the shared runtime role executes none of them.
  const routines = onlyMigration('_guest-coverage-routines');
  for (const signature of [
    'lock_decision_set_fence"(uuid)',
    'read_guest_visibility_candidates"(uuid, uuid, jsonb)',
    'record_guest_browse_context"(uuid, uuid, jsonb)',
    'record_guest_visibility_decision_evidence"(uuid, uuid, jsonb)',
  ]) {
    expect(routines).toContain(`REVOKE EXECUTE ON FUNCTION "assortment"."${signature} FROM ontos_runtime;`);
  }
  expect(routines).not.toMatch(/GRANT EXECUTE[^;]*TO "?ontos_runtime/u);
  // Scheduled Bindings are read only when the caller asks for them; the storefront read never does.
  expect(routines).toContain("coalesce(p_payload->'includeScheduled' = 'true'::jsonb, false)");
  expect(routines).toContain('AND (binding.effective_from <= v_at OR v_include_scheduled)');
});
const scopedPredicate = (table: string, join: string) =>
  `"assortment"."${table}"."tenant_id" = (select trust.current_tenant_id()) ${join} "assortment"."${table}"."legal_entity_id" = (select trust.current_legal_entity_id())`;
const checkNames = (table: (typeof GUEST_COVERAGE_TABLES)[number]) =>
  getTableConfig(table).checks.map(({ name }) => name);
/** The text PostgreSQL reports for a migrated policy predicate: bare columns, upper-case keywords, aliased scalar subselects. */
const deparsedPolicy = (predicate: string, table: string): string =>
  predicate
    .replaceAll(`"assortment"."${table}".`, '')
    .replaceAll('"', '')
    .replaceAll(/\(select trust\.(?<name>[a-z_]+)\(\)\)/gu, '(( SELECT trust.$<name>() AS $<name>))')
    .replaceAll(' and ', ' AND ')
    .replaceAll(' or ', ' OR ');

it('limits lifecycle writes and admission trigger reads to the scoped table owner', () => {
  const dialect = new PgDialect();
  const migration = onlyMigration('_policy_lifecycle_routines');
  expect(migration.match(/CREATE POLICY /gu)).toHaveLength(10);
  const configs = ASSORTMENT_TABLES.map(getTableConfig);
  for (const [table, prefix, commands] of lifecycleTables) {
    const config = configs.find(({ name }) => name === table);
    const policies = config?.policies.filter(({ name }) => name.includes('_lifecycle_'));
    const scope =
      table === 'assortment_rule_retirement_facts'
        ? `"assortment"."${table}"."tenant_id" = (select trust.current_tenant_id()) and (select trust.current_legal_entity_id()) is null`
        : scopedPredicate(table, 'and');
    const predicate = `session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = 'assortment.${table}'::regclass) and ${scope}`;
    expect(
      policies?.map((policy) => ({
        command: policy.for,
        name: policy.name,
        role: policy.to,
        using: policy.using && dialect.sqlToQuery(policy.using).sql,
        withCheck: policy.withCheck && dialect.sqlToQuery(policy.withCheck).sql,
      })),
      table,
    ).toEqual(
      commands.map((command) => ({
        command,
        name: `${prefix}_scope_lifecycle_${command}`,
        role: 'public',
        using: command === 'select' ? predicate : undefined,
        withCheck: command === 'insert' ? predicate : undefined,
      })),
    );
    for (const command of commands) {
      const clause = command === 'insert' ? 'INSERT TO public WITH CHECK' : 'SELECT TO public USING';
      expect(migration).toContain(
        `CREATE POLICY "${prefix}_scope_lifecycle_${command}" ON "assortment"."${table}" AS PERMISSIVE FOR ${clause} (${predicate});`,
      );
    }
    const grants = ASSORTMENT_REQUEST_DATABASE_GRANTS.tables.filter((grant) => grant.table === `assortment.${table}`);
    expect(grants, table).toHaveLength(1);
    expect(grants[0]?.privileges, table).toEqual(['select']);
    expect(grants[0]?.columns, table).toBeUndefined();
  }
});

it('stores Guest coverage as four scoped tables outside the policy catalog', () => {
  expect(GUEST_COVERAGE_TABLES.map((table) => `${getTableConfig(table).schema}.${getTableConfig(table).name}`)).toEqual(
    GUEST_COVERAGE_TABLE_INVENTORY.map((name) => `assortment.${name}`),
  );
  expect(GUEST_COVERAGE_TABLE_INVENTORY).toEqual([
    'guest_coverage_builds',
    'guest_coverage_pages',
    'guest_coverage_members',
    'guest_coverage_seals',
  ]);
  expect(ASSORTMENT_TABLE_INVENTORY.filter((name) => name.startsWith('guest_coverage_'))).toEqual([]);
});

it('binds every Guest coverage row to the tenant and selling Legal Entity of the request identity', () => {
  const sql = coverageMigration();
  for (const table of GUEST_COVERAGE_TABLES) {
    const config = getTableConfig(table);
    expect(config.enableRLS, `${config.name} enables RLS`).toBe(true);
    for (const scope of ['tenant_id', 'legal_entity_id']) {
      expect(config.columns.some(({ name, notNull }) => name === scope && notNull)).toBe(true);
    }
    // The build, member and seal tables add the select policy of the live verification routine.
    const verified = GUEST_COVERAGE_VERIFICATION_TABLES.some((name) => name === config.name);
    expect(config.policies.map((policy) => policy.to)).toEqual([
      ASSORTMENT_REQUEST_IDENTITY.role,
      ASSORTMENT_REQUEST_IDENTITY.role,
      ...(verified ? ['public'] : []),
    ]);
    expect(config.policies.map((policy) => policy.for)).toEqual(['select', 'insert', ...(verified ? ['select'] : [])]);
    expect(sql).toContain(`ALTER TABLE "assortment"."${config.name}" ENABLE ROW LEVEL SECURITY`);
    expect(sql).toContain(`ALTER TABLE "assortment"."${config.name}" FORCE ROW LEVEL SECURITY`);
    const scoped = `"assortment"."${config.name}"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."${config.name}"."legal_entity_id" = (select trust.current_legal_entity_id())`;
    expect(sql).toContain(
      `CREATE POLICY "${config.name}_scope_request_select" ON "assortment"."${config.name}" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING (${scoped})`,
    );
    expect(sql).toContain(
      `CREATE POLICY "${config.name}_scope_request_insert" ON "assortment"."${config.name}" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK (${scoped})`,
    );
    expect(sql).toContain(`REVOKE ALL ON TABLE "assortment"."${config.name}" FROM PUBLIC, ontos_runtime`);
  }
  expect(ASSORTMENT_REQUEST_IDENTITY.role).toBe('assortment_runtime');
  // The live verifier compares the whole deployed predicate with this text, never a fragment of it.
  for (const name of GUEST_COVERAGE_TABLE_INVENTORY) {
    expect(deparsedPolicy(scopedPredicate(name, 'and'), name)).toBe(GUEST_COVERAGE_SCOPE_PREDICATE);
    // Both trust functions in the same order, but another seller of the tenant would be admitted.
    expect(deparsedPolicy(scopedPredicate(name, 'or'), name)).not.toBe(GUEST_COVERAGE_SCOPE_PREDICATE);
  }
  const verifier = readFileSync(new URL('../../scripts/verify-db-schema.mts', import.meta.url), 'utf-8');
  expect(verifier).toMatch(/' ', 'g'\) = \$\{GUEST_COVERAGE_SCOPE_PREDICATE\}\)\), false\) as request_policies/u);
  expect(verifier).not.toMatch(/like '%trust\./u);
  expect(sql).not.toMatch(/FOR (?:UPDATE|DELETE|ALL)/u);
  expect(sql).not.toMatch(/GRANT /u);
  expect(sql).not.toContain('SECURITY DEFINER');
});

it('keys one positive Product proof per build and binds the proof to its Product and page', () => {
  expect(primaryKeyOf(guestCoverageMembers)).toEqual([['build_id', 'product_ref']]);
  expect(columnNames(guestCoverageMembers)).toEqual([
    'build_id',
    'product_ref',
    'tenant_id',
    'legal_entity_id',
    'page_ordinal',
    'coverage_ref',
    'classification_basis',
    'policy_epoch',
    'slice_basis_key',
    'valid_from',
    'valid_until',
    'recorded_at',
  ]);
  const members = getTableConfig(guestCoverageMembers);
  expect(members.columns.every(({ name, notNull, primary }) => notNull || primary || name === 'build_id')).toBe(true);
  expect(members.foreignKeys.map((key) => key.getName())).toEqual(['guest_coverage_members_page_fk']);
  const sql = coverageMigration();
  expect(sql).toContain('CONSTRAINT "guest_coverage_members_pk" PRIMARY KEY("build_id","product_ref")');
  expect(sql).toContain(
    'FOREIGN KEY ("tenant_id","legal_entity_id","build_id","page_ordinal") REFERENCES "assortment"."guest_coverage_pages"("tenant_id","legal_entity_id","build_id","page_ordinal") ON DELETE RESTRICT',
  );
  expect(sql).toContain('CONSTRAINT "guest_coverage_members_validity_ck" CHECK ("valid_until" > "valid_from")');
});

it('stores a proof only under the lowercase build and Product spelling PostgreSQL emits', () => {
  const buildId = '0b9f6c1e-7a54-4d1b-9c3e-5f2a8d6e4b10';
  const productId = '7d3e2a9c-1f48-4b6a-8e05-c2b1a9f4d733';
  // The member check compares with build_id::text || ':' || product_ref::text, which is always lowercase.
  const stored = `${buildId}:${productId}`;
  const decodeBuildId = Schema.decodeUnknownSync(GuestCoverageBuildIdSchema);
  expect(guestCoverageProofId(decodeBuildId(buildId), productId)).toBe(stored);
  expect(Schema.is(GuestCoverageBuildIdSchema)('0B9F6C1E-7a54-4D1B-9c3e-5F2A8D6E4B10')).toBe(false);
  expect(coverageMigration()).toContain(
    `CONSTRAINT "guest_coverage_members_coverage_ref_ck" CHECK ("coverage_ref" = "build_id"::text || ':' || "product_ref"::text)`,
  );
});

it('records an append-only receipt for every staged page, also one that proved no Product', () => {
  expect(primaryKeyOf(guestCoveragePages)).toEqual([['build_id', 'page_ordinal']]);
  const pages = getTableConfig(guestCoveragePages);
  const optional = pages.columns.filter(({ notNull, primary }) => !(notNull || primary)).map(({ name }) => name);
  // A page without a positive Product has no member row: its receipt alone carries interval, bases and digest.
  expect(optional).toEqual(expect.arrayContaining(['after_product_id', 'through_product_id', 'changed_product_ids']));
  expect(columnNames(guestCoveragePages)).toEqual(
    expect.arrayContaining([
      'catalog_basis',
      'classification_basis',
      'policy_epoch',
      'slice_basis_key',
      'valid_from',
      'valid_until',
      'terminal',
      'request_digest',
      'positives_digest',
    ]),
  );
  for (const required of ['terminal', 'positives_digest', 'request_digest', 'policy_epoch', 'valid_until']) {
    expect(pages.columns.some(({ name, notNull }) => name === required && notNull)).toBe(true);
  }
  expect(pages.foreignKeys.map((key) => key.getName())).toEqual(['guest_coverage_pages_build_fk']);
  expect(pages.policies.map((policy) => policy.for)).toEqual(['select', 'insert']);
  const sql = coverageMigration();
  expect(sql).toContain('CONSTRAINT "guest_coverage_pages_pk" PRIMARY KEY("build_id","page_ordinal")');
  expect(sql).toContain(
    'CONSTRAINT "guest_coverage_pages_ordinal_ck" CHECK ("page_ordinal" between 0 and 9007199254740991)',
  );
});

it('admits terminal empty root and AFTER receipts without a last Product', () => {
  const admits = Schema.is(GuestCoveragePageIntervalSchema);
  expect(admits({ kind: 'root', terminal: true })).toBe(true);
  expect(admits({ kind: 'root', terminal: false })).toBe(false);
  const after = { afterProductId: '7d3e2a9c-1f48-4b6a-8e05-c2b1a9f4d733', kind: 'after' };
  expect(admits({ ...after, terminal: true })).toBe(true);
  expect(admits({ ...after, terminal: false })).toBe(false);
  const pages = getTableConfig(guestCoveragePages);
  // Every endpoint and the changed Products are optional, and nothing else is.
  expect(pages.columns.filter(({ notNull, primary }) => !(notNull || primary)).map(({ name }) => name)).toEqual([
    'after_product_id',
    'through_product_id',
    'changed_product_ids',
  ]);
  // The whole set of row rules: a further rule on an endpoint (for example a required last Product) fails here.
  expect(checkNames(guestCoveragePages)).toEqual([
    'guest_coverage_pages_ordinal_ck',
    'guest_coverage_pages_interval_ck',
    'guest_coverage_pages_catalog_basis_ck',
    'guest_coverage_pages_classification_basis_ck',
    'guest_coverage_pages_policy_epoch_ck',
    'guest_coverage_pages_slice_basis_key_ck',
    'guest_coverage_pages_validity_ck',
    'guest_coverage_pages_request_digest_ck',
    'guest_coverage_pages_positives_digest_ck',
  ]);
  const sql = coverageMigration();
  expect(sql.match(/CONSTRAINT "guest_coverage_pages_[a-z_]+_ck" CHECK/gu)).toHaveLength(
    checkNames(guestCoveragePages).length,
  );
  expect(sql).not.toMatch(
    /ALTER TABLE "assortment"\."guest_coverage_pages" (?:ALTER COLUMN|ADD CONSTRAINT "[a-z_]+" CHECK)/u,
  );
  // The one rule on the page shape, whole. Cover branch: a root page is ordinal zero; only the exhausted end
  // (`terminal`) may have no last Product, so terminal empty roots and suffixes pass and nonterminal ones fail;
  // pages move forward. Catch-up branch: at most 30 changed Products, none of them NULL, and no interval.
  expect(sql).toContain(
    'CONSTRAINT "guest_coverage_pages_interval_ck" CHECK (("changed_product_ids" is not null and cardinality("changed_product_ids") <= 30 and array_position("changed_product_ids", null) is null and "after_product_id" is null and "through_product_id" is null) or ("changed_product_ids" is null and ("page_ordinal" = 0) = ("after_product_id" is null) and (("through_product_id" is null and "terminal") or ("through_product_id" is not null and ("after_product_id" is null or "after_product_id" < "through_product_id"))))),\n',
  );
  // A member row needs its page receipt, never the reverse: an empty page is a receipt without members.
  expect(pages.foreignKeys.map((key) => key.getName())).toEqual(['guest_coverage_pages_build_fk']);
});

it('issues one immutable seal per build and keeps a build row unchanged after BEGIN', () => {
  expect(primaryKeyOf(guestCoverageSeals)).toEqual([['set_id']]);
  expect(primaryKeyOf(guestCoverageBuilds)).toEqual([['build_id']]);
  const seals = getTableConfig(guestCoverageSeals);
  expect(seals.uniqueConstraints.map(({ columns }) => columns.map(({ name }) => name))).toEqual([
    ['tenant_id', 'legal_entity_id', 'set_id'],
    ['tenant_id', 'legal_entity_id', 'set_id', 'digest'],
    ['build_id'],
  ]);
  expect(seals.columns.every(({ notNull, primary }) => notNull || primary)).toBe(true);
  expect(columnNames(guestCoverageSeals)).toEqual(
    expect.arrayContaining([
      'digest',
      'catalog_basis',
      'classification_basis',
      'policy_epoch',
      'slice_basis_key',
      'valid_from',
      'valid_until',
    ]),
  );
  expect(seals.policies.map((policy) => policy.for)).toEqual(['select', 'insert', 'select']);
  expect(seals.foreignKeys.map((key) => key.getName())).toEqual(['guest_coverage_seals_build_fk']);
  expect(seals.foreignKeys[0]?.reference().foreignTable).toBe(guestCoverageBuilds);
  // No mutable staging head: a build is sealed exactly when its seal row exists.
  expect(columnNames(guestCoverageBuilds)).not.toEqual(expect.arrayContaining(['state']));
  expect(getTableConfig(guestCoverageBuilds).policies.map((policy) => policy.for)).toEqual([
    'select',
    'insert',
    'select',
  ]);
  const sql = coverageMigration();
  expect(sql).toContain(`CONSTRAINT "guest_coverage_seals_digest_ck" CHECK ("digest" ~ '^v1-[0-9a-f]{64}$')`);
  expect(sql).toContain('CONSTRAINT "guest_coverage_seals_validity_ck" CHECK ("valid_until" > "valid_from")');
});

const SnapshotChecksSchema = Schema.fromJsonString(
  Schema.Struct({
    ddl: Schema.Array(
      Schema.Struct({
        entityType: Schema.String,
        name: Schema.String,
        table: Schema.optional(Schema.String),
        value: Schema.optional(Schema.String),
      }),
    ),
  }),
);
/** The checks of one table in the newest snapshot, which the typed schema is diffed against. */
const latestSnapshotChecks = (table: string) => {
  const latest = EffectArray.sort(readdirSync(migrationRoot), Order.String).at(-1);
  const { ddl } = Schema.decodeUnknownSync(SnapshotChecksSchema)(
    readFileSync(new URL(`${latest ?? ''}/snapshot.json`, migrationRoot), 'utf-8'),
  );
  return ddl.filter((entity) => entity.entityType === 'checks' && entity.table === table);
};

it('lets a build name a Counterparty exactly when it is a B2B build', () => {
  // A Guest build is B2C and names no Counterparty; a Counterparty build is B2B and always names its Counterparty.
  const predicate = `("channel" = 'B2C' and "counterparty_id" is null) or ("channel" = 'B2B' and "counterparty_id" is not null)`;
  const audience = onlyMigration('_counterparty-coverage-audience');
  expect(audience).toContain(
    'ALTER TABLE "assortment"."guest_coverage_builds" DROP CONSTRAINT "guest_coverage_builds_channel_ck";',
  );
  expect(audience).toContain(
    `ALTER TABLE "assortment"."guest_coverage_builds" ADD CONSTRAINT "guest_coverage_builds_audience_ck" CHECK (${predicate});`,
  );
  expect(checkNames(guestCoverageBuilds)).toContain('guest_coverage_builds_audience_ck');
  expect(checkNames(guestCoverageBuilds)).not.toContain('guest_coverage_builds_channel_ck');
  const live = latestSnapshotChecks('guest_coverage_builds');
  expect(live.map(({ name }) => name)).not.toContain('guest_coverage_builds_channel_ck');
  expect(live.find(({ name }) => name === 'guest_coverage_builds_audience_ck')).toMatchObject({ value: predicate });
});

it('lets a catch-up continue only an existing seal of its own tenant and selling Legal Entity', () => {
  const sql = coverageMigration();
  // A NULL digest would make the format test UNKNOWN, which a CHECK accepts: the digest is required first.
  expect(sql).toContain(
    `CONSTRAINT "guest_coverage_builds_kind_ck" CHECK (("build_kind" = 'COVER' and "previous_set_id" is null and "previous_digest" is null) or ("build_kind" = 'PATCH' and "previous_set_id" is not null and "previous_digest" is not null and "previous_digest" ~ '^v1-[0-9a-f]{64}$')),\n`,
  );
  // Scope columns are part of the key, so the seal of another seller or tenant is not a predecessor. The key is
  // part of the typed schema, so a regenerated migration and every later diff carry it.
  const [predecessor, ...otherKeys] = getTableConfig(guestCoverageBuilds).foreignKeys;
  expect(otherKeys).toEqual([]);
  expect(predecessor?.getName()).toBe('guest_coverage_builds_previous_seal_fk');
  expect(predecessor?.onDelete).toBe('restrict');
  const reference = predecessor?.reference();
  expect(reference?.columns.map(({ name }) => name)).toEqual([
    'tenant_id',
    'legal_entity_id',
    'previous_set_id',
    'previous_digest',
  ]);
  expect(reference?.foreignTable).toBe(guestCoverageSeals);
  expect(reference?.foreignColumns.map(({ name }) => name)).toEqual([
    'tenant_id',
    'legal_entity_id',
    'set_id',
    'digest',
  ]);
  expect(sql).toContain(
    'ALTER TABLE "assortment"."guest_coverage_builds" ADD CONSTRAINT "guest_coverage_builds_previous_seal_fk" FOREIGN KEY ("tenant_id","legal_entity_id","previous_set_id","previous_digest") REFERENCES "assortment"."guest_coverage_seals"("tenant_id","legal_entity_id","set_id","digest") ON DELETE RESTRICT;',
  );
  expect(sql).toContain(
    'CONSTRAINT "guest_coverage_seals_scope_digest_uk" UNIQUE("tenant_id","legal_entity_id","set_id","digest")',
  );
});

it('names the Storefront Application of a build by its Registry UUID next to the slug', () => {
  const { columns } = getTableConfig(guestCoverageBuilds);
  const application = columns.find(({ name }) => name === 'storefront_application_id');
  expect(application?.getSQLType()).toBe('uuid');
  expect(application?.notNull).toBe(true);
  expect(application?.hasDefault).toBe(false);
  const slug = columns.find(({ name }) => name === 'storefront_app_id');
  expect(slug?.getSQLType()).toBe('text');
  expect(slug?.notNull).toBe(true);
  // The build carries the identity once: pages, members and seals reach it through the build.
  for (const table of [guestCoveragePages, guestCoverageMembers, guestCoverageSeals]) {
    expect(columnNames(table)).not.toContain('storefront_application_id');
  }
  const sql = onlyMigration('_guest-coverage-set');
  expect(sql).toContain('\t"storefront_app_id" text NOT NULL,\n\t"storefront_application_id" uuid NOT NULL,\n');
  expect(coverageMigration()).not.toMatch(/storefront_application_id[^,\n]*DEFAULT/u);
  // The build row is immutable: no grant, policy or routine updates it after BEGIN.
  expect(coverageMigration()).not.toMatch(/UPDATE\s+"?assortment"?\."?guest_coverage_builds/u);
});

const SnapshotIdSchema = Schema.String.pipe(Schema.brand('DrizzleSnapshotId'));
const decodeSnapshotLineage = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: SnapshotIdSchema, prevIds: Schema.Array(SnapshotIdSchema) })),
);

it('chains the Guest coverage migrations onto the last released Assortment snapshot', () => {
  const folders = EffectArray.sort(readdirSync(migrationRoot), Order.String);
  const snapshotOf = (folder: string | undefined) =>
    decodeSnapshotLineage(readFileSync(new URL(`${folder ?? ''}/snapshot.json`, migrationRoot), 'utf-8'));
  const [released, set, routines] = folders.slice(
    folders.findIndex((name) => name.endsWith('_guest_visibility_read_without_lock')),
  );
  expect(set).toMatch(/_guest-coverage-set$/u);
  expect(routines).toMatch(/_guest-coverage-routines$/u);
  expect(snapshotOf(set).prevIds).toEqual([snapshotOf(released).id]);
  expect(snapshotOf(routines).prevIds).toEqual([snapshotOf(set).id]);
});

it('stores every version, ordinal and count the coverage contract admits', () => {
  const admits = Schema.is(Schema.toEncoded(GuestCoverageBuildRequestSchema));
  const buildId = '0b9f6c1e-7a54-4d1b-9c3e-5f2a8d6e4b10';
  const catalogBasis = 'catalog-basis-7';
  const begin = (buildVersion: number) => ({
    buildId,
    buildVersion,
    catalogBasis,
    slice: { channel: 'B2C', languageTag: 'cs-CZ', marketId: 'cz', storefrontAppId: 'storefront-cz' },
    step: 'BEGIN',
  });
  const page = (pageOrdinal: number) => ({
    buildId,
    catalogBasis,
    interval: { afterProductId: '7d3e2a9c-1f48-4b6a-8e05-c2b1a9f4d733', kind: 'after', terminal: true },
    pageOrdinal,
    productRefs: [],
    step: 'PAGE',
  });
  const seal = (pageCount: number) => ({ buildId, catalogBasis, pageCount, step: 'SEAL' });
  // The contract admits safe integers: the largest 32-bit integer, the first value past it and the largest safe one.
  const admitted = [2_147_483_647, 2_147_483_648, Number.MAX_SAFE_INTEGER];
  for (const value of admitted) {
    expect(admits(begin(value)), `version ${value}`).toBe(true);
    expect(admits(page(value)), `ordinal ${value}`).toBe(true);
    expect(admits(seal(value)), `page count ${value}`).toBe(true);
  }
  expect(admits(begin(Number.MAX_SAFE_INTEGER + 1))).toBe(false);
  expect(admits(begin(0))).toBe(false);
  // Storage holds exactly that range: 64-bit columns read back as numbers, bounded by the largest safe integer.
  const numeric = [
    getTableConfig(guestCoverageBuilds).columns.find(({ name }) => name === 'build_version'),
    getTableConfig(guestCoveragePages).columns.find(({ name }) => name === 'page_ordinal'),
    getTableConfig(guestCoverageMembers).columns.find(({ name }) => name === 'page_ordinal'),
    getTableConfig(guestCoverageSeals).columns.find(({ name }) => name === 'page_count'),
    getTableConfig(guestCoverageSeals).columns.find(({ name }) => name === 'member_count'),
  ];
  expect(numeric.map((column) => column?.getSQLType())).toEqual(['bigint', 'bigint', 'bigint', 'bigint', 'bigint']);
  expect(new Set(numeric.map((column) => column?.dataType))).toEqual(new Set(['number int53']));
  const sql = coverageMigration();
  expect(sql).not.toMatch(/ integer/u);
  expect(sql).toContain(
    'CONSTRAINT "guest_coverage_builds_version_ck" CHECK ("build_version" between 1 and 9007199254740991)',
  );
  expect(sql).toContain(
    'CONSTRAINT "guest_coverage_seals_page_count_ck" CHECK ("page_count" between 1 and 9007199254740991)',
  );
  expect(sql).toContain(
    'CONSTRAINT "guest_coverage_seals_member_count_ck" CHECK ("member_count" between 0 and 9007199254740991)',
  );
  expect(Number.MAX_SAFE_INTEGER).toBe(9_007_199_254_740_991);
});

it('grants the request identity select and insert on each Guest coverage table and nothing else', () => {
  const grants = ASSORTMENT_REQUEST_DATABASE_GRANTS.tables.filter(({ table }) =>
    table.startsWith('assortment.guest_coverage_'),
  );
  expect(grants.map(({ table }) => table)).toEqual([
    'assortment.guest_coverage_builds',
    'assortment.guest_coverage_pages',
    'assortment.guest_coverage_members',
    'assortment.guest_coverage_seals',
  ]);
  for (const grant of grants) {
    expect(grant.privileges, grant.table).toEqual(['select', 'insert']);
    expect(grant.columns, grant.table).toBeUndefined();
    expect(grant.reason.length, grant.table).toBeGreaterThan(20);
  }
  expect(new Set(grants.map(({ reason }) => reason)).size).toBe(grants.length);
  expect(ASSORTMENT_REQUEST_DATABASE_GRANTS.routines.filter((routine) => routine.includes('guest_coverage'))).toEqual([
    'assortment.read_guest_coverage_verification(uuid,uuid,jsonb)',
  ]);
});

it('verifies live Guest coverage in one nonlocking owner statement reachable only by the request login', () => {
  const routine = onlyMigration('_guest-coverage-verification-routine');
  expect(routine).toContain('CREATE OR REPLACE FUNCTION "assortment"."read_guest_coverage_verification"(');
  expect(routine).toContain('SECURITY DEFINER');
  expect(routine).toContain('SET search_path = pg_catalog, assortment, pg_temp');
  expect(routine).toContain("SESSION_USER IS DISTINCT FROM 'assortment_runtime'");
  expect(routine).toContain("jsonb_array_length(p_payload->'productRefs') > 30");
  expect(routine).toContain(
    'REVOKE ALL ON FUNCTION "assortment"."read_guest_coverage_verification"(uuid, uuid, jsonb) FROM PUBLIC;',
  );
  expect(routine).not.toMatch(/\bFOR\s+(?:SHARE|UPDATE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)\b/iu);
  expect(routine).not.toMatch(/GRANT EXECUTE[^;]*TO "?ontos_runtime/u);
  // The fence, the seal with its build and the requested members are read by one RETURN QUERY statement.
  expect(routine.match(/RETURN QUERY/gu)).toHaveLength(1);
  const policies = onlyMigration('_guest-coverage-verification-policies');
  for (const table of ['guest_coverage_builds', 'guest_coverage_members', 'guest_coverage_seals']) {
    expect(policies).toContain(
      `CREATE POLICY "${table}_scope_verification_routine" ON "assortment"."${table}" AS PERMISSIVE FOR SELECT TO public USING (session_user = 'assortment_runtime' and "assortment"."${table}"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."${table}"."legal_entity_id" = (select trust.current_legal_entity_id()));`,
    );
  }
});
