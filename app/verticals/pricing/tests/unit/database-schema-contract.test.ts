// @effect-diagnostics nodeBuiltinImport:off -- Validate Drizzle snapshot ancestry and migration presence; expires: 2027-03-31.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  contractualDiscountActionInvocationReceipts,
  currencySupportProofReceipts,
  currencySupportRecoveryCompensationReceipts,
  currencySupportRevisions,
  currencySupportRoots,
  currencySupportScheduleEntries,
  currencySupportScheduleHeads,
  currencySupportScheduleRevisions,
  currencySupportValueRevisions,
  externalPriceSourcePolicies,
  externalPriceSourcePolicyEnds,
  feeSetHeads,
  feeSetRevisions,
  feeSetRoots,
  materialEvidenceProofReceipts,
  priceCandidateSetHeads,
  priceCandidateSetRevisions,
  priceCandidateSetRoots,
  priceCurrentRevisions,
  priceFeeActionInvocationClaims,
  priceFeeActionResultReceipts,
  priceInvocationReceipts,
  priceRevisions,
  priceScheduleAcknowledgements,
  priceScheduleEntries,
  priceScheduleHeads,
  priceScheduleRevisions,
  priceSourceAssertionDeliveries,
  priceSourceAssertions,
  prices,
  PRICING_SCHEMA_NAME,
  PRICING_TABLE_INVENTORY,
  PRICING_TABLES,
  quantityTierRevisions,
  quantityTierSetHeads,
  quantityTierSetRevisions,
  quantityTierSetRoots,
  quantityTierScheduleAcknowledgements,
  quantityTierScheduleEntries,
  quantityTierScheduleHeads,
  quantityTierScheduleRevisions,
  quantityTiers,
  zeroFloorActionInvocationReceipts,
} from '../../src/database/schema.ts';

const DrizzleSnapshotIdSchema = Schema.String.pipe(Schema.brand('DrizzleSnapshotId'));
const DrizzleSnapshotHeaderSchema = Schema.Struct({
  dialect: Schema.String,
  id: DrizzleSnapshotIdSchema,
  prevIds: Schema.Array(DrizzleSnapshotIdSchema),
  version: Schema.String,
});

