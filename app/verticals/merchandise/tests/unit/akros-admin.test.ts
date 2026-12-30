import { Array as EffectArray, DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { MerchandiseCommandSchema, MerchandiseLifecycleConflict } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import {
  firstOrderableQuantity,
  isOrderQuantityValid,
  normalizeQuantity,
  orderQuantityRules,
} from '@app/merchandise-storefront-contracts/order-quantity';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { formatDelta } from '../../src/routes/[lang]/provoz/produkty/products-format.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

const actor = { principalId: '20000000-0000-4000-8000-000000000002', tenantId: '20000000-0000-4000-8000-000000000001' };
const now = DateTime.makeUnsafe('2026-10-20T15:00:00Z');
const decode = Schema.decodeUnknownSync(MerchandiseCommandSchema);
const apply = (state: MerchandiseState, command: typeof MerchandiseCommandSchema.Encoded) =>
  evolveMerchandiseState(state, decode(command), { actor, now, resourceId: 'admin-proof', tax: TEST_TAX });
it('accepts 1 000 pieces in 500-piece packages and rejects stock/minimum/package violations', () => {
  const rules = orderQuantityRules({ minimumQuantity: 500, packageQuantity: 500, stockOnHand: 2000 });
  for (const quantity of [500, 1000, 2000]) {
    expect(isOrderQuantityValid(quantity, rules)).toBe(true);
  }
  for (const quantity of [0, 1, 600, 2500, Number.NaN, Infinity]) {
    expect(isOrderQuantityValid(quantity, rules)).toBe(false);
  }
});
const seeded = Effect.gen(function* seed() {
  const product = yield* apply(
    { movements: [], orders: [], products: [] },
    {
      _tag: 'CreateProduct',
      active: true,
      category: 'Spojovací materiál',
      lowStockThreshold: 0,
      name: 'Šroub',
      priceMinor: 100,
      sku: 'SROUB',
      taxClassificationCode: 'cz.vat.standard',
      unit: 'ks',
    },
  );
  const stock = yield* apply(product.state, {
    _tag: 'RecordStockMovement',
    delta: 2000,
    productId: 'admin-proof',
    reason: 'RECEIPT',
  });
  const placed = yield* apply(stock.state, {
    _tag: 'PlaceStorefrontOrder',
    clientRequestId: 'akros-admin-proof-1',
    contact: { email: 'jan@example.invalid', name: 'Jan Ukázkový' },
    deliveryAddress: { city: 'Brno', postalCode: '60200', street: 'Ukázková 1' },
    lines: [{ expectedUnitPriceMinor: 100, productId: 'admin-proof', quantity: 1000 }],
    partyId: 'test-customer-party',
    shippingMethod: 'OSOBNI_ODBER',
  });
  return placed.state;
});
it.effect('marks a newly placed storefront order as informed of the right to withdraw', () =>
  Effect.gen(function* withdrawalInstruction() {
    const state = yield* seeded;
    expect(state.orders[0]?.withdrawalInstructionProvided).toBe(true);
  }),
);
it.effect('saves a note on a 1 000-piece order without modifying quantity or stock', () =>
  Effect.gen(function* unchangedQuantity() {
    const state = yield* seeded;
    const changed = yield* apply(state, {
      _tag: 'EditOrder',
      id: EffectArray.getUnsafe(state.orders, 0).id,
      note: 'Upřesnění objednávky',
      reason: 'Dohoda se zákazníkem',
    });
    expect(changed.state.orders[0]?.lines[0]?.quantity).toBe(1000);
    expect(changed.state.orders[0]?.history?.at(-1)?.actor).toEqual(actor);
    expect(changed.state.movements).toBe(state.movements);
  }),
);
it.effect('cleans a terminal DEMO order with retained audit and submission replay identity', () =>
  Effect.gen(function* remove() {
    const state = yield* seeded;
    const terminal: MerchandiseState = {
      ...state,
      orders: state.orders.map((order) => ({ ...order, demo: true, status: 'DELIVERED' as const })),
    };
    const changed = yield* apply(terminal, {
      _tag: 'RemoveDemoOrder',
      id: EffectArray.getUnsafe(terminal.orders, 0).id,
      reason: 'Úklid prezentace',
    });
    expect(changed.state.orders[0]?.demoCleanup?.actor).toEqual(actor);
    expect(changed.state.orders[0]?.clientRequestId).toBe('akros-admin-proof-1');
    expect(changed.state.orders[0]?.history?.at(-1)?.reason).toBe('Úklid prezentace');
    expect(changed.state.orders[0]?.status).toBe('DELIVERED');
    expect(
      changed.state.movements
        .filter((movement) => movement.reason === 'ORDER')
        .reduce((sum, movement) => sum + movement.delta, 0),
    ).toBe(0);
    const repeat = yield* apply(changed.state, {
      _tag: 'RemoveDemoOrder',
      id: EffectArray.getUnsafe(terminal.orders, 0).id,
      reason: 'Úklid prezentace',
    });
    expect(repeat.state).toBe(changed.state);
  }),
);
it.effect('never removes non-DEMO or staff orders', () =>
  Effect.gen(function* reject() {
    const state = yield* seeded;
    for (const patch of [{ demo: false }, { channel: 'STAFF' as const }]) {
      const guarded = { ...state, orders: state.orders.map((order) => ({ ...order, ...patch })) };
      const failure = yield* apply(guarded, {
        _tag: 'RemoveDemoOrder',
        id: EffectArray.getUnsafe(state.orders, 0).id,
        reason: 'Úklid prezentace',
      }).pipe(Effect.flip);
      expect(Schema.is(MerchandiseLifecycleConflict)(failure)).toBe(true);
    }
  }),
);

it('preserves fractional-length packages and does not invent an integer package rule', () => {
  const rules = orderQuantityRules({ minimumQuantity: 6.21, packageQuantity: 6.21, stockOnHand: 100 });
  expect(isOrderQuantityValid(12.42, rules)).toBe(true);
  expect(isOrderQuantityValid(12.4, rules)).toBe(false);
  expect(isOrderQuantityValid(1.5, orderQuantityRules({ stockOnHand: 10 }))).toBe(true);
  expect(isOrderQuantityValid(0.75, orderQuantityRules({ minimumQuantity: 0.5, stockOnHand: 10 }))).toBe(true);
});

it('uses the current minimum as a multiple only for products explicitly adopting that rule', () => {
  const unit = {
    minimumQuantity: 10,
    orderQuantityMode: 'MINIMUM_MULTIPLE' as const,
    packageQuantity: 200,
    stockOnHand: 280,
  };
  const rules = orderQuantityRules(unit);
  for (const quantity of [10, 40, 60, 80, 200, 280]) {
    expect(isOrderQuantityValid(quantity, rules)).toBe(true);
  }
  for (const quantity of [0, 5, 15, 290]) {
    expect(isOrderQuantityValid(quantity, rules)).toBe(false);
  }
  expect(firstOrderableQuantity(unit)).toBe(10);
  expect(firstOrderableQuantity({ minimumQuantity: 10, packageQuantity: 200 })).toBe(200);
  expect(isOrderQuantityValid(30, orderQuantityRules({ ...unit, minimumQuantity: 20 }))).toBe(false);
  expect(isOrderQuantityValid(40, orderQuantityRules({ ...unit, minimumQuantity: 20 }))).toBe(true);
});

it('preserves decimal multiples, missing-minimum defaults and already-debited stock under the explicit rule', () => {
  const unit = {
    minimumQuantity: 0.5,
    orderQuantityMode: 'MINIMUM_MULTIPLE' as const,
    packageQuantity: 100,
    stockOnHand: 1,
  };
  expect(isOrderQuantityValid(0.5, orderQuantityRules(unit))).toBe(true);
  expect(isOrderQuantityValid(0.75, orderQuantityRules(unit))).toBe(false);
  expect(isOrderQuantityValid(1.5, orderQuantityRules(unit))).toBe(false);
  expect(isOrderQuantityValid(1.5, orderQuantityRules(unit, 0.5))).toBe(true);
  expect(firstOrderableQuantity({ orderQuantityMode: unit.orderQuantityMode, packageQuantity: 100 })).toBe(1);
});

it('shows every supported fractional stock digit rather than a rounded zero movement', () => {
  expect(formatDelta(0.000001)).toBe('+0,000001');
  expect(formatDelta(-0.123456)).toBe('-0,123456');
});

it('normalizes legacy negative residues to zero and preserves genuine shortages', () => {
  expect(normalizeQuantity(-0.00000000001)).toBe(0);
  expect(normalizeQuantity(0.3 - 0.1)).toBe(0.2);
  const rules = orderQuantityRules({ minimumQuantity: 0.1, stockOnHand: 0.3 - 0.1 });
  expect(isOrderQuantityValid(0.2, rules)).toBe(true);
  expect(isOrderQuantityValid(0.200001, rules)).toBe(false);
});
