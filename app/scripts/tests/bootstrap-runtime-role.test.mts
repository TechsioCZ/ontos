import { readFileSync, readdirSync } from 'node:fs';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  MANIFEST_MANAGED_SCHEMAS,
  explicitEntries,
  legacySharedEntries,
  sharedRuntimeGrantedSchemas,
  sharedRuntimeSchemaRevokeStatements,
  tableGrantTarget,
} from '../postgres/runtime-role-bootstrap.mts';
import { PRICING_RUNTIME_ROUTINE_SIGNATURES, PRICING_RUNTIME_TABLE_GRANTS } from '../postgres/runtime-role-grants.mts';

const databaseScripts = Schema.decodeUnknownSync(
  Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }),
)(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'))).scripts;
// Hand-written owners migrate before portal auth; generated provider verticals follow it, as in the deployed migrator.
const ownerMigrations = [
  'core-runtime',
  'shell-super-app',
  'party-registry',
  'payment-term-catalog',
  'payment',
  'price-group-catalog',
  'commerce-customer-context',
  'commerce-market-catalog',
  'catalog',
  'inventory',
  'availability',
  'pricing',
  'storefront-registry',
  'assortment',
  'tax',
  'privacy',
  'symmy-integration',
  'promotion',
  'communications',
  'content',
  'channel-publication',
];
const generatedOwnerMigrations = [
  'property-portfolio',
  'property-leasing',
  'legal-agreements',
  'work-tasks',
  'workforce',
  'tagging',
  'crm',
  'sales-pipeline',
  'merchandise',
  'facility-operations',
  'sales-insights',
  'finance-billing',
  'crm-activities',
  'projects',
  'commerce-cart',
  'commerce-order',
  'commerce-search',
];
const bootstrapRuntimeRole = 'pnpm db:bootstrap-runtime-role';
const migrate = (owners: readonly string[]) => owners.map((owner) => `pnpm --filter @app/${owner} db:migrate`);

it('migrates every owner between runtime-role bootstraps and grants again after the last owner', () => {
  expect(databaseScripts['db:migrate']).toBe(
    [
      bootstrapRuntimeRole,
      ...migrate(ownerMigrations),
      bootstrapRuntimeRole,
      'pnpm db:portal-auth:migrate',
      ...migrate(generatedOwnerMigrations),
      bootstrapRuntimeRole,
    ].join(' && '),
  );
  expect(databaseScripts['db:bootstrap-runtime-role']).toBe('node ./scripts/postgres/bootstrap-runtime-role.mts');
  expect(databaseScripts['db:portal-auth:migrate']).toBe(
    'node ./scripts/run-optional-commerce-portal-auth-db.mts migrate',
  );
});

const readBootstrapSource = (): string =>
  readFileSync(new URL('../postgres/runtime-role-bootstrap.mts', import.meta.url), 'utf-8');

it('grants only existing auth-binding columns before the namespace migration, then grants the full manifest', () => {
  const grant = explicitEntries
    .find(({ identity }) => identity.role === 'party_registry_runtime')
    ?.grants.tables.find(({ table }) => table === 'core.principal_auth_bindings');
  if (grant?.columns?.select === undefined) {
    throw new Error('Expected the Party request auth-binding column grant');
  }
  const oldColumns = [
    'principal_auth_binding_id',
    'tenant_id',
    'principal_id',
    'provider',
    'provider_subject_id',
    'subject_type',
    'status',
    'created_at',
    'revoked_at',
  ];
  expect(tableGrantTarget('select', grant.columns, oldColumns)).toBe(
    'select ("principal_auth_binding_id", "tenant_id", "principal_id", "subject_type", "status", "revoked_at")',
  );
  expect(
    tableGrantTarget('select', grant.columns, [...oldColumns, 'authentication_namespace_id', 'binding_revision']),
  ).toBe(
    'select ("principal_auth_binding_id", "tenant_id", "principal_id", "authentication_namespace_id", "subject_type", "status", "binding_revision", "revoked_at")',
  );
});

it('never widens an unavailable column grant to a whole-table grant', () => {
  for (const privilege of ['select', 'insert', 'update'] as const) {
    expect(tableGrantTarget(privilege, { [privilege]: ['not_migrated_yet'] }, ['existing_column'])).toBeUndefined();
    expect(tableGrantTarget(privilege, undefined, ['existing_column'])).toBe(privilege);
  }
  expect(tableGrantTarget('delete', undefined, [])).toBe('delete');
});

const pricingMigrationRoot = new URL('../../verticals/pricing/drizzle/', import.meta.url);
const newPricingMigrationEntries = readdirSync(pricingMigrationRoot).filter((entry) =>
  /^(?:20260928103000_|202609281100\d{2}_|20261001164414_|20261001180435_|20261001180624_)/u.test(entry),
);
const orderedPricingMigrationEntries: string[] = [];
for (const entry of newPricingMigrationEntries) {
  const insertionIndex = orderedPricingMigrationEntries.findIndex((candidate) => candidate.localeCompare(entry) > 0);
  if (insertionIndex === -1) {
    orderedPricingMigrationEntries.push(entry);
  } else {
    orderedPricingMigrationEntries.splice(insertionIndex, 0, entry);
  }
}
const newPricingMigrations = orderedPricingMigrationEntries.map((entry) =>
  readFileSync(new URL(`${entry}/migration.sql`, pricingMigrationRoot), 'utf-8'),
);

const normalizedRoutine = (signature: string): string =>
  signature.replaceAll('timestamp with time zone', 'timestamptz').replaceAll(/\s+/gu, '').toLowerCase();

const governedReadOnlyTables = [
  'contractual_discount_action_invocation_receipts',
  'contractual_discount_revisions',
  'contractual_discount_schedule_acknowledgements',
  'contractual_discount_schedule_heads',
  'contractual_discount_set_heads',
  'contractual_discount_set_revisions',
  'contractual_discount_set_roots',
  'contractual_discounts',
  'currency_support_action_result_receipts',
  'fee_set_heads',
  'fee_set_revisions',
  'fee_set_roots',
  'price_candidate_set_heads',
  'price_candidate_set_revisions',
  'price_candidate_set_roots',
  'price_fee_action_invocation_claims',
  'price_fee_action_result_receipts',
  'quantity_tier_action_result_receipts',
  'zero_floor_action_invocation_receipts',
  'zero_floor_authorization_revisions',
  'zero_floor_authorization_schedule_heads',
  'zero_floor_authorizations',
  'zero_floor_governance_approvals',
  'zero_floor_schedule_acknowledgements',
  'zero_floor_set_heads',
  'zero_floor_set_revisions',
  'zero_floor_set_roots',
] as const;
const governedReadOnlyTableSet: ReadonlySet<string> = new Set(governedReadOnlyTables);

const requiredCapture = (match: RegExpExecArray, name: string): string => {
  const capture = match.groups?.[name];
  if (capture === undefined) {
    throw new Error(`Expected SQL grant capture ${name}`);
  }
  return capture;
};

const migrationTableGrants = new Map<string, ReadonlySet<string>>();
const migrationRoutineGrants = new Set<string>();
const migrationRoutineRevokes = new Set<string>();
for (const migration of newPricingMigrations) {
  for (const fragment of migration.matchAll(/\b(?:grant|revoke)\b[^;]*/giu)) {
    const statement = `${fragment[0].trim().replaceAll(/\s+/gu, ' ')};`;
    const tableGrant = /^GRANT (?<privileges>[a-z, ]+) ON TABLE (?<tables>[^;]+) TO "?ontos_runtime"? ?;$/iu.exec(
      statement,
    );
    if (tableGrant !== null) {
      const privileges = new Set(
        requiredCapture(tableGrant, 'privileges')
          .split(',')
          .map((value) => value.trim().toLowerCase()),
      );
      for (const qualifiedName of requiredCapture(tableGrant, 'tables').split(',')) {
        const table = qualifiedName
          .trim()
          .replaceAll('"', '')
          .replace(/^pricing\./u, '');
        migrationTableGrants.set(table, privileges);
      }
      continue;
    }
    const routineGrant =
      /^(?<operation>GRANT|REVOKE) (?:ALL|EXECUTE) ON FUNCTION (?<signature>[^)]+\)) (?:TO|FROM) (?<roles>[^;]+);$/iu.exec(
        statement,
      );
    if (routineGrant !== null && requiredCapture(routineGrant, 'roles').toLowerCase().includes('ontos_runtime')) {
      const signature = normalizedRoutine(requiredCapture(routineGrant, 'signature'));
      if (requiredCapture(routineGrant, 'operation').toUpperCase() === 'GRANT') {
        migrationRoutineGrants.add(signature);
        migrationRoutineRevokes.delete(signature);
      } else {
        migrationRoutineGrants.delete(signature);
        migrationRoutineRevokes.add(signature);
      }
    }
  }
}