const pricingMigrationRoot = new URL('../../drizzle/', import.meta.url);
const pricingMigrationFolders = readdirSync(pricingMigrationRoot, { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isDirectory() &&
      /^\d{14}_/u.test(entry.name) &&
      (existsSync(new URL(`${entry.name}/migration.sql`, pricingMigrationRoot)) ||
        existsSync(new URL(`${entry.name}/snapshot.json`, pricingMigrationRoot))),
  )
  .map((entry) => entry.name)
  .toSorted();

const pricingMigrationHistory = pricingMigrationFolders.map((folder) => ({
  folder,
  migrationBytes: statSync(new URL(`${folder}/migration.sql`, pricingMigrationRoot)).size,
  snapshot: Schema.decodeSync(Schema.fromJsonString(DrizzleSnapshotHeaderSchema))(
    readFileSync(new URL(`${folder}/snapshot.json`, pricingMigrationRoot), 'utf-8'),
  ),
}));
const rootSnapshotId = '00000000-0000-0000-0000-000000000000';

const assertPricingMigrationHistory = (history: readonly (typeof pricingMigrationHistory)[number][]) => {
  const snapshotIds = new Set<string>([rootSnapshotId]);
  const parentIds = new Set<string>();
  let headSnapshotId = rootSnapshotId;

  expect(history.length, 'Pricing must own migration history').toBeGreaterThan(0);
  for (const { folder, migrationBytes, snapshot } of history) {
    expect(migrationBytes, `${folder} must contain migration SQL`).toBeGreaterThan(0);
    expect(snapshot.version, `${folder} must use the Drizzle v1 snapshot format`).toBe('8');
    expect(snapshot.dialect, `${folder} must target PostgreSQL`).toBe('postgres');
    expect(snapshot.prevIds.length, `${folder} must follow an earlier Pricing snapshot`).toBeGreaterThan(0);
    expect(new Set(snapshot.prevIds).size, `${folder} must not repeat a parent snapshot ID`).toBe(
      snapshot.prevIds.length,
    );
    for (const prevId of snapshot.prevIds) {
      expect(snapshotIds.has(prevId), `${folder} must follow an earlier Pricing snapshot`).toBe(true);
      parentIds.add(prevId);
    }
    expect(snapshotIds.has(snapshot.id), `${folder} must own a unique snapshot ID`).toBe(false);

    snapshotIds.add(snapshot.id);
    headSnapshotId = snapshot.id;
  }
  expect(
    [...snapshotIds].filter((id) => !parentIds.has(id)),
    'every fork must be joined so the latest folder is the only head',
  ).toEqual([headSnapshotId]);
};

const migrationHistoryFixture = (id: string, prevIds: readonly string[]) => ({
  folder: id,
  migrationBytes: 1,
  snapshot: Schema.decodeUnknownSync(DrizzleSnapshotHeaderSchema)({
    dialect: 'postgres',
    id,
    prevIds,
    version: '8',
  }),
});

describe('Pricing Drizzle migration history contract', () => {
  it('owns one complete v1 snapshot history with a single head across every migration folder', () => {
    assertPricingMigrationHistory(pricingMigrationHistory);
  });

  const first = migrationHistoryFixture('first', [rootSnapshotId]);
  const left = migrationHistoryFixture('left', [first.snapshot.id]);
  const right = migrationHistoryFixture('right', [first.snapshot.id]);
  const join = migrationHistoryFixture('join', [left.snapshot.id, right.snapshot.id]);

  it('accepts a linear history', () => {
    assertPricingMigrationHistory([first, left]);
  });

  it('accepts both branches only after their explicit join', () => {
    assertPricingMigrationHistory([first, left, right, join]);
  });

  it('rejects an unjoined fork', () => {
    expect(() => assertPricingMigrationHistory([first, left, right])).toThrow();
  });

  it('rejects a duplicate snapshot id', () => {
    expect(() =>
      assertPricingMigrationHistory([first, migrationHistoryFixture(first.snapshot.id, [first.snapshot.id])]),
    ).toThrow();
  });

  it('rejects a parent that does not exist', () => {
    expect(() => assertPricingMigrationHistory([first, migrationHistoryFixture('orphan', ['missing'])])).toThrow();
  });

  it('rejects a repeated parent', () => {
    expect(() =>
      assertPricingMigrationHistory([
        first,
        migrationHistoryFixture('repeated-parent', [first.snapshot.id, first.snapshot.id]),
      ]),
    ).toThrow();
  });

  it('rejects a second head after a join', () => {
    expect(() =>
      assertPricingMigrationHistory([
        first,
        left,
        right,
        join,
        migrationHistoryFixture('second-head', [first.snapshot.id]),
      ]),
    ).toThrow();
  });

  it('rejects a parent from a later folder', () => {
    expect(() => assertPricingMigrationHistory([first, join, left, right])).toThrow();
  });

  it('rejects a snapshot without a parent', () => {
    expect(() => assertPricingMigrationHistory([migrationHistoryFixture('disconnected', [])])).toThrow();
  });
});

describe('standing Price source policy history', () => {
  it('ties the unique end to its immutable parent in both scope dimensions', () => {
    const policies = getTableConfig(externalPriceSourcePolicies);
    const ends = getTableConfig(externalPriceSourcePolicyEnds);
    const scopeAndPolicy = ['tenant_id', 'legal_entity_id', 'policy_id'];
    expect(ends.primaryKeys.map(({ columns }) => columns.map(({ name }) => name))).toEqual([scopeAndPolicy]);
    const [parent] = ends.foreignKeys.map((key) => key.reference());
    expect(parent?.foreignTable).toBe(externalPriceSourcePolicies);
    expect(parent?.columns.map(({ name }) => name)).toEqual(scopeAndPolicy);
    expect(parent?.foreignColumns.map(({ name }) => name)).toEqual(scopeAndPolicy);
    expect(policies.enableRLS && ends.enableRLS).toBe(true);
  });
});

describe('Pricing exact Price identity lookup contract', () => {
  it('finds an exact key by one leakproof hash, which row-level security lets PostgreSQL look up in an index', () => {
    expect(getTableConfig(prices).indexes.map(({ config }) => config.name)).toContain(
      'pricing_prices_identity_lookup_idx',
    );
    expect(getTableConfig(priceCandidateSetRoots).indexes.map(({ config }) => config.name)).toContain(
      'pricing_price_candidate_set_roots_origin_idx',
    );
    const migration = readFileSync(
      new URL('20261224121310_pricing-price-identity-lookup/migration.sql', pricingMigrationRoot),
      'utf-8',
    );
    // Without its SET clause PostgreSQL inlines the function into non-leakproof parts and scans the whole Tenant again.
    expect(migration).toMatch(/IMMUTABLE LEAKPROOF PARALLEL SAFE\nSET search_path TO 'pg_catalog', 'pg_temp'/u);
  });
});

describe('Pricing currency support database contract', () => {
  it('preserves qualified legacy history and owns one canonical Tenant root with immutable schedules', () => {
    expect(PRICING_SCHEMA_NAME).toBe('pricing');
    expect(PRICING_TABLE_INVENTORY).toContain('currency_support_revisions');
    expect(getTableName(currencySupportRevisions)).toBe('currency_support_revisions');
    expect(
      [
        currencySupportRoots,
        currencySupportScheduleEntries,
        currencySupportScheduleHeads,
        currencySupportScheduleRevisions,
        currencySupportValueRevisions,
      ].map(getTableName),
    ).toEqual([
      'currency_support_roots',
      'currency_support_schedule_entries',
      'currency_support_schedule_heads',
      'currency_support_schedule_revisions',
      'currency_support_value_revisions',
    ]);
    expect(getTableConfig(currencySupportRoots).uniqueConstraints.map(({ name }) => name)).toContain(
      'pricing_currency_support_roots_tenant_uk',
    );
    expect(getTableConfig(currencySupportScheduleHeads).uniqueConstraints.map(({ name }) => name)).toContain(
      'pricing_currency_support_heads_tenant_uk',
    );
  });

  it('enables RLS on Tenant-only currency support tables', () => {
    for (const table of [
      currencySupportRoots,
      currencySupportScheduleEntries,
      currencySupportScheduleHeads,
      currencySupportScheduleRevisions,
      currencySupportValueRevisions,
    ]) {
      const config = getTableConfig(table);
      expect(config.enableRLS, `${config.name} must enable RLS`).toBe(true);
      expect(config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
      expect(config.columns.some(({ name }) => name === 'legal_entity_id')).toBe(false);
    }
  });

  it('scopes recovery compensation receipts to their commit and schedule', () => {
    const receipt = getTableConfig(currencySupportRecoveryCompensationReceipts);

    expect(receipt.enableRLS).toBe(true);
    expect(receipt.uniqueConstraints.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_currency_support_recovery_compensation_commit_uk',
        'pricing_currency_support_recovery_compensation_invocation_uk',
      ]),
    );
    expect(receipt.foreignKeys.map((foreignKey) => foreignKey.getName())).toEqual(
      expect.arrayContaining([
        'pricing_currency_support_recovery_compensation_commit_fk',
        'pricing_currency_support_recovery_compensation_root_fk',
        'pricing_currency_support_recovery_compensation_value_fk',
        'pricing_currency_support_recovery_compensation_previous_schedule_fk',
        'pricing_currency_support_recovery_compensation_schedule_fk',
      ]),
    );
  });

  it('keeps Currency Support proof receipts private behind owner routines', () => {
    const proof = getTableConfig(currencySupportProofReceipts);

    expect(proof.enableRLS).toBe(true);
    expect(proof.columns.some(({ name, notNull }) => name === 'fact_proofs' && notNull)).toBe(true);
    expect(proof.checks.map(({ name }) => name)).toContain('pricing_currency_support_proof_facts_ck');
    expect(proof.uniqueConstraints.map(({ name }) => name)).toContain('pricing_currency_support_proof_ref_uk');
    expect(proof.foreignKeys.map((foreignKey) => foreignKey.getName())).toEqual(
      expect.arrayContaining(['pricing_currency_support_proof_value_fk', 'pricing_currency_support_proof_schedule_fk']),
    );
    expect(proof.policies.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_currency_support_proof_tenant_select',
        'pricing_currency_support_proof_tenant_insert',
        'pricing_currency_support_proof_tenant_update',
        'pricing_currency_support_proof_tenant_delete',
      ]),
    );
  });
});

