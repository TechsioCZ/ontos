import { readFileSync } from 'node:fs';

import { Effect } from 'effect';
import { parse } from 'libpg-query';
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

it.effect('limits auth-binding reads to migrated manifest columns', () =>
  Effect.gen(function* authBindings() {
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
    for (const available of [oldColumns, [...oldColumns, 'authentication_namespace_id', 'binding_revision']]) {
      const target = tableGrantTarget('select', grant.columns, available);
      const { stmts } = yield* Effect.promise(() =>
        parse(`GRANT ${target} ON core.principal_auth_bindings TO party_registry_runtime`),
      );
      const stmt = stmts?.[0]?.stmt;
      const privilege = stmt && 'GrantStmt' in stmt ? stmt.GrantStmt.privileges?.[0] : undefined;
      const select = privilege && 'AccessPriv' in privilege ? privilege.AccessPriv : undefined;
      expect(select?.priv_name).toBe('select');
      expect(select?.cols?.map((column) => ('String' in column ? column.String.sval : undefined))).toEqual(
        grant.columns.select.filter((column) => available.includes(column)),
      );
    }
  }),
);

it('never widens an unavailable column grant to a whole-table grant', () => {
  for (const privilege of ['select', 'insert', 'update'] as const) {
    expect(tableGrantTarget(privilege, { [privilege]: ['not_migrated_yet'] }, ['existing_column'])).toBeUndefined();
    expect(tableGrantTarget(privilege, undefined, ['existing_column'])).toBe(privilege);
  }
  expect(tableGrantTarget('delete', undefined, [])).toBe('delete');
});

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
      { privileges: ['select', 'insert'], table: 'price_definition_refusal_receipts' },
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
      { privileges: ['delete', 'insert', 'select', 'update'], table: 'purchase_candidate_admissions' },
      { privileges: ['select', 'insert'], table: 'quantity_tier_revisions' },
      { privileges: ['select', 'insert'], table: 'quantity_tier_schedule_acknowledgements' },
      { privileges: ['select', 'insert'], table: 'quantity_tier_schedule_entries' },
      { privileges: ['select', 'insert', 'update'], table: 'quantity_tier_schedule_heads' },
      { privileges: ['select', 'insert'], table: 'quantity_tier_schedule_revisions' },
      { privileges: ['select', 'insert'], table: 'pricing_commitment_confirmation_issuance_receipts' },
      { privileges: ['select', 'insert'], table: 'quantity_tiers' },
    ]),
  );
  expect(PRICING_RUNTIME_TABLE_GRANTS).toHaveLength(67);
  expect(new Set(PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => table)).size).toBe(
    PRICING_RUNTIME_TABLE_GRANTS.length,
  );
  for (const table of governedReadOnlyTables) {
    expect(PRICING_RUNTIME_TABLE_GRANTS.find((candidate) => candidate.table === table)).toEqual({
      privileges: ['select'],
      table,
    });
  }
  expect(PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => table)).not.toContain('currency_support_revisions');
  expect(PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => table)).not.toContain('price_current_revisions');
  expect(PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => table)).not.toContain('material_evidence_proof_receipts');
  expect(PRICING_RUNTIME_TABLE_GRANTS.map(({ table }) => table)).not.toContain('currency_support_proof_receipts');
  expect(
    PRICING_RUNTIME_TABLE_GRANTS.filter(({ privileges }) => privileges.some((privilege) => privilege === 'delete')),
  ).toEqual([
    { privileges: ['delete', 'insert', 'select', 'update'], table: 'purchase_candidate_admissions' },
    { privileges: ['delete', 'insert', 'select'], table: 'gateway_assertion_redemptions' },
  ]);
});