it('provisions the exact least-privilege Pricing runtime table surface', () => {
  expect(PRICING_RUNTIME_TABLE_GRANTS).toEqual(
    expect.arrayContaining([
      { privileges: ['select', 'insert'], table: 'currency_support_roots' },
      { privileges: ['select', 'insert'], table: 'currency_support_schedule_entries' },
      { privileges: ['select', 'insert', 'update'], table: 'currency_support_schedule_heads' },
      { privileges: ['select', 'insert'], table: 'currency_support_schedule_revisions' },
      { privileges: ['select', 'insert'], table: 'currency_support_value_revisions' },
      { privileges: ['select', 'insert'], table: 'fee_action_invocation_receipts' },
      { privileges: ['select', 'insert'], table: 'fee_revisions' },
      { privileges: ['select', 'insert'], table: 'external_price_source_authority_grants' },
      { privileges: ['select', 'insert'], table: 'external_price_source_policies' },
      { privileges: ['select', 'insert'], table: 'external_price_source_policy_ends' },
      { privileges: ['select', 'insert'], table: 'price_reduction_declarations' },
      { privileges: ['select', 'insert'], table: 'fee_schedule_acknowledgements' },
      { privileges: ['select', 'insert'], table: 'fee_schedule_entries' },
      { privileges: ['select', 'insert', 'update'], table: 'fee_schedule_heads' },
      { privileges: ['select', 'insert'], table: 'fee_schedule_revisions' },
      { privileges: ['select', 'insert'], table: 'fees' },
      { privileges: ['delete', 'insert', 'select'], table: 'gateway_assertion_redemptions' },
      { privileges: ['select', 'insert'], table: 'price_invocation_receipts' },
      { privileges: ['select', 'insert'], table: 'price_revisions' },
      { privileges: ['select', 'insert'], table: 'price_schedule_acknowledgements' },
      { privileges: ['select', 'insert'], table: 'price_schedule_entries' },
      { privileges: ['select', 'insert', 'update'], table: 'price_schedule_heads' },
      { privileges: ['select', 'insert'], table: 'price_schedule_revisions' },
      { privileges: ['select', 'insert'], table: 'price_source_assertion_deliveries' },
      { privileges: ['select', 'insert'], table: 'price_source_assertions' },
      { privileges: ['select', 'insert'], table: 'prices' },
      { privileges: ['select', 'insert'], table: 'quantity_tier_revisions' },
      { privileges: ['select', 'insert'], table: 'quantity_tier_schedule_acknowledgements' },
      { privileges: ['select', 'insert'], table: 'quantity_tier_schedule_entries' },
      { privileges: ['select', 'insert', 'update'], table: 'quantity_tier_schedule_heads' },
      { privileges: ['select', 'insert'], table: 'quantity_tier_schedule_revisions' },
      { privileges: ['select', 'insert'], table: 'pricing_commitment_confirmation_issuance_receipts' },
      { privileges: ['select', 'insert'], table: 'quantity_tiers' },
    ]),
  );
  expect(PRICING_RUNTIME_TABLE_GRANTS).toHaveLength(65);
  expect(new Set(PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => table)).size).toBe(
    PRICING_RUNTIME_TABLE_GRANTS.length,
  );
  for (const table of governedReadOnlyTables) {
    expect(PRICING_RUNTIME_TABLE_GRANTS.find((candidate) => candidate.table === table)).toEqual({
      privileges: ['select'],
      table,
    });
  }
  for (const [table, privileges] of migrationTableGrants) {
    if (!governedReadOnlyTableSet.has(table)) {
      const plan = PRICING_RUNTIME_TABLE_GRANTS.find((candidate) => candidate.table === table);
      if (plan !== undefined) {
        expect(plan.privileges).toHaveLength(privileges.size);
        for (const privilege of privileges) {
          expect(plan.privileges).toContain(privilege);
        }
      }
    }
  }
  expect(PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => table)).not.toContain('currency_support_revisions');
  expect(PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => table)).not.toContain('price_current_revisions');
  expect(PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => table)).not.toContain('material_evidence_proof_receipts');
  expect(PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => table)).not.toContain('currency_support_proof_receipts');
  expect(PRICING_RUNTIME_TABLE_GRANTS.filter(({ privileges }) => privileges.join(',').includes('delete'))).toEqual([
    { privileges: ['delete', 'insert', 'select'], table: 'gateway_assertion_redemptions' },
  ]);
});

