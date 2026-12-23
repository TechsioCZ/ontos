// @effect-diagnostics nodeBuiltinImport:off -- Contract test reads checked-in generated SQL; expires: 2027-03-31.
import { readdirSync, readFileSync } from 'node:fs';
import { readMigrationStatements } from '../../../../scripts/migration-reader.mts';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';
import { Array as EffectArray, Order, Schema } from 'effect';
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
    const regularPolicies = config.policies.filter(
      (policy) => !policy.name.endsWith('_c14_fixture_insert') && !policy.name.endsWith('_source_visibility_insert'),
    );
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
});

it('lets a company-scoped request add only the reserved rules of a visibility source', () => {
  const targets = ASSORTMENT_TABLES.flatMap((table) => {
    const config = getTableConfig(table);
    return config.policies
      .filter((policy) => policy.name.endsWith('_source_visibility_insert'))
      .map((policy) => ({ command: policy.for, role: policy.to, table: config.name }));
  });
  expect(targets).toEqual([
    { command: 'insert', role: 'assortment_runtime', table: 'assortment_stable_rules' },
    { command: 'insert', role: 'assortment_runtime', table: 'assortment_rule_revisions' },
  ]);
  const sql = migrations();
  expect(sql).toContain(`starts_with("assortment"."assortment_stable_rules"."stable_code", 'source-visibility.')`);
  expect(sql).toContain(`starts_with("assortment"."assortment_rule_revisions"."provenance_ref", 'source-visibility:')`);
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
  const evidence = getTableConfig(decisionEvidence);
  expect(evidence.columns.map(({ name }) => name)).toContain('request_json');
  expect(evidence.columns.map(({ name }) => name)).toContain('decision_json');
  expect(evidence.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
  expect(evidence.columns.some(({ name, notNull }) => name === 'legal_entity_id' && notNull)).toBe(true);
  expect(evidence.policies.filter((policy) => policy.to === 'assortment_runtime').map((policy) => policy.for)).toEqual([
    'select',
    'insert',
  ]);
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
});

it('scopes the decision fence to tenant data and restricts its policy roles', () => {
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
});

it('keeps the tenant-owned Rule lineage reusable across Selling Legal Entities', () => {
  for (const table of [getTableConfig(stableRules), getTableConfig(ruleRevisions)]) {
    expect(table.columns.some(({ name }) => name === 'legal_entity_id')).toBe(false);
    // The last insert is the reserved source-visibility one.
    expect(table.policies.filter((policy) => policy.to === 'assortment_runtime').map((policy) => policy.for)).toEqual(
      table.name === 'assortment_stable_rules'
        ? ['select', 'insert', 'update', 'insert']
        : ['select', 'insert', 'insert'],
    );
  }
  const selectorOwner = getTableConfig(ruleRevisions).columns.find(
    ({ name }) => name === 'selector_target_owner_module_id',
  );
  expect(selectorOwner?.notNull).toBe(false);
});

const columnNames = (table: (typeof GUEST_COVERAGE_TABLES)[number]) =>
  getTableConfig(table).columns.map(({ name }) => name);
const primaryKeyOf = (table: (typeof GUEST_COVERAGE_TABLES)[number]) => {
  const config = getTableConfig(table);
  const composite = config.primaryKeys.map((key) => key.columns.map(({ name }) => name));
  return composite.length > 0 ? composite : [config.columns.filter(({ primary }) => primary).map(({ name }) => name)];
};
/** The one migration folder with this suffix; none or several is a failure. */
const onlyMigrationName = (suffix: string) => {
  const folders = readdirSync(migrationRoot).filter((name) => name.endsWith(suffix));
  expect(folders, suffix).toHaveLength(1);
  const [name] = folders;
  if (name === undefined) {
    throw new Error(`Missing migration: ${suffix}`);
  }
  return name;
};
const onlyMigration = (suffix: string) =>
  readFileSync(new URL(`${onlyMigrationName(suffix)}/migration.sql`, migrationRoot), 'utf-8');
/** The statements of the schema and routine migrations that touch a Guest coverage table. */
const coverageStatements = () =>
  ['_guest-coverage-set', '_guest-coverage-routines']
    .flatMap((suffix) => readMigrationStatements(migrationRoot, onlyMigrationName(suffix)))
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

it('locks only the calling seller’s Binding and cannot rewrite the row', () => {
  const routines = readMigrationStatements(migrationRoot, onlyMigrationName('_policy_lifecycle_routines'));
  const lock = routines.find((statement) =>
    statement.trimStart().startsWith('CREATE FUNCTION assortment.lock_binding('),
  );
  expect(lock).toContain(
    "session_user <> 'assortment_runtime' OR p_tenant IS NULL OR p_tenant IS DISTINCT FROM trust.current_tenant_id()",
  );
  expect(lock).toContain('OR p_seller IS NULL OR p_seller IS DISTINCT FROM trust.current_legal_entity_id() THEN');
  expect(lock).toContain("RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501'");
  expect(lock).toContain(
    "pg_advisory_xact_lock(hashtextextended(concat_ws('|', 'binding', p_tenant, p_seller, p_binding), 0))",
  );
  expect(routines.map((statement) => statement.trim())).toContain(
    'REVOKE ALL ON FUNCTION assortment.lock_binding(uuid,uuid,uuid) FROM PUBLIC;',
  );
  expect(ASSORTMENT_REQUEST_DATABASE_GRANTS.routines).toContain('assortment.lock_binding(uuid,uuid,uuid)');
  const binding = ASSORTMENT_REQUEST_DATABASE_GRANTS.tables.find(
    (grant) => grant.table === 'assortment.assortment_applicability_bindings',
  );
  expect(binding?.privileges).toEqual(['select', 'insert']);
  expect(binding?.columns).toBeUndefined();
  expect(migrations()).toContain('CREATE TRIGGER "assortment_bindings_append_only" BEFORE UPDATE OR DELETE');
});
const checkNames = (table: (typeof GUEST_COVERAGE_TABLES)[number]) =>
  getTableConfig(table).checks.map(({ name }) => name);

it('limits lifecycle writes and admission trigger reads to the scoped table owner', () => {
  const configs = ASSORTMENT_TABLES.map(getTableConfig);
  for (const [table, prefix, commands] of lifecycleTables) {
    const config = configs.find(({ name }) => name === table);
    const policies = config?.policies.filter(({ name }) => name.includes('_lifecycle_'));
    expect(
      policies?.map((policy) => ({
        command: policy.for,
        name: policy.name,
        role: policy.to,
        using: policy.using !== undefined,
        withCheck: policy.withCheck !== undefined,
      })),
      table,
    ).toEqual(
      commands.map((command) => ({
        command,
        name: `${prefix}_scope_lifecycle_${command}`,
        role: 'public',
        using: command === 'select',
        withCheck: command === 'insert',
      })),
    );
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
    for (const policy of config.policies) {
      expect(policy.using !== undefined).toBe(policy.for === 'select');
      expect(policy.withCheck !== undefined).toBe(policy.for === 'insert');
    }
  }
  expect(ASSORTMENT_REQUEST_IDENTITY.role).toBe('assortment_runtime');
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
});

it('stores a proof only under the lowercase build and Product spelling PostgreSQL emits', () => {
  const buildId = '0b9f6c1e-7a54-4d1b-9c3e-5f2a8d6e4b10';
  const productId = '7d3e2a9c-1f48-4b6a-8e05-c2b1a9f4d733';
  // The member check compares with build_id::text || ':' || product_ref::text, which is always lowercase.
  const stored = `${buildId}:${productId}`;
  const decodeBuildId = Schema.decodeUnknownSync(GuestCoverageBuildIdSchema);
  expect(guestCoverageProofId(decodeBuildId(buildId), productId)).toBe(stored);
  expect(Schema.is(GuestCoverageBuildIdSchema)('0B9F6C1E-7a54-4D1B-9c3e-5F2A8D6E4B10')).toBe(false);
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
});

it('declares an audience constraint on coverage builds', () => {
  expect(checkNames(guestCoverageBuilds)).toContain('guest_coverage_builds_audience_ck');
});

it('lets a catch-up continue only an existing seal of its own tenant and selling Legal Entity', () => {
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
  }
  expect(ASSORTMENT_REQUEST_DATABASE_GRANTS.routines.filter((routine) => routine.includes('guest_coverage'))).toEqual([
    'assortment.read_guest_coverage_verification(uuid,uuid,jsonb)',
  ]);
});
