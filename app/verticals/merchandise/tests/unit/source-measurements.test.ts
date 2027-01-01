import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

// The weight and length the ERP states through Symmy, from the import to the PPL limit the order check applies.

const actor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '11111111-1111-4111-8111-111111111111',
};
const now = DateTime.makeUnsafe('2027-01-01T10:00:00.000Z');
const empty: MerchandiseState = { movements: [], orders: [], products: [] };
const productId = 'symmy-catalog-product-1';
const rod = { catalogVariantId: 'catalog-variant-1', priceNetMinor: 10_000, sku: '100975L4160000', stockOnHand: 500 };
const source = {
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-product-1',
  erpCode: 'N490000101',
  lifecycle: 'ACTIVE',
  name: 'tyč',
  sourceRecordId: 'product:erpId:N490000101',
  variants: [rod],
} as const;
const apply = (state: MerchandiseState, command: typeof MerchandiseCommandSchema.Encoded, resourceId: string) =>
  evolveMerchandiseState(state, Schema.decodeUnknownSync(MerchandiseCommandSchema)(command), {
    actor,
    akrosStorefront: true,
    now,
    resourceId,
    tax: TEST_TAX,
  });
const outcomeOf = Effect.fnUntraced(function* outcomeOf(state: MerchandiseState, quantity: number, variantId?: string) {
  const line = { expectedUnitPriceMinor: 10_000, productId, quantity };
  const { storefrontOrder } = yield* apply(
    state,
    {
      _tag: 'PlaceStorefrontOrder',
      clientRequestId: 'measured-order',
      contact: { email: 'orders@example.test', name: 'Example contact' },
      deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Example 1' },
      dryRun: true,
      lines: [variantId === undefined ? line : { ...line, variantId }],
      shippingMethod: 'PPL',
    },
    'order',
  );
  return storefrontOrder?.issues[0]?.code ?? storefrontOrder?.outcome;
});

it.effect('keeps the ERP measurements through staff edits and removes only what the ERP set', () =>
  Effect.gen(function* ownedMeasurements() {
    const measured = { ...source, variants: [{ ...rod, lengthMm: 1000, weightGrams: 7.07 }] };
    const imported = yield* apply(empty, measured, 'import');
    expect(imported.state.products[0]).toMatchObject({
      lengthMm: Option.some(1000),
      weightGrams: Option.some(7.07),
    });
    expect((yield* apply(imported.state, measured, 'again')).sourceUpsert?.outcome).toBe('UNCHANGED');
    const edited = yield* apply(
      imported.state,
      { _tag: 'UpdateProduct', id: productId, patch: { lengthMm: 5, weightGrams: 5, widthMm: 16 } },
      'staff',
    );
    const omitted = yield* apply(edited.state, source, 'omitted');
    expect(omitted.state.products[0]).toMatchObject({
      lengthMm: Option.some(1000),
      weightGrams: Option.some(7.07),
      widthMm: Option.some(16),
    });
    const none = { ...source, variants: [{ ...rod, lengthMm: null, weightGrams: null }] };
    const cleared = yield* apply(omitted.state, none, 'cleared');
    expect(cleared.state.products[0]).not.toHaveProperty('lengthMm');
    expect(cleared.state.products[0]).not.toHaveProperty('weightGrams');
    const staffed = yield* apply(
      cleared.state,
      { _tag: 'UpdateProduct', id: productId, patch: { weightGrams: 5 } },
      'staff-own',
    );
    const kept = yield* apply(staffed.state, none, 'kept');
    expect(kept.state.products[0]?.weightGrams).toEqual(Option.some(5));
  }),
);

it.effect('checks the PPL limit by each variant its own length', () =>
  Effect.gen(function* variantLengths() {
    const { state } = yield* apply(
      empty,
      {
        ...source,
        variants: [
          { ...rod, lengthMm: 1200, name: 'short' },
          { ...rod, catalogVariantId: 'catalog-variant-2', lengthMm: 1201, name: 'long', sku: 'LONG' },
        ],
      },
      'import',
    );
    expect(yield* outcomeOf(state, 1, 'symmy-catalog-variant-1')).toBe('VALID');
    expect(yield* outcomeOf(state, 1, 'symmy-catalog-variant-2')).toBe('SHIPPING_UNAVAILABLE');
  }),
);

it.effect('takes uncut metres as one long piece, except ropes and chains', () =>
  Effect.gen(function* metreGoods() {
    // dimension_b of a flat bar is its thickness, so a length beside the metre unit decides nothing.
    const bar = { ...source, variants: [{ ...rod, lengthMm: 12, unit: 'm' }] };
    const { state } = yield* apply(empty, bar, 'bar');
    expect(yield* outcomeOf(state, 1.2)).toBe('VALID');
    expect(yield* outcomeOf(state, 3)).toBe('SHIPPING_UNAVAILABLE');
    for (const name of ['lanko  4.0, ( 1 x19 dr.)', 'ŘETĚZY NEREZOVÉ']) {
      const coil = yield* apply(empty, { ...source, name, variants: [{ ...rod, unit: 'm' }] }, 'coil');
      expect(yield* outcomeOf(coil.state, 3)).toBe('VALID');
    }
  }),
);