it('exposes only the governed Pricing routine signatures to the runtime role', () => {
  expect(PRICING_RUNTIME_ROUTINE_SIGNATURES).toEqual(
    expect.arrayContaining([
      'pricing.assess_external_price_source_authority_v1(uuid,uuid,jsonb)',
      'pricing.bind_price_source_provenance_v1(uuid,uuid,uuid,uuid,jsonb)',
      'pricing.compensate_tenant_currency_support_recovery_v1(uuid,jsonb)',
      'pricing.define_commercial_fee_v1(uuid,uuid,jsonb)',
      'pricing.define_price_v2(uuid,uuid,jsonb)',
      'pricing.lookup_exact_current_price_v1(uuid,uuid,jsonb)',
      'pricing.lookup_exact_current_price_v2(uuid,uuid,jsonb)',
      'pricing.fee_id_for_identity_v1(uuid,uuid,jsonb)',
      'pricing.fee_identity_json_v1(uuid,uuid,uuid)',
      'pricing.price_source_provenance_json_v1(uuid,uuid,uuid,uuid)',
      'pricing.quantity_tier_id_for_identity_v1(uuid,uuid,jsonb)',
      'pricing.quantity_tier_identity_json_v1(uuid,uuid,uuid)',
      'pricing.read_commercial_fee_schedule_v1(uuid,uuid,jsonb)',
      'pricing.read_current_commercial_fee_v1(uuid,uuid,jsonb)',
      'pricing.read_current_quantity_tier_v1(uuid,uuid,jsonb)',
      'pricing.read_current_supported_currencies(uuid,uuid,jsonb)',
      'pricing.read_current_zero_floor_authorization_set_for_query_v1(uuid,uuid,jsonb)',
      'pricing.read_current_zero_floor_authorization_set_v1(uuid,uuid,jsonb)',
      'pricing.read_current_price_definition_v1(uuid,uuid,uuid)',
      'pricing.read_price_group_source_prices_v1(uuid,uuid,jsonb)',
      'pricing.read_price_schedule_v1(uuid,uuid,jsonb)',
      'pricing.read_quantity_tier_schedule_v1(uuid,uuid,jsonb)',
      'pricing.read_tenant_currency_support_v1(uuid,jsonb)',
      'pricing.read_tenant_supported_currencies_v2(uuid,uuid,jsonb)',
      'pricing.revalidate_tenant_currency_support_v1(uuid)',
      'pricing.revise_price_v2(uuid,uuid,jsonb)',
      'pricing.revise_commercial_fee_v1(uuid,uuid,jsonb)',
      'pricing.scheduled_fee_revision_json_v1(uuid,uuid,uuid,uuid,timestamp with time zone,timestamp with time zone)',
      'pricing.scheduled_quantity_tier_revision_json_v1(uuid,uuid,uuid,uuid,timestamp with time zone,timestamp with time zone)',
      'pricing.set_supported_currencies(uuid,uuid,jsonb)',
      'pricing.set_tenant_currency_support_v1(uuid,jsonb)',
      'pricing.store_external_price_source_authority_grant_v1(uuid,uuid,jsonb)',
      'pricing.store_external_price_source_policy_v1(uuid,uuid,jsonb)',
      'pricing.end_external_price_source_policy_v1(uuid,uuid,jsonb)',
    ]),
  );
  expect(PRICING_RUNTIME_ROUTINE_SIGNATURES).toHaveLength(94);
  const signatures = PRICING_RUNTIME_ROUTINE_SIGNATURES.map(normalizedRoutine);
  expect(new Set(signatures).size).toBe(signatures.length);
  for (const signature of migrationRoutineGrants) {
    expect(signatures).toContain(signature);
  }
  for (const signature of migrationRoutineRevokes) {
    expect(signatures).not.toContain(signature);
  }
  for (const helper of [
    'pricing.advance_contractual_discount_set_v1(uuid,uuid,uuid,text)',
    'pricing.advance_fee_set_generation_v1(uuid,uuid,uuid,uuid,text)',
    'pricing.advance_price_candidate_set_generation_v1(uuid,uuid,uuid,uuid,text)',
    'pricing.advance_zero_floor_set_v1(uuid,uuid,text,text)',
    'pricing.ensure_zero_floor_set_v1(uuid,uuid,text)',
    'pricing.execute_price_fee_action_with_result_v1(uuid,uuid,jsonb,text)',
  ]) {
    expect(signatures).not.toContain(helper);
  }
});

