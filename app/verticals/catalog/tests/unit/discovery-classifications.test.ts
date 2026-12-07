import {
  DiscoveryClassificationBasisSchema,
  DiscoveryClassificationRevisionSchema,
  formatDiscoveryClassificationBasis,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

it('formats the owner integer pair without conflating present zero with missing evidence', () => {
  const decodeRevision = Schema.decodeUnknownSync(DiscoveryClassificationRevisionSchema);
  const decodeBasis = Schema.decodeUnknownSync(DiscoveryClassificationBasisSchema);
  expect(decodeBasis(formatDiscoveryClassificationBasis(decodeRevision({ assignments: 0, hierarchy: 0 })))).toBe(
    'assignments:0;hierarchy:0',
  );
  expect(
    decodeBasis(formatDiscoveryClassificationBasis(decodeRevision({ assignments: 2_147_483_647, hierarchy: 1 }))),
  ).toBe('assignments:2147483647;hierarchy:1');
  for (const invalid of [
    undefined,
    {},
    { assignments: 0 },
    { assignments: '0', hierarchy: 0 },
    { assignments: 2_147_483_648, hierarchy: 0 },
  ]) {
    expect(() => decodeRevision(invalid)).toThrow();
  }
});
