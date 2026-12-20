import { describe, expect, it } from 'effect-rstest';

import { MATRIX_CHECKED, OWNER_CONTRACT_MATRIX } from '../../../src/owners/contract-matrix.ts';

const rowsIn = (adapter: (typeof OWNER_CONTRACT_MATRIX)[number]['adapter']) =>
  OWNER_CONTRACT_MATRIX.filter((row) => row.adapter === adapter).map((row) => row.key);

describe('Owner contract matrix (#1722)', () => {
  it('has one row per input with a unique key, an owner issue and a version or the statement that there is none', () => {
    expect(new Set(OWNER_CONTRACT_MATRIX.map((row) => row.key)).size).toBe(OWNER_CONTRACT_MATRIX.length);
    for (const row of OWNER_CONTRACT_MATRIX) {
      for (const field of [
        row.operation,
        row.version,
        row.caller,
        row.completeness,
        row.invalidation,
        row.missingContract,
        row.ownerIssue,
      ]) {
        expect(field.trim()).not.toBe('');
      }
      expect(row.outputsBlocked.length).toBeGreaterThan(0);
    }
    expect(MATRIX_CHECKED.on).toBe('2026-12-17');
  });

  it('claims a bound adapter only where one exists, leaving exact offer addresses unavailable', () => {
    expect(rowsIn('GOVERNED_ADAPTER_BOUND')).toEqual([
      'SITE_SCOPES_ADDRESSES',
      'STOREFRONT_REGISTRY',
      'MARKET_CATALOG',
      'CATALOG_OFFERS',
      'CONTENT',
      'DISCLOSURE',
      'PUBLIC_MEDIA',
      'MINIMUM_QUANTITY',
      'PUBLIC_PRICE',
      'AVAILABILITY',
      'DISPATCH',
      'RETENTION_RULES',
    ]);
    // Exact offer URLs remain separate from the delivered Registry address-fact reads.
    expect(rowsIn('UNAVAILABLE_NAMING_OWNER')).toEqual(['EXACT_OFFER_ADDRESS']);
  });
});
