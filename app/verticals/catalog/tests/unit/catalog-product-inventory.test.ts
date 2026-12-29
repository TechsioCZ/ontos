import {
  CatalogProductInventoryEpochSchema,
  CatalogProductInventoryItemSchema,
  CatalogProductInventoryRequestSchema,
  CatalogProductInventoryResponseSchema,
} from '@app/catalog-selection-contracts/catalog-product-inventory';
import { Effect, Schema } from 'effect';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import { expect, it } from 'effect-rstest';

import {
  catalogProductInventoryRead,
  readCatalogProductInventory,
} from '../../src/api/catalog-product-inventory.read.ts';
import { productDetailRead } from '../../src/api/product-detail.read.ts';
import { catalogProductInventoryUnavailable } from '../../src/persistence/catalog-product-inventory.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const item = (id: string, lifecycle = 'ACTIVE', currentRevision = 1) =>
  Schema.decodeUnknownSync(CatalogProductInventoryItemSchema)({
    currentRevision,
    lifecycle,
    productRef: { moduleId: 'commerce.catalog', resourceId: id, resourceType: 'commerce.catalog.product', tenantId },
  });
const draft = item('22222222-2222-4222-8222-222222222222', 'DRAFT');
const active = item('33333333-3333-4333-8333-333333333333');
const retired = item('44444444-4444-4444-8444-444444444444', 'RETIRED');
const rows = [draft, active, retired];
const request = Schema.decodeUnknownSync(CatalogProductInventoryRequestSchema);

it('preserves exact bigint epochs and rejects malformed, overflowing and lossy values', () => {
  const decode = Schema.decodeUnknownSync(CatalogProductInventoryEpochSchema);
  for (const value of ['0', '9007199254740993', '9223372036854775807']) {
    expect(decode(value)).toBe(value);
  }
  for (const value of ['', '01', '-1', '1.0', 'x', '9223372036854775808', 1]) {
    expect(() => decode(value)).toThrow();
  }
  for (const limit of [0, 101, 1.5]) {
    expect(() => request({ kind: 'root', limit })).toThrow();
  }
});

it.effect('pages after the last emitted UUID, retaining lifecycle and per-page revision observations', () =>
  Effect.gen(function* pagination() {
    const root = yield* readCatalogProductInventory(request({ kind: 'root', limit: 2 }), {
      snapshot: () => Effect.succeed({ epoch: '9007199254740993', items: rows }),
      tenantId,
    });
    expect(root.kind).toBe('page');
    if (root.kind !== 'page' || root.position.kind !== 'more') {
      return yield* Effect.die('Expected first interval');
    }
    expect(root.items.map((row) => row.lifecycle)).toEqual(['DRAFT', 'ACTIVE']);
    expect(root.position.cursor.afterProductId).toBe(rows[1]?.productRef.resourceId);
    expect(root.basis.epochScope).toBe('product_identity_and_lifecycle');
    const next = yield* readCatalogProductInventory(
      { cursor: root.position.cursor, kind: 'after', limit: 2 },
      {
        snapshot: (input) => {
          expect(input.afterProductId).toBe(rows[1]?.productRef.resourceId);
          return Effect.succeed({
            epoch: root.basis.epoch,
            items: [item(retired.productRef.resourceId, 'RETIRED', 7)],
          });
        },
        tenantId,
      },
    );
    expect(next.kind).toBe('page');
    if (next.kind === 'page') {
      expect(next.items[0]?.currentRevision).toBe(7);
      expect(next.position.kind).toBe('suffix_exhausted');
      expect(next.coverage).toBe('identity_lifecycle_interval');
      expect(next.basis.revisionSemantics).toBe('observed_in_page_snapshot');
      expect(yield* Schema.decodeUnknownEffect(Schema.toType(CatalogProductInventoryResponseSchema))(next)).toEqual(
        next,
      );
    }
    return null;
  }),
);