it('exposes only the governed Pricing routine signatures to the runtime role', () => {
  expect(PRICING_RUNTIME_ROUTINE_SIGNATURES).toEqual(
    expect.arrayContaining([
      'pricing.assess_external_price_source_authority_v1(uuid,uuid,jsonb)',
      'pricing.bind_price_source_provenance_v1(uuid,uuid,uuid,uuid,jsonb)',
      'pricing.catalog_page_currency_proof_v1(uuid,jsonb)',
      'pricing.compensate_tenant_currency_support_recovery_v1(uuid,jsonb)',
      'pricing.define_commercial_fee_v1(uuid,uuid,jsonb)',
      'pricing.define_price_v2(uuid,uuid,jsonb)',
      'pricing.lookup_exact_current_price_v1(uuid,uuid,jsonb)',
      'pricing.lookup_exact_current_price_v2(uuid,uuid,jsonb)',
      'pricing.lookup_exact_current_prices_v1(uuid,uuid,jsonb)',
      'pricing.read_current_quantity_tier_sets_v1(uuid,uuid,jsonb)',
      'pricing.fee_id_for_identity_v1(uuid,uuid,jsonb)',
      'pricing.fee_identity_json_v1(uuid,uuid,uuid)',
      'pricing.price_identity_hash_v1(jsonb,text,text,text,jsonb,numeric,jsonb)',
      'pricing.price_source_provenance_json_v1(uuid,uuid,uuid,uuid)',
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
  expect(PRICING_RUNTIME_ROUTINE_SIGNATURES).toHaveLength(101);
  const signatures = PRICING_RUNTIME_ROUTINE_SIGNATURES.map(normalizedRoutine);
  expect(new Set(signatures).size).toBe(signatures.length);
  for (const helper of [
    'pricing.advance_contractual_discount_set_v1(uuid,uuid,uuid,text)',
    'pricing.advance_fee_set_generation_v1(uuid,uuid,uuid,uuid,text)',
    'pricing.advance_price_candidate_set_generation_v1(uuid,uuid,uuid,uuid,text)',
    'pricing.advance_zero_floor_set_v1(uuid,uuid,text,text)',
    'pricing.execute_price_fee_action_with_result_v1(uuid,uuid,jsonb,text)',
  ]) {
    expect(signatures).not.toContain(helper);
  }
});

it('keeps the receipted ZERO_FLOOR Current-set read runtime-callable while its initializer and unreceipted read stay unreachable', () => {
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
  const migration = readFileSync(
    new URL(
      '../../verticals/pricing/drizzle/20261024100000_pricing_zero_floor_uninitialized_scope_empty/migration.sql',
      import.meta.url,
    ),
    'utf-8',
  ).replaceAll(/\s+/gu, ' ');
  expect(migration).not.toMatch(/\bontos_runtime\b/u);
  expect(migration).toMatch(
    /EXECUTE format\('GRANT EXECUTE ON FUNCTION pricing\.ensure_zero_floor_set_v1\(uuid, *uuid, *text\) TO %I', *current_user\)/u,
  );
});

it.effect('withholds manifest-revoked schemas from the shared runtime role', () =>
  Effect.gen(function* revokedSchemas() {
    expect(legacySharedEntries).toHaveLength(1);
    for (const entry of legacySharedEntries) {
      expect(entry.revokedSchemas).toEqual(['party', 'contacts']);
      const granted = sharedRuntimeGrantedSchemas(entry);
      expect(granted).toContain('core');
      for (const schema of entry.revokedSchemas) {
        expect(granted).not.toContain(schema);
        expect(MANIFEST_MANAGED_SCHEMAS).toContain(schema);
        const revocations = yield* Effect.forEach(sharedRuntimeSchemaRevokeStatements(entry, schema), (sql) =>
          Effect.gen(function* parseRevocation() {
            const { stmts } = yield* Effect.promise(() => parse(sql));
            const stmt = stmts?.[0]?.stmt;
            if (!stmt) {
              return yield* Effect.die('Missing revocation statement');
            }
            const defaults = 'AlterDefaultPrivilegesStmt' in stmt ? stmt.AlterDefaultPrivilegesStmt : undefined;
            const grant = 'GrantStmt' in stmt ? stmt.GrantStmt : defaults?.action;
            expect(grant?.is_grant).not.toBe(true);
            expect(grant?.privileges ?? []).toEqual([]);
            expect(grant?.grantees).toMatchObject([{ RoleSpec: { rolename: 'ontos_runtime' } }]);
            if (defaults) {
              expect(defaults.options).toMatchObject([
                { DefElem: { arg: { List: { items: [{ String: { sval: schema } }] } }, defname: 'schemas' } },
              ]);
            } else {
              expect(grant?.objects).toMatchObject([{ String: { sval: schema } }]);
            }
            return [defaults !== undefined, grant?.objtype];
          }),
        );
        expect(revocations).toEqual([
          [false, 'OBJECT_TABLE'],
          [false, 'OBJECT_SEQUENCE'],
          [false, 'OBJECT_FUNCTION'],
          [false, 'OBJECT_SCHEMA'],
          [true, 'OBJECT_TABLE'],
          [true, 'OBJECT_SEQUENCE'],
          [true, 'OBJECT_FUNCTION'],
        ]);
      }
    }
  }),
);

it('follows the manifest when a schema is withheld from the shared runtime role', () => {
  const [entry] = legacySharedEntries;
  if (entry === undefined) {
    throw new Error('Expected the legacy shared manifest entry');
  }
  const withheld = { ...entry, revokedSchemas: ['catalog'] };
  expect(sharedRuntimeGrantedSchemas(withheld)).not.toContain('catalog');
  expect(sharedRuntimeGrantedSchemas(withheld)).toContain('core');
  expect(sharedRuntimeSchemaRevokeStatements(withheld, 'catalog')).toContain(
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
