import { AssortmentProductCurrentRequestSchema } from '@app/catalog-selection-contracts/assortment-product-current';
import type { AssortmentProductCurrentRequest } from '@app/catalog-selection-contracts/assortment-product-current';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { readAssortmentProductCurrent } from '../../src/api/assortment-product-current.read.ts';

const tenantId = 'c78b701d-53d6-4d42-a388-4fbabc20c730';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: '5f55c30a-5cd0-46a1-aa6c-478e95ed3a07',
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const effectiveAt = DateTime.makeUnsafe('2026-12-02T18:00:00Z');
const observe = { effectiveAt, operation: 'OBSERVE', productRef } as const;
const observation = { effectiveAt, lifecycle: 'ACTIVE', productRef, productRevision: 17 } as const;
const verify = { effectiveAt, observation, operation: 'VERIFY_CURRENT' } as const;
const source = {
  read: (id: string) => Effect.succeed(id === productRef.resourceId ? Option.some(observation) : Option.none()),
};

it.effect('observes an active Product and verifies the exact current revision', () =>
  Effect.gen(function* exactCurrent() {
    expect(yield* readAssortmentProductCurrent(observe, tenantId, source)).toEqual({
      observation,
      operation: 'OBSERVE',
      status: 'CURRENT',
    });
    expect(yield* readAssortmentProductCurrent(verify, tenantId, source)).toEqual({
      observation,
      operation: 'VERIFY_CURRENT',
      status: 'CURRENT',
    });
    expect(
      yield* readAssortmentProductCurrent(verify, tenantId, {
        read: () => Effect.succeed(Option.some({ lifecycle: 'RETIRED', productRevision: 18 })),
      }),
    ).toEqual({ operation: 'VERIFY_CURRENT', status: 'STALE' });
    expect(
      yield* readAssortmentProductCurrent(verify, tenantId, {
        read: () => Effect.succeed(Option.some({ lifecycle: 'ACTIVE', productRevision: 18 })),
      }),
    ).toEqual({ operation: 'VERIFY_CURRENT', status: 'STALE' });
    // No ACTIVE Product of the Tenant is a decided answer, never a transient one.
    expect(yield* readAssortmentProductCurrent(observe, tenantId, { read: () => Effect.succeedNone })).toEqual({
      operation: 'OBSERVE',
      status: 'NOT_ACTIVE',
    });
  }),
);

it.effect('rejects foreign tenants or a changed effective time before reading Catalog', () =>
  Effect.gen(function* mismatchedCurrent() {
    const noRead = { read: () => Effect.die('invalid Current request must not query Catalog') };
    const changedTime: AssortmentProductCurrentRequest = {
      ...verify,
      effectiveAt: DateTime.makeUnsafe('2026-12-02T18:01:00Z'),
    };
    expect(yield* readAssortmentProductCurrent(verify, '57f174be-ad1d-447d-98a5-312d3a398410', noRead)).toEqual({
      operation: 'VERIFY_CURRENT',
      status: 'UNAVAILABLE',
    });
    expect(yield* readAssortmentProductCurrent(changedTime, tenantId, noRead)).toEqual({
      operation: 'VERIFY_CURRENT',
      status: 'STALE',
    });
  }),
);

it('rejects extra scope fields and non-Product references in the wire request', () => {
  const encode = Schema.encodeSync(AssortmentProductCurrentRequestSchema);
  const decode = Schema.decodeUnknownOption(AssortmentProductCurrentRequestSchema, { onExcessProperty: 'error' });
  const wire = encode(observe);
  expect(Option.isSome(decode(wire))).toBe(true);
  expect(Option.isNone(decode({ ...wire, tenantId }))).toBe(true);
  expect(
    Option.isNone(decode({ ...wire, productRef: { ...productRef, resourceType: 'commerce.catalog.variant' } })),
  ).toBe(true);
});
