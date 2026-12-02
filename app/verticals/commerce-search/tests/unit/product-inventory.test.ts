import { CatalogProductInventoryResponseSchema } from '@app/catalog-selection-contracts/catalog-product-inventory';
import type { CatalogProductInventoryRequest } from '@app/catalog-selection-contracts/catalog-product-inventory';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { traverseProductInventory } from '../../src/services/product-inventory.ts';

const tenantId = 'c0143aa8-44b3-4f4b-aedd-58258382f2ac';
const first = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';
const basis = {
  contractVersion: '1',
  epoch: '7',
  epochScope: 'product_identity_and_lifecycle',
  ownerModuleId: 'commerce.catalog',
  population: 'all_product_lifecycles',
  revisionSemantics: 'observed_in_page_snapshot',
  sort: 'product_id_uuid_ascending',
  tenantId,
};
const item = (resourceId: string) => ({
  currentRevision: 1,
  lifecycle: 'ACTIVE',
  productRef: { moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product', tenantId },
});
const ownerResponse = Schema.decodeUnknownSync(CatalogProductInventoryResponseSchema);
const root = ownerResponse({
  basis,
  coverage: 'identity_lifecycle_interval',
  interval: { kind: 'root', throughProductId: first },
  items: [item(first)],
  kind: 'page',
  position: { cursor: { afterProductId: first, basis }, kind: 'more' },
});
const suffix = (resourceId: string) =>
  ownerResponse({
    basis,
    coverage: 'identity_lifecycle_interval',
    interval: { afterProductId: first, kind: 'after', throughProductId: resourceId },
    items: [item(resourceId)],
    kind: 'page',
    position: { kind: 'suffix_exhausted' },
  });

it.effect('accepts a suffix only after its exact root chain, once per Product', () =>
  Effect.gen(function* completeInventory() {
    const requests: CatalogProductInventoryRequest[] = [];
    const result = yield* traverseProductInventory(tenantId, (request) => {
      requests.push(request);
      return Effect.succeed({ _tag: 'Ok', value: request.kind === 'root' ? root : suffix(second) });
    });
    expect(requests.map(({ kind }) => kind)).toEqual(['root', 'after']);
    expect(result.kind).toBe('root_to_end');
    if (result.kind === 'root_to_end') {
      expect(result.active.map(({ productRef }) => productRef.resourceId)).toEqual([first, second]);
    }
  }),
);

it.effect('does not expose collected data when a page restarts, replays a predecessor, or starts at a suffix', () =>
  Effect.gen(function* interruptedInventory() {
    const restart = ownerResponse({ basis: { ...basis, epoch: '8' }, kind: 'restart', reason: 'inventory_changed' });
    const changed = yield* traverseProductInventory(tenantId, (request) =>
      Effect.succeed({ _tag: 'Ok', value: request.kind === 'root' ? root : restart }),
    );
    const replay = yield* traverseProductInventory(tenantId, (request) =>
      Effect.succeed({ _tag: 'Ok', value: request.kind === 'root' ? root : suffix(first) }),
    );
    const isolatedSuffix = yield* traverseProductInventory(tenantId, () =>
      Effect.succeed({ _tag: 'Ok', value: suffix(second) }),
    );
    expect(changed).toEqual({ kind: 'partial', reason: 'changed_epoch' });
    expect(replay).toEqual({ kind: 'partial', reason: 'invalid_chain' });
    expect(isolatedSuffix).toEqual({ kind: 'partial', reason: 'invalid_chain' });
  }),
);
