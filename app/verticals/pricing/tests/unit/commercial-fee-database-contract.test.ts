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
  it('owns append-only Fee history, exact no-op receipts, and one mutable CAS head', () => {
    expect(feeTables.map((table) => getTableName(table))).toEqual([
      'fees',
      'fee_action_invocation_receipts',
      'fee_revisions',
      'fee_schedule_revisions',
      'fee_schedule_entries',
      'fee_schedule_acknowledgements',
      'fee_schedule_heads',
    ]);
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
    expect(config.columns.map(({ name }) => name)).not.toEqual(
      expect.arrayContaining(['storefront_id', 'shipping_method_id', 'payment_method_id', 'tax_id']),
    );
    expect(config.checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_fees_basis_ck',
        'pricing_fees_boundary_ck',
        'pricing_fees_currency_ck',
        'pricing_fees_family_ck',
        'pricing_fees_variant_ck',
      ]),
    );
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
});
