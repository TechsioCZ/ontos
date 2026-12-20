// @effect-diagnostics nodeBuiltinImport:off -- Migration contract reads checked-in Pricing SQL; expires: 2027-03-31.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';

import {
  feeActionInvocationReceipts,
  feeRevisions,
  fees,
  feeScheduleAcknowledgements,
  feeScheduleEntries,
  feeScheduleHeads,
  feeScheduleRevisions,
  PRICING_TABLE_INVENTORY,
} from '../../src/database/schema.ts';

const storageMigration = readFileSync(
  fileURLToPath(new URL('../../drizzle/20260927210436_pricing_commercial_fees_v1/migration.sql', import.meta.url)),
  'utf-8',
);
const runtimeMigration = readFileSync(
  fileURLToPath(
    new URL('../../drizzle/20260927210440_pricing_commercial_fee_runtime_v1/migration.sql', import.meta.url),
  ),
  'utf-8',
);
const managementV3Migration = readFileSync(
  fileURLToPath(
    new URL('../../drizzle/20260927221600_pricing_commercial_fee_management_v3/migration.sql', import.meta.url),
  ),
  'utf-8',
);

const feeTables = [
  fees,
  feeActionInvocationReceipts,
  feeRevisions,
  feeScheduleRevisions,
  feeScheduleEntries,
  feeScheduleAcknowledgements,
  feeScheduleHeads,
] as const;

describe('Pricing Commercial Fee database contract', () => {
  it('includes all Fee tables in the inventory with Tenant and legal-entity RLS', () => {
    expect(PRICING_TABLE_INVENTORY).toEqual(expect.arrayContaining(feeTables.map((table) => getTableName(table))));
    for (const table of feeTables) {
      const config = getTableConfig(table);
      expect(config.enableRLS, `${config.name} must enable RLS`).toBe(true);
      expect(config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
      expect(config.columns.some(({ name, notNull }) => name === 'legal_entity_id' && notNull)).toBe(true);
      expect(config.policies).toHaveLength(4);
    }
  });

  it('keys one exact Variant Fee by family, SLE, Channel, Market, basis, Unit, and currency', () => {
    const config = getTableConfig(fees);
    const identity = config.uniqueConstraints.find(({ name }) => name === 'pricing_fees_identity_uk');

    expect(identity?.columns.map(({ name }) => name)).toEqual([
      'tenant_id',
      'legal_entity_id',
      'family',
      'variant_ref',
      'channel_id',
      'market_id',
      'calculation_basis',
      'basis_quantity',
      'unit_ref',
      'currency_code',
      'monetary_boundary',
    ]);
    expect(identity?.nullsNotDistinct).toBe(true);
  });

  it('keeps configured amounts non-negative, currency-bound, and immutable with lineage', () => {
    const config = getTableConfig(feeRevisions);

    expect(config.foreignKeys.map((foreignKey) => foreignKey.getName())).toEqual(
      expect.arrayContaining([
        'pricing_fee_revisions_corrected_fk',
        'pricing_fee_revisions_currency_fk',
        'pricing_fee_revisions_fee_fk',
        'pricing_fee_revisions_previous_fk',
      ]),
    );
    expect(config.checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_fee_revisions_amount_ck',
        'pricing_fee_revisions_currency_ck',
        'pricing_fee_revisions_lineage_ck',
        'pricing_fee_revisions_number_ck',
      ]),
    );
    expect(
      config.policies.find(({ name }) => name === 'pricing_fee_revisions_scope_update')?.using?.queryChunks,
    ).toBeDefined();
    expect(config.columns.map(({ name }) => name)).toContain('catalog_target_evidence');
    expect(config.checks.map(({ name }) => name)).toContain('pricing_fee_revisions_catalog_evidence_ck');
    expect(storageMigration).toContain('CHECK ("amount" >= 0)');
  });

  it('models versioned half-open schedules, acknowledgement evidence, and one CAS head', () => {
    expect(getTableConfig(feeScheduleEntries).checks.map(({ name }) => name)).toContain(
      'pricing_fee_schedule_entries_period_ck',
    );
    expect(getTableConfig(feeScheduleEntries).foreignKeys.map((foreignKey) => foreignKey.getName())).toEqual(
      expect.arrayContaining(['pricing_fee_schedule_entries_revision_fk', 'pricing_fee_schedule_entries_schedule_fk']),
    );
    expect(getTableConfig(feeScheduleAcknowledgements).checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_fee_schedule_acknowledgements_fingerprint_ck',
        'pricing_fee_schedule_acknowledgements_payload_ck',
      ]),
    );
    expect(getTableConfig(feeScheduleHeads).uniqueConstraints.map(({ name }) => name)).toContain(
      'pricing_fee_schedule_heads_fee_uk',
    );
    expect(getTableConfig(feeScheduleRevisions).columns.map(({ name }) => name)).toContain('command_fingerprint');
    expect(getTableConfig(feeScheduleRevisions).checks.map(({ name }) => name)).toContain(
      'pricing_fee_schedule_revisions_command_fingerprint_ck',
    );
    expect(getTableConfig(feeActionInvocationReceipts).uniqueConstraints.map(({ name }) => name)).toContain(
      'pricing_fee_action_invocation_receipts_invocation_uk',
    );
  });

  it('grants the runtime access to the scoped Fee routines', () => {
    for (const routine of [
      'define_commercial_fee_v1',
      'read_commercial_fee_schedule_v1',
      'read_current_commercial_fee_v1',
      'revise_commercial_fee_v1',
    ]) {
      expect(runtimeMigration).toContain(
        `GRANT EXECUTE ON FUNCTION pricing.${routine}(uuid, uuid, jsonb) TO ontos_runtime`,
      );
    }
    expect(managementV3Migration).toContain(
      'GRANT EXECUTE ON FUNCTION pricing.manage_commercial_fee_revision_v1(uuid, uuid, jsonb) TO ontos_runtime',
    );
  });
});