it('keeps the receipted ZERO_FLOOR Current-set read runtime-callable while its initializer and unreceipted read stay unreachable', () => {
  const uninitializedScopeMigration = readFileSync(
    new URL('20261024100000_pricing_zero_floor_uninitialized_scope_empty/migration.sql', pricingMigrationRoot),
    'utf-8',
  );
  const signatures = PRICING_RUNTIME_ROUTINE_SIGNATURES.map(normalizedRoutine);

  for (const runtimeRoutine of [
    'pricing.read_current_zero_floor_authorization_set_v1(uuid,uuid,jsonb)',
    'pricing.read_current_zero_floor_authorization_set_for_query_v1(uuid,uuid,jsonb)',
  ]) {
    expect(signatures).toContain(runtimeRoutine);
  }
  for (const protectedRoutine of [
    'pricing.ensure_zero_floor_set_v1(uuid,uuid,text)',
    'pricing.read_current_zero_floor_authorization_set_unreceipted_v1(uuid,uuid,jsonb)',
  ]) {
    expect(signatures).not.toContain(protectedRoutine);
  }
  // The migration lets only the receipted read's owner call the initializer; the runtime plan is bootstrap-owned.
  expect(uninitializedScopeMigration).not.toMatch(/\bontos_runtime\b/u);
  expect(uninitializedScopeMigration).toContain(
    "EXECUTE format('GRANT EXECUTE ON FUNCTION pricing.ensure_zero_floor_set_v1(uuid,uuid,text) TO %I', current_user);",
  );
});

