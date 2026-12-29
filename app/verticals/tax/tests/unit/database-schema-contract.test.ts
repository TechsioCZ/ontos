import { getTableConfig } from 'drizzle-orm/pg-core';
import { Array as EffectArray, Order } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  TAX_SCHEMA_NAME,
  TAX_TABLES,
  TAX_TABLE_INVENTORY,
  taxOrderTaxFinalizations,
  taxBuyerVatStatusDeclarations,
  taxRuleCorrections,
  taxRuleRevisionEndFacts,
  taxRuleRevisions,
  taxSellerVatRegimeDeclarations,
} from '../../src/database/schema.ts';

const columnNames = (table: (typeof TAX_TABLES)[number]) => getTableConfig(table).columns.map(({ name }) => name);
const uniqueColumns = (table: (typeof TAX_TABLES)[number]) =>
  getTableConfig(table).uniqueConstraints.map((constraint) => constraint.columns.map(({ name }) => name).join(','));

/** `tax_buyer_vat_status_declarations` is administrator-attributed with an evidence note ref, not a `provenance_ref` and
 * `reason`; `tax_seller_vat_regime_declarations` is merchant-attributed, not Core-governance-attributed (F2-F4); it has no
 * `provenance_ref` and its `reason` is nullable (backdated effect only), so it is exempt from the generic
 * governance-attribution shape checked below. */
const GOVERNANCE_ATTRIBUTED_TABLES = TAX_TABLES.filter(
  (table) =>
    table !== taxSellerVatRegimeDeclarations &&
    table !== taxBuyerVatStatusDeclarations &&
    getTableConfig(table).name !== 'gateway_assertion_redemptions',
);

it('owns the TAX governance catalog and scopes every business table with RLS', () => {
  const names = EffectArray.sort(
    TAX_TABLES.map((table) => {
      const config = getTableConfig(table);
      return `${config.schema}.${config.name}`;
    }),
    Order.String,
  );
  expect(TAX_SCHEMA_NAME).toBe('tax');
  expect(names).toEqual(
    EffectArray.sort(
      TAX_TABLE_INVENTORY.map((name) => `tax.${name}`),
      Order.String,
    ),
  );
  for (const table of TAX_TABLES) {
    if (getTableConfig(table).name === 'gateway_assertion_redemptions') {
      continue;
    }
    const config = getTableConfig(table);
    expect(config.enableRLS, `${config.name} enables RLS`).toBe(true);
    expect(config.columns.some(({ name, notNull }) => name === 'tenant_id' && notNull)).toBe(true);
    expect(config.columns.some(({ name, notNull }) => name === 'legal_entity_id' && notNull)).toBe(true);
    expect(config.policies.map((policy) => policy.for)).toEqual(['select', 'insert', 'update', 'delete']);
    // Core invocation identity is unique per row.
    expect(
      uniqueColumns(table).some((columns) => columns.startsWith('tenant_id,idempotency_key')),
      `${config.name} idempotency`,
    ).toBe(true);
  }
  for (const table of GOVERNANCE_ATTRIBUTED_TABLES) {
    const config = getTableConfig(table);
    for (const column of [
      'action_invocation_id',
      'actor_principal_id',
      'idempotency_key',
      'provenance_ref',
      'reason',
    ]) {
      expect(
        config.columns.some(({ name, notNull }) => name === column && notNull),
        `${config.name}.${column}`,
      ).toBe(true);
    }
  }
});

it('models immutable revisions, end facts and correction provenance without technical-order selectors', () => {
  expect(uniqueColumns(taxRuleRevisions)).toContain('tenant_id,tax_rule_id,revision_number');
  expect(columnNames(taxRuleRevisions)).toEqual(
    expect.arrayContaining(['effective_from', 'effective_to', 'rate_percent', 'semantic_fingerprint']),
  );
  expect(columnNames(taxRuleRevisions)).not.toContain('created_at');
  expect(columnNames(taxRuleRevisions)).not.toContain('updated_at');
  expect(uniqueColumns(taxRuleRevisionEndFacts)).toContain('tenant_id,tax_rule_revision_id');
  expect(uniqueColumns(taxRuleCorrections)).toContain('tenant_id,wrong_revision_id,correcting_revision_id');
});

