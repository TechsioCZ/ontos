import { getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';

import { pricingCommitmentConfirmations, PRICING_TABLE_INVENTORY } from '../../src/database/schema.ts';

describe('Pricing Commitment Confirmation database contract (#788)', () => {
  it('owns one append-only Tenant and legal-entity scoped immutable proof table', () => {
    const config = getTableConfig(pricingCommitmentConfirmations);

    expect(PRICING_TABLE_INVENTORY).toContain('pricing_commitment_confirmations');
    expect(getTableName(pricingCommitmentConfirmations)).toBe('pricing_commitment_confirmations');
    expect(config.enableRLS).toBe(true);
    expect(config.columns.map(({ name }) => name)).toEqual([
      'confirmation_id',
      'tenant_id',
      'legal_entity_id',
      'confirmation_ref',
      'attempt_ref',
      'decision_bundle_ref',
      'decision_bundle_hash',
      'decision_bundle_version',
      'source_kind',
      'quotation_ref',
      'issued_at',
      'expires_at',
      'confirmation',
      'payload_digest',
      'proof_ref',
      'recorded_at',
    ]);
    expect(config.uniqueConstraints.map(({ name }) => name)).toEqual([
      'pricing_commitment_confirmations_scope_ref_uk',
      'pricing_commitment_confirmations_scope_proof_uk',
    ]);
    expect(config.policies.map(({ name }) => name)).toEqual([
      'pricing_commitment_confirmations_scope_select',
      'pricing_commitment_confirmations_scope_insert',
      'pricing_commitment_confirmations_scope_update',
      'pricing_commitment_confirmations_scope_delete',
    ]);
  });
});