it('revokes broad Pricing access before applying the exact table and routine plans', () => {
  const bootstrap = readBootstrapSource();

  expect(bootstrap).toContain('revoke all on schema pricing from public, ontos_runtime');
  expect(bootstrap).toContain(`revoke all on table \${qualifiedTable} from public, ontos_runtime`);
  expect(bootstrap).toContain(`revoke all on function \${signature} from public, ontos_runtime`);
  expect(bootstrap).toContain(`grant \${privileges.join(', ')} on table \${qualifiedTable} to ontos_runtime`);
  expect(bootstrap).toContain(`grant execute on function \${signature} to ontos_runtime`);
  expect(bootstrap).not.toMatch(/all tables in schema pricing/u);
  expect(bootstrap).not.toMatch(/default privileges in schema pricing/u);
});

it('restores read-only Application Composition authority privileges after blanket Core grants', () => {
  const bootstrap = readBootstrapSource();
  const broadGrant = bootstrap.indexOf('grant select, insert, update, delete on all tables in schema');
  const authorityRevoke = bootstrap.indexOf(
    'revoke all on table core.application_composition_authority from public, ontos_runtime',
  );
  const authorityGrant = bootstrap.indexOf(
    'grant select on table core.application_composition_authority to ontos_runtime',
  );
  expect(broadGrant).toBeGreaterThan(-1);
  expect(authorityRevoke).toBeGreaterThan(broadGrant);
  expect(authorityGrant).toBeGreaterThan(authorityRevoke);
  const durableRevoke = bootstrap.indexOf(
    'revoke all on table core.application_composition_durable_work from public, ontos_runtime',
  );
  const durableGrant = bootstrap.indexOf(
    'grant select on table core.application_composition_durable_work to ontos_runtime',
  );
  expect(durableRevoke).toBeGreaterThan(broadGrant);
  expect(durableGrant).toBeGreaterThan(durableRevoke);
  const resolutionRevoke = bootstrap.indexOf(
    'revoke all on table core.outbox_delivery_resolutions from public, ontos_runtime',
  );
  const resolutionGrant = bootstrap.indexOf('grant select on table core.outbox_delivery_resolutions to ontos_runtime');
  expect(resolutionRevoke).toBeGreaterThan(broadGrant);
  expect(resolutionGrant).toBeGreaterThan(resolutionRevoke);
  expect(bootstrap).toContain(
    'revoke all on function core.track_application_composition_durable_work(text,text,text,boolean) from public, ontos_runtime',
  );
});