describe('Pricing historical Action receipt attribution contract', () => {
  it('preserves nullable historical principals while rejecting new unattributed receipts', () => {
    for (const [table, constraintName] of [
      [contractualDiscountActionInvocationReceipts, 'pricing_contractual_discount_receipts_principal_ck'],
      [zeroFloorActionInvocationReceipts, 'pricing_zero_floor_action_receipts_principal_ck'],
    ] as const) {
      const config = getTableConfig(table);

      expect(config.columns.find(({ name }) => name === 'acting_principal_id')?.notNull).toBe(false);
      expect(config.checks.map(({ name }) => name)).toContain(constraintName);
    }
  });
});

describe('Pricing Price database contract', () => {
  it('owns stable Price roots and immutable versioned schedules', () => {
    expect(new Set(PRICING_TABLE_INVENTORY).size).toBe(PRICING_TABLE_INVENTORY.length);
    expect(PRICING_TABLE_INVENTORY.toSorted()).toEqual(PRICING_TABLES.map(getTableName).toSorted());
    expect(
      [
        prices,
        priceCurrentRevisions,
        priceRevisions,
        priceScheduleAcknowledgements,
        priceScheduleEntries,
        priceScheduleHeads,
        priceScheduleRevisions,
        priceSourceAssertionDeliveries,
        priceSourceAssertions,
        priceInvocationReceipts,
      ].map(getTableName),
    ).toEqual([
      'prices',
      'price_current_revisions',
      'price_revisions',
      'price_schedule_acknowledgements',
      'price_schedule_entries',
      'price_schedule_heads',
      'price_schedule_revisions',
      'price_source_assertion_deliveries',
      'price_source_assertions',
      'price_invocation_receipts',
    ]);
    for (const table of [
      prices,
      priceCurrentRevisions,
      priceRevisions,
      priceScheduleAcknowledgements,
      priceScheduleEntries,
      priceScheduleHeads,
      priceScheduleRevisions,
      priceInvocationReceipts,
    ]) {
      const config = getTableConfig(table);
      expect(config.enableRLS, `${config.name} must enable RLS`).toBe(true);
      expect(config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
      expect(config.columns.some(({ name, notNull }) => name === 'legal_entity_id' && notNull)).toBe(true);
    }
  });

  it('owns exact Price-candidate and Commercial Fee complete-set authority roots', () => {
    expect(
      [
        priceCandidateSetRoots,
        priceCandidateSetRevisions,
        priceCandidateSetHeads,
        feeSetRoots,
        feeSetRevisions,
        feeSetHeads,
      ].map(getTableName),
    ).toEqual([
      'price_candidate_set_roots',
      'price_candidate_set_revisions',
      'price_candidate_set_heads',
      'fee_set_roots',
      'fee_set_revisions',
      'fee_set_heads',
    ]);
    for (const table of [
      priceCandidateSetRoots,
      priceCandidateSetRevisions,
      priceCandidateSetHeads,
      feeSetRoots,
      feeSetRevisions,
      feeSetHeads,
    ]) {
      const config = getTableConfig(table);
      expect(config.enableRLS, `${config.name} must enable RLS`).toBe(true);
      expect(config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
      expect(config.columns.some(({ name, notNull }) => name === 'legal_entity_id' && notNull)).toBe(true);
    }
  });

  it('claims each Price/Fee Action invocation tenant-wide before recording its exact result', () => {
    const claim = getTableConfig(priceFeeActionInvocationClaims);
    const result = getTableConfig(priceFeeActionResultReceipts);

    expect(claim.name).toBe('price_fee_action_invocation_claims');
    expect(claim.primaryKeys.map(({ name }) => name)).toContain('pricing_price_fee_action_claims_pk');
    expect(claim.uniqueConstraints.map(({ name }) => name)).toContain('pricing_price_fee_action_claims_scope_uk');
    expect(claim.policies.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_price_fee_action_claims_scope_select',
        'pricing_price_fee_action_claims_scope_insert',
        'pricing_price_fee_action_claims_scope_update',
        'pricing_price_fee_action_claims_scope_delete',
      ]),
    );
    expect(result.foreignKeys.map((foreignKey) => foreignKey.getName())).toContain(
      'pricing_price_fee_action_results_claim_fk',
    );
  });

  it('stores immutable material proof receipts behind owner routines', () => {
    const receipt = getTableConfig(materialEvidenceProofReceipts);

    expect(receipt.enableRLS).toBe(true);
    expect(receipt.uniqueConstraints.map(({ name }) => name)).toContain('pricing_material_proof_receipt_identity_uk');
    expect(receipt.policies.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_material_proof_receipts_scope_select',
        'pricing_material_proof_receipts_scope_insert',
        'pricing_material_proof_receipts_scope_update',
        'pricing_material_proof_receipts_scope_delete',
      ]),
    );
  });

  it('stores every exact key dimension without Storefront, Cart, occurrence, principal, or requested Quantity identity', () => {
    const root = getTableConfig(prices);
    const columnNames = root.columns.map(({ name }) => name);
    expect(columnNames).toEqual(
      expect.arrayContaining([
        'catalog_selection',
        'legal_entity_id',
        'channel_id',
        'market_id',
        'currency_code',
        'unit_ref',
        'basis_quantity',
        'price_group_selector',
      ]),
    );
    for (const forbidden of [
      'storefront_id',
      'cart_id',
      'occurrence_id',
      'principal_id',
      'purchase_quantity',
      'operation_time',
      'source_record_id',
    ]) {
      expect(columnNames).not.toContain(forbidden);
    }
    const exactIdentity = root.uniqueConstraints.find(({ name }) => name === 'pricing_prices_exact_identity_uk');
    expect(exactIdentity?.columns.map(({ name }) => name)).toEqual([
      'tenant_id',
      'catalog_selection',
      'legal_entity_id',
      'channel_id',
      'market_id',
      'currency_code',
      'unit_ref',
      'basis_quantity',
      'price_group_selector',
    ]);
    expect(root.checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_prices_catalog_selection_ck',
        'pricing_prices_currency_ck',
        'pricing_prices_group_selector_ck',
        'pricing_prices_unit_basis_ck',
      ]),
    );
  });

  it('constrains non-negative pre-Tax immutable revisions and one schedule head per Price', () => {
    const revisions = getTableConfig(priceRevisions);
    expect(revisions.uniqueConstraints.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_price_revisions_scope_id_uk',
        'pricing_price_revisions_number_uk',
        'pricing_price_revisions_invocation_uk',
      ]),
    );
    expect(revisions.checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_price_revisions_amount_ck',
        'pricing_price_revisions_boundary_ck',
        'pricing_price_revisions_currency_ck',
      ]),
    );
    expect(getTableConfig(priceScheduleHeads).uniqueConstraints.map(({ name }) => name)).toContain(
      'pricing_price_schedule_heads_scope_price_uk',
    );
  });

  it('defines policy predicates for Price updates and revision deletes', () => {
    expect(
      getTableConfig(prices).policies.find(({ name }) => name === 'pricing_prices_scope_update')?.using,
    ).toBeDefined();
    expect(
      getTableConfig(priceRevisions).policies.find(({ name }) => name === 'pricing_price_revisions_scope_delete')
        ?.using,
    ).toBeDefined();
  });

  it('stores accepted invocation receipts as scoped immutable evidence', () => {
    const receipt = getTableConfig(priceInvocationReceipts);
    expect(receipt.uniqueConstraints.map(({ name }) => name)).toContain('pricing_price_invocation_receipts_action_uk');
    expect(receipt.foreignKeys).toHaveLength(1);
    expect(receipt.policies.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_price_invocation_receipts_scope_select',
        'pricing_price_invocation_receipts_scope_insert',
        'pricing_price_invocation_receipts_scope_update',
        'pricing_price_invocation_receipts_scope_delete',
      ]),
    );
  });

  it('stores one immutable scoped source fact separately from every delivery', () => {
    const assertion = getTableConfig(priceSourceAssertions);
    const delivery = getTableConfig(priceSourceAssertionDeliveries);

    expect(assertion.enableRLS).toBe(true);
    expect(delivery.enableRLS).toBe(true);
    expect(assertion.uniqueConstraints.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_price_source_assertions_fingerprint_uk',
        'pricing_price_source_assertions_invocation_uk',
        'pricing_price_source_assertions_lineage_id_uk',
        'pricing_price_source_assertions_owner_fact_uk',
        'pricing_price_source_assertions_scope_id_uk',
      ]),
    );
    expect(
      assertion.uniqueConstraints
        .find(({ name }) => name === 'pricing_price_source_assertions_scope_id_uk')
        ?.columns.map((column) => column.name),
    ).toEqual(['tenant_id', 'legal_entity_id', 'price_id', 'source_assertion_id']);
    expect(
      assertion.uniqueConstraints
        .find(({ name }) => name === 'pricing_price_source_assertions_lineage_id_uk')
        ?.columns.map((column) => column.name),
    ).toEqual(['tenant_id', 'legal_entity_id', 'source_assertion_id']);
    expect(assertion.foreignKeys.map((foreignKey) => foreignKey.getName())).toEqual(
      expect.arrayContaining([
        'pricing_price_source_assertions_corrected_fk',
        'pricing_price_source_assertions_revision_fk',
        'pricing_price_source_assertions_superseded_fk',
      ]),
    );
    expect(assertion.checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_price_source_assertions_authority_mapping_ck',
        'pricing_price_source_assertions_fingerprint_ck',
        'pricing_price_source_assertions_lineage_ck',
        'pricing_price_source_assertions_no_self_lineage_ck',
        'pricing_price_source_assertions_normalization_ck',
        'pricing_price_source_assertions_original_ck',
        'pricing_price_source_assertions_source_identity_ck',
      ]),
    );
    expect(delivery.uniqueConstraints.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_price_source_deliveries_invocation_uk',
        'pricing_price_source_deliveries_scope_id_uk',
      ]),
    );
    expect(delivery.foreignKeys.map((foreignKey) => foreignKey.getName())).toContain(
      'pricing_price_source_deliveries_assertion_fk',
    );
    const deliveryAssertionForeignKey = delivery.foreignKeys.find(
      (foreignKey) => foreignKey.getName() === 'pricing_price_source_deliveries_assertion_fk',
    );
    expect(deliveryAssertionForeignKey?.reference().columns.map((column) => column.name)).toEqual([
      'tenant_id',
      'legal_entity_id',
      'price_id',
      'source_assertion_id',
    ]);
    expect(deliveryAssertionForeignKey?.reference().foreignColumns.map((column) => column.name)).toEqual([
      'tenant_id',
      'legal_entity_id',
      'price_id',
      'source_assertion_id',
    ]);

    for (const prefix of ['pricing_price_source_assertions_scope', 'pricing_price_source_deliveries_scope']) {
      const table = prefix.includes('deliveries') ? delivery : assertion;
      expect(table.policies.map(({ name }) => name)).toEqual(
        expect.arrayContaining([`${prefix}_select`, `${prefix}_insert`, `${prefix}_update`, `${prefix}_delete`]),
      );
    }
  });
});

