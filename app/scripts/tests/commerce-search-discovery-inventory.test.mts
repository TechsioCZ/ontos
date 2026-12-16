import { rankingProductIds } from './support/commerce-search-discovery-groups.spec.mts';
import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isDiscoveryInventoryProof } from '../integration/support/commerce-search-discovery-inventory.mts';
import { inventoryFaults, runInventory } from './support/commerce-search-discovery-inventory.spec.mts';

import { catalog } from './support/commerce-search-discovery-retail.spec.mts';

describe('D26 discovery inventory', () => {
  it.effect('binds the observed SKU replacement to both publications and the original identities', () =>
    Effect.gen(function* bindsReceipt() {
      const initialProjectionRevision = `${randomUUID()}:2:4:0`;
      const { inventoryProof, ...ids } = yield* runInventory(initialProjectionRevision);
      const receipt = { ...ids, catalog, initialProjectionRevision, rankingProductIds };
      expect(isDiscoveryInventoryProof(inventoryProof, receipt)).toBe(true);
      expect(isDiscoveryInventoryProof({ ...inventoryProof }, receipt)).toBe(false);
      for (const substitution of [
        { catalog: { ...catalog } },
        { inventoryStartRevision: initialProjectionRevision },
        { initialProjectionRevision: ids.inventoryStartRevision },
        { inventoryProductId: randomUUID() },
        { inventoryVariantId: randomUUID() },
        { knownVariantId: randomUUID() },
        { rankingProductIds: rankingProductIds.toReversed() },
      ]) {
        expect(isDiscoveryInventoryProof(inventoryProof, { ...receipt, ...substitution })).toBe(false);
      }
    }),
  );
  it.effect.each(inventoryFaults)('rejects %s', (fault) =>
    Effect.gen(function* rejectsFault() {
      yield* runInventory(`${randomUUID()}:2:4:0`, fault).pipe(Effect.flip);
    }),
  );
});
