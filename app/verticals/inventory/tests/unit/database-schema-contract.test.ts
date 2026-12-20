import { readdirSync, readFileSync } from 'node:fs';

import { getTableConfig } from 'drizzle-orm/pg-core';
import { Array as EffectArray, Order } from 'effect';
import { expect, it } from 'effect-rstest';

import { compareInventoryCatalog } from '../../src/database/catalog.ts';
import {
  INVENTORY_GOVERNED_TABLES,
  INVENTORY_SCHEMA_NAME,
  INVENTORY_TABLE_INVENTORY,
  INVENTORY_TABLES,
  inventoryGatewayAssertionRedemptions,
} from '../../src/database/schema.ts';
import { inventoryBindingCorrectionReconciliations } from '../../src/persistence/binding-correction-impact-table.ts';
import { inventoryEffectLedgerExactScopeContract } from '../../src/persistence/inventory-effect-ledger-table.ts';
import { inventoryObligationRequirements } from '../../src/persistence/inventory-obligation-table.ts';
import { inventoryStockItems } from '../../src/persistence/stock-item-table.ts';

it('owns thirty-eight governed Inventory tables and one exact pre-Tenant ingress receipt store', () => {
  expect(INVENTORY_SCHEMA_NAME).toBe('inventory');
  expect(INVENTORY_TABLE_INVENTORY).toEqual([
    'backend_configurations',
    'binding_correction_reconciliations',
    'catalog_to_stock_binding_history',
    'catalog_to_stock_bindings',
    'commitment_protection_history',
    'commitment_protections',
    'effect_ledger',
    'effect_ledger_history',
    'external_stock_correlations',
    'gateway_assertion_redemptions',
    'obligation_allocations',
    'obligation_requirements',
    'obligations',
    'physical_stock_effects',
    'reservation_confirmation_history',
    'reservation_confirmations',
    'reservation_create_effects',
    'reservation_release_effect_history',
    'reservation_release_effects',
    'reservation_shortage_impact_decisions',
    'reservation_shortage_impacts',
    'source_assertion_coverage',
    'source_assertions',
    'source_conflict_revisions',
    'source_import_ledger',
    'source_provisioning_policies',
    'source_provisioning_policy_locations',
    'source_stock_item_provisionings',
    'stock_correction_open_reconciliations',
    'stock_correction_source_evidence',
    'stock_correction_source_evidence_coverage',
    'stock_correction_source_evidence_current',
    'stock_corrections',
    'stock_items',
    'stock_location_revisions',
    'stock_locations',
    'stock_positions',
    'stock_sharing_eligibilities',
    'stock_sharing_eligibility_history',
  ]);
  expect(
    EffectArray.sort(
      INVENTORY_TABLES.map((table) => {
        const config = getTableConfig(table);
        return `${config.schema}.${config.name}`;
      }),
      Order.String,
    ),
  ).toEqual(INVENTORY_TABLE_INVENTORY.map((name) => `inventory.${name}`));
  expect(INVENTORY_GOVERNED_TABLES).toHaveLength(38);
  const ingress = getTableConfig(inventoryGatewayAssertionRedemptions);
  expect(ingress.enableRLS).toBe(false);
  expect(ingress.columns.map((column) => column.name)).toEqual([
    'audience',
    'expires_at',
    'issuer',
    'jti',
    'redeemed_at',
  ]);
  expect(ingress.uniqueConstraints[0]?.columns.map((column) => column.name)).toEqual(['issuer', 'audience', 'jti']);
  expect(ingress.checks.map((check) => check.name)).toEqual(['inventory_gateway_redemptions_audience_ck']);
  for (const table of INVENTORY_GOVERNED_TABLES) {
    const config = getTableConfig(table);
    expect(config.enableRLS, `${config.name} must enable RLS`).toBe(true);
    expect(config.columns.some((column) => column.name === 'tenant_id' && column.notNull)).toBe(true);
    expect(config.policies.map((policy) => policy.for)).toEqual(['select', 'insert', 'update', 'delete']);
    expect(config.policies.every((policy) => policy.to === 'ontos_runtime')).toBe(true);
  }
});