it('#907 Unit 10 stores merchant-declared, append-only Seller VAT Regime revisions, never verified', () => {
  expect(columnNames(taxSellerVatRegimeDeclarations)).toEqual(
    expect.arrayContaining([
      'revision',
      'regime',
      'effective_from',
      'recorded_at',
      'actor_principal_id',
      'reason',
      'provenance',
      'replaces_scheduled',
      'action_invocation_id',
      'idempotency_key',
      'intent_fingerprint',
    ]),
  );
  // Not the shared `attribution()` shape: no `provenance_ref`, and `recorded_at` has no DB default (F2, F4).
  expect(columnNames(taxSellerVatRegimeDeclarations)).not.toContain('provenance_ref');
  expect(
    getTableConfig(taxSellerVatRegimeDeclarations).columns.find((column) => column.name === 'recorded_at')?.hasDefault,
  ).toBe(false);
  expect(
    getTableConfig(taxSellerVatRegimeDeclarations).columns.find((column) => column.name === 'reason')?.notNull,
  ).toBe(false);
  expect(uniqueColumns(taxSellerVatRegimeDeclarations)).toContain('tenant_id,legal_entity_id,revision');
});

it('907-Q08 #960 imported declarations keep their run, source record and effect origin, never a verification', () => {
  expect(columnNames(taxSellerVatRegimeDeclarations)).toEqual(
    expect.arrayContaining(['migration_run_ref', 'source_record_ref', 'effective_from_origin']),
  );
  expect(columnNames(taxSellerVatRegimeDeclarations).filter((name) => /verif|confirm/u.test(name))).toEqual([]);
  const origin = getTableConfig(taxSellerVatRegimeDeclarations).columns.find(
    (column) => column.name === 'effective_from_origin',
  );
  expect(origin?.notNull).toBe(true);
  expect(origin?.hasDefault).toBe(true);
});

it('#944 F10-F13 stores one immutable final Order Tax per submission with its T and frozen intent', () => {
  expect(uniqueColumns(taxOrderTaxFinalizations)).toContain('tenant_id,legal_entity_id,submission_ref');
  expect(columnNames(taxOrderTaxFinalizations)).toEqual(
    expect.arrayContaining([
      'order_commitment_time',
      'tax_evaluation_time',
      'intent_fingerprint',
      'decision_id',
      'outcome',
      'evidence',
      'governing_rule_revisions',
    ]),
  );
  // The customer-safe projection is recomputed, never stored as a second truth (#940 F19).
  expect(columnNames(taxOrderTaxFinalizations)).not.toContain('customer_safe');
});

it('keeps gateway assertion replay identities global, unique and expiry-indexed', () => {
  const table = TAX_TABLES.find((candidate) => getTableConfig(candidate).name === 'gateway_assertion_redemptions');
  expect(table).toBeDefined();
  if (table === undefined) {
    throw new Error('Missing gateway assertion redemption table');
  }
  const config = getTableConfig(table);
  expect(config.schema).toBe('tax');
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
    ['tax_gateway_redemptions_identity_uk', ['issuer', 'audience', 'jti']],
  ]);
  expect(config.indexes.map(({ config: index }) => index.name)).toEqual(['tax_gateway_redemptions_expiry_idx']);
});

it('stores administrator-declared buyer VAT status revisions with validity and provenance', () => {
  expect(columnNames(taxBuyerVatStatusDeclarations)).toEqual(
    expect.arrayContaining([
      'counterparty_ref',
      'revision',
      'kind',
      'status',
      'valid_from',
      'valid_to',
      'actor_principal_id',
      'recorded_at',
      'evidence_note_ref',
      'action_invocation_id',
      'idempotency_key',
      'intent_fingerprint',
    ]),
  );
  expect(getTableConfig(taxBuyerVatStatusDeclarations).checks.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['tax_buyer_vat_status_declarations_kind_ck', 'tax_buyer_vat_status_declarations_shape_ck']),
  );
  // The trusted Action time, never a DB default, so the declared start and the row agree.
  expect(
    getTableConfig(taxBuyerVatStatusDeclarations).columns.find((column) => column.name === 'recorded_at')?.hasDefault,
  ).toBe(false);
  // Payer status is never derived from, or stored beside, a party identifier.
  expect(columnNames(taxBuyerVatStatusDeclarations).filter((name) => /dic|ico|vat_id|verif/u.test(name))).toEqual([]);
  expect(uniqueColumns(taxBuyerVatStatusDeclarations)).toContain('tenant_id,legal_entity_id,counterparty_ref,revision');
});