it('withholds every manifest-revoked schema from the shared runtime role, including future objects', () => {
  expect(legacySharedEntries).toHaveLength(1);
  for (const entry of legacySharedEntries) {
    expect(entry.revokedSchemas).toEqual(['party', 'contacts']);
    const granted = sharedRuntimeGrantedSchemas(entry);
    expect(granted).toContain('core');
    for (const schema of entry.revokedSchemas) {
      expect(granted).not.toContain(schema);
      expect(MANIFEST_MANAGED_SCHEMAS).toContain(schema);
      expect(sharedRuntimeSchemaRevokeStatements(entry, schema)).toEqual([
        `revoke all on all tables in schema "${schema}" from "ontos_runtime"`,
        `revoke all on all sequences in schema "${schema}" from "ontos_runtime"`,
        `revoke all on all functions in schema "${schema}" from "ontos_runtime"`,
        `revoke all on schema "${schema}" from "ontos_runtime"`,
        `alter default privileges in schema "${schema}" revoke all on tables from "ontos_runtime"`,
        `alter default privileges in schema "${schema}" revoke all on sequences from "ontos_runtime"`,
        `alter default privileges in schema "${schema}" revoke all on functions from "ontos_runtime"`,
      ]);
    }
  }
});

it('follows the manifest when a schema is withheld from the shared runtime role', () => {
  const [entry] = legacySharedEntries;
  if (entry === undefined) {
    throw new Error('Expected the legacy shared manifest entry');
  }
  const withheld = { ...entry, revokedSchemas: ['catalog'] };
  expect(sharedRuntimeGrantedSchemas(withheld)).not.toContain('catalog');
  expect(sharedRuntimeGrantedSchemas(withheld)).toContain('core');
  expect(sharedRuntimeSchemaRevokeStatements(withheld, 'catalog')[3]).toBe(
    'revoke all on schema "catalog" from "ontos_runtime"',
  );
});

it('strips every explicit role from the trust schema and every schema the manifest assigns or withholds', () => {
  expect(MANIFEST_MANAGED_SCHEMAS).toContain('trust');
  expect(MANIFEST_MANAGED_SCHEMAS).not.toContain('public');
  for (const { grants } of explicitEntries) {
    for (const schema of grants.schemas.filter((name) => name !== 'public')) {
      expect(MANIFEST_MANAGED_SCHEMAS).toContain(schema);
    }
  }
  expect(new Set(MANIFEST_MANAGED_SCHEMAS).size).toBe(MANIFEST_MANAGED_SCHEMAS.length);
});

it('preserves the DEMO shared-runtime owners while excluding Party and Contacts', () => {
  const [entry] = legacySharedEntries;
  if (entry === undefined) {
    throw new Error('Expected the shared runtime manifest entry');
  }
  expect(sharedRuntimeGrantedSchemas(entry)).toEqual([
    'core',
    'auth',
    'catalog',
    'inventory',
    'tax',
    'privacy',
    'property_portfolio',
    'property_leasing',
    'legal_agreements',
    'work_tasks',
    'demo_workforce',
    'demo_tagging',
    'demo_crm',
    'demo_sales_pipeline',
    'demo_merchandise',
    'demo_email',
    'facility_operations',
    'demo_sales_insights',
    'finance_billing',
    'crm_activities',
    'projects',
  ]);
});