it('owns deterministic binding-impact lookup and one durable committed mismatch observation per Requirement', () => {
  const requirementConfig = getTableConfig(inventoryObligationRequirements);
  expect(requirementConfig.indexes.map(({ config }) => config.name)).toContain(
    'inventory_obligation_requirements_binding_impact_idx',
  );

  const reconciliationConfig = getTableConfig(inventoryBindingCorrectionReconciliations);
  expect(reconciliationConfig.indexes.map(({ config }) => config.name)).toEqual([
    'inventory_binding_correction_reconciliations_scope_id_uk',
    'inventory_binding_correction_reconciliations_observation_uk',
    'inventory_binding_correction_reconciliations_open_idx',
  ]);
  expect(reconciliationConfig.foreignKeys.map((key) => key.getName())).toEqual([
    'inventory_binding_correction_reconciliations_requirement_fk',
    'inventory_binding_correction_reconciliations_historical_item_fk',
    'inventory_binding_correction_reconciliations_current_item_fk',
  ]);
  expect(reconciliationConfig.checks.map(({ name }) => name)).toEqual([
    'inventory_binding_correction_reconciliations_meaning_ck',
  ]);
});

it('allows historical Stock Items to coexist while keeping one Current item per exact meaning and Tenant', () => {
  const stockItemConfig = getTableConfig(inventoryStockItems);
  const exactMeaningIndex = stockItemConfig.indexes.find(
    ({ config }) => config.name === 'inventory_stock_items_exact_meaning_uk',
  );

  expect(exactMeaningIndex?.config.unique).toBe(true);
  expect(exactMeaningIndex?.config.where?.queryChunks).toBeDefined();
  expect(exactMeaningIndex?.config.columns).toHaveLength(2);
});

it('exact Inventory catalog comparison rejects missing and unexpected tables', () => {
  const exact = INVENTORY_TABLE_INVENTORY.map((table) => `inventory.${table}`);
  expect(compareInventoryCatalog(exact)).toEqual({ missing: [], unexpected: [] });
  expect(compareInventoryCatalog(exact.slice(1))).toEqual({
    missing: ['inventory.backend_configurations'],
    unexpected: [],
  });
  expect(compareInventoryCatalog([...exact, 'inventory.unowned'])).toEqual({
    missing: [],
    unexpected: ['inventory.unowned'],
  });
});

it('reserves no unused effect ledger intents', () => {
  expect(inventoryEffectLedgerExactScopeContract.currentIntentKinds).toEqual([
    'RESERVATION_CREATE',
    'RESERVATION_RELEASE',
    'ESTABLISH_COMMITMENT_PROTECTION',
    'PHYSICAL_RECEIPT',
    'PHYSICAL_ISSUE',
  ]);
  expect(inventoryEffectLedgerExactScopeContract.reservedKinds).toEqual([]);
});

it('uses PostgreSQL GREATEST in the active deferred shortage decision check', () => {
  const migrations = new URL('../../drizzle/', import.meta.url);
  const decisionCheckDefinition =
    /CREATE (?:OR REPLACE )?FUNCTION "inventory"\."verify_reservation_shortage_impact_decisions"\(/u;
  const folders = EffectArray.sort(readdirSync(migrations), Order.String);
  const latestDecisionCheck = EffectArray.reverse(folders)
    .filter((folder) => /^\d{14}_/u.test(folder))
    .map((folder) => readFileSync(new URL(`${folder}/migration.sql`, migrations), 'utf-8'))
    .find((migration) => decisionCheckDefinition.test(migration));
  expect(latestDecisionCheck).toContain('<= GREATEST(impact.available_amount - impact.fenced_amount, 0)');
});