describe('Pricing Quantity Tier database contract', () => {
  it('owns stable Price-qualified Tier identities and immutable versioned schedules', () => {
    expect(
      [
        quantityTierRevisions,
        quantityTierSetHeads,
        quantityTierSetRevisions,
        quantityTierSetRoots,
        quantityTierScheduleAcknowledgements,
        quantityTierScheduleEntries,
        quantityTierScheduleHeads,
        quantityTierScheduleRevisions,
        quantityTiers,
      ].map(getTableName),
    ).toEqual([
      'quantity_tier_revisions',
      'quantity_tier_set_heads',
      'quantity_tier_set_revisions',
      'quantity_tier_set_roots',
      'quantity_tier_schedule_acknowledgements',
      'quantity_tier_schedule_entries',
      'quantity_tier_schedule_heads',
      'quantity_tier_schedule_revisions',
      'quantity_tiers',
    ]);
    for (const table of [
      quantityTierRevisions,
      quantityTierSetHeads,
      quantityTierSetRevisions,
      quantityTierSetRoots,
      quantityTierScheduleAcknowledgements,
      quantityTierScheduleEntries,
      quantityTierScheduleHeads,
      quantityTierScheduleRevisions,
      quantityTiers,
    ]) {
      const config = getTableConfig(table);
      expect(config.enableRLS, `${config.name} must enable RLS`).toBe(true);
      expect(config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
      expect(config.columns.some(({ name, notNull }) => name === 'legal_entity_id' && notNull)).toBe(true);
    }
  });

  it('enforces exact Price basis/currency ownership, positive thresholds, and zero-valid immutable values', () => {
    const tier = getTableConfig(quantityTiers);
    const revision = getTableConfig(quantityTierRevisions);
    expect(tier.uniqueConstraints.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['pricing_quantity_tiers_identity_uk', 'pricing_quantity_tiers_scope_currency_uk']),
    );
    expect(tier.foreignKeys.map((foreignKey) => foreignKey.getName())).toContain(
      'pricing_quantity_tiers_price_basis_fk',
    );
    expect(tier.checks.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'pricing_quantity_tiers_catalog_basis_ck',
        'pricing_quantity_tiers_price_basis_quantity_ck',
        'pricing_quantity_tiers_threshold_ck',
      ]),
    );
    expect(revision.foreignKeys.map((foreignKey) => foreignKey.getName())).toEqual(
      expect.arrayContaining([
        'pricing_quantity_tier_revisions_corrected_fk',
        'pricing_quantity_tier_revisions_currency_fk',
        'pricing_quantity_tier_revisions_previous_fk',
        'pricing_quantity_tier_revisions_tier_fk',
      ]),
    );
  });
});