it.effect('restarts ordinary progress on changed population/lifecycle without returning mixed rows', () =>
  Effect.gen(function* changed() {
    const root = yield* readCatalogProductInventory(request({ kind: 'root', limit: 1 }), {
      snapshot: () => Effect.succeed({ epoch: '1', items: rows }),
      tenantId,
    });
    if (root.kind !== 'page' || root.position.kind !== 'more') {
      return yield* Effect.die('Expected continuation');
    }
    const next = yield* readCatalogProductInventory(
      { cursor: root.position.cursor, kind: 'after', limit: 1 },
      { snapshot: () => Effect.succeed({ epoch: '2', items: rows }), tenantId },
    );
    expect(next).toEqual({ basis: { ...root.basis, epoch: '2' }, kind: 'restart', reason: 'inventory_changed' });
    return null;
  }),
);

it.effect('distinguishes empty ROOT from arbitrary empty SUFFIX without whole-inventory evidence', () =>
  Effect.gen(function* emptyIntervals() {
    const services = { snapshot: () => Effect.succeed({ epoch: '0', items: [] }), tenantId };
    const root = yield* readCatalogProductInventory(request({ kind: 'root', limit: 1 }), services);
    if (root.kind !== 'page') {
      return yield* Effect.die('Expected empty root interval');
    }
    const suffix = yield* readCatalogProductInventory(
      request({
        cursor: { afterProductId: retired.productRef.resourceId, basis: root.basis },
        kind: 'after',
        limit: 1,
      }),
      services,
    );
    expect(root.interval).toEqual({ kind: 'root' });
    if (suffix.kind === 'page') {
      expect(suffix.interval).toEqual({ afterProductId: retired.productRef.resourceId, kind: 'after' });
      expect(suffix.position.kind).toBe('suffix_exhausted');
      expect(suffix).not.toHaveProperty('complete');
    }
    return null;
  }),
);

it.effect('refuses a foreign cursor before querying and never turns owner outage into zero', () =>
  Effect.gen(function* refusal() {
    const root = yield* readCatalogProductInventory(request({ kind: 'root', limit: 1 }), {
      snapshot: () => Effect.succeed({ epoch: '0', items: [] }),
      tenantId,
    });
    if (root.kind !== 'page') {
      return yield* Effect.die('Expected root');
    }
    const foreign = request({
      cursor: {
        afterProductId: draft.productRef.resourceId,
        basis: { ...root.basis, tenantId: draft.productRef.resourceId },
      },
      kind: 'after',
      limit: 1,
    });
    const refused = yield* readCatalogProductInventory(foreign, {
      snapshot: () => Effect.die('Foreign cursor must not reach SQL'),
      tenantId,
    }).pipe(Effect.flip);
    expect(Schema.is(ReadPermissionDenied)(refused)).toBe(true);
    const outage = yield* readCatalogProductInventory(request({ kind: 'root', limit: 1 }), {
      snapshot: () => Effect.fail(catalogProductInventoryUnavailable()),
      tenantId,
    }).pipe(Effect.flip);
    expect(Schema.is(ReadHandlerUnavailable)(outage)).toBe(true);
    return null;
  }),
);

it('keeps Catalog inventory and product detail restricted to human access', () => {
  expect(catalogProductInventoryRead.descriptor.legalEntityScope).toBe('forbidden');
  expect(catalogProductInventoryRead.descriptor.entrypoint.authorization.kind).toBe('protected');
  expect(catalogProductInventoryRead.descriptor.accessDeclaration).toEqual({
    key: 'commerce.catalog.catalog-product-inventory.read',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'catalog-product-inventory', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  });
  expect(productDetailRead.descriptor.accessDeclaration).toEqual({
    key: 'commerce.catalog.product-detail.read',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'product', level: 'basic' },
    risk: 'routine',
    selectors: [],
  });
  for (const carrier of [catalogProductInventoryRead.descriptor, productDetailRead.descriptor]) {
    expect(carrier.accessActor).toBeUndefined();
    expect(carrier.accessWorkload).toBeUndefined();
  }
});
