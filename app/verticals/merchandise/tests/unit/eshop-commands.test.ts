import {
  StorefrontAppIdSchema,
  CatalogVariantIdReferenceSchema,
  MediaAssetIdSchema,
  OrderErpImportedSchema,
  OrderErpRejectedSchema,
  OrderShippingSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { defaultAkrosParcelSettings } from '@app/merchandise-storefront-contracts/akros-shipping';
import { Array as EffectArray, DateTime, Effect, Match, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  MerchandiseCommandSchema,
  MerchandiseLifecycleConflict,
  MerchandiseOrderErpConflict,
} from '../../shared/actions/apply-command.ts';
import type { MerchandiseError } from '../../shared/actions/apply-command.ts';
import type { OrderErpConflictCode } from '../../shared/errors/merchandise-order-erp-conflict.ts';
import { StorefrontOrderResultSchema } from '@app/merchandise-storefront-contracts/storefront-order';
import { StorefrontRecordsAnswerSchema } from '@app/merchandise-storefront-contracts/storefront-records';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { decodeOrderDocument, orderRowOf } from '../../src/services/merchandise-store.ts';
import { erpImportedOrderEditReason, evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { orderErpDocumentFiled } from '../../src/services/order-erp-state.ts';
import { amountRuleOf, goodsGrossMinor, lineGrossMinor } from '../../shared/domain/order-totals.ts';
import { stockLevelsOf, toProductRecord } from '../../src/services/stock-levels.ts';
import { isOrderQuantityValid, orderQuantityRules } from '@app/merchandise-storefront-contracts/order-quantity';
import { TEST_RATES, TEST_TAX, testTaxBook } from '../support/tax-fixtures.ts';

const recordOf = (product: Parameters<typeof toProductRecord>[0], movements: Parameters<typeof stockLevelsOf>[0]) =>
  toProductRecord(product, stockLevelsOf(movements, product.id), TEST_RATES, {});

const actor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const t0 = DateTime.makeUnsafe('2026-10-19T10:00:00Z');
const empty: MerchandiseState = { movements: [], orders: [], products: [] };
const decodeCommand = Schema.decodeUnknownSync(MerchandiseCommandSchema);
const isConflict = Schema.is(MerchandiseLifecycleConflict);
/** The ERP report refusal: the rule's stable code and the one sentence naming it and the conflicting values. */
const expectErpRefusal = (failure: MerchandiseError, code: OrderErpConflictCode, reason: string) => {
  expect(Schema.is(MerchandiseOrderErpConflict)(failure)).toBe(true);
  expect(failure).toMatchObject({ code, reason });
};
type CommandInput = typeof MerchandiseCommandSchema.Encoded;

/** The DEV demo: its deployment offers the demo card gateway. */
const apply = (state: MerchandiseState, command: CommandInput, resourceId: string, tax = TEST_TAX) =>
  evolveMerchandiseState(state, decodeCommand(command), { actor, demoCardGateway: true, now: t0, resourceId, tax });
/** A deployment without the demo card gateway (STABLE): no card payment at all. */
const applyWithoutGateway = (state: MerchandiseState, command: CommandInput, resourceId: string) =>
  evolveMerchandiseState(state, decodeCommand(command), { actor, now: t0, resourceId, tax: TEST_TAX });
/** The AKROS e-shop: its brand decides which carriers and pickup it offers. */
const applyAkros = (state: MerchandiseState, command: CommandInput, resourceId: string) =>
  evolveMerchandiseState(state, decodeCommand(command), {
    actor,
    demoCardGateway: true,
    now: t0,
    resourceId,
    storefrontBrand: 'AKROS',
    tax: TEST_TAX,
  });

/** A non-payer sells without VAT: Tax's regime, not a 0 % product rate. */
const NON_PAYER_TAX = {
  book: testTaxBook({}, 'NON_PAYER'),
  held: {},
  rates: { 'cz.vat.reduced': 0, 'cz.vat.standard': 0 },
  refused: false,
};

/** Coffee (12 % VAT) with two real variants: 250 g at net 25 804 (gross 289 Kč) and 1 kg at net 88 304 (989 Kč). */
const seeded = Effect.gen(function* seedCoffee() {
  const created = yield* apply(
    empty,
    {
      _tag: 'CreateProduct',
      active: true,
      category: 'Zrnková káva',
      lowStockThreshold: 3,
      name: 'Etiopie',
      priceMinor: 25_804,
      sku: 'ETH',
      taxClassificationCode: 'cz.vat.reduced',
      unit: 'ks',
    },
    'p1',
  );
  const withVariants = yield* apply(
    created.state,
    {
      _tag: 'UpdateProduct',
      id: 'p1',
      patch: {
        variants: [
          { attributes: '250 g', name: '250 g / zrnková', priceMinor: 25_804, sku: 'ETH-250' },
          { attributes: '1 kg', name: '1 kg / zrnková', priceMinor: 88_304, sku: 'ETH-1KG' },
        ],
      },
    },
    'u1',
  );
  const stocked = yield* apply(
    withVariants.state,
    { _tag: 'RecordStockMovement', delta: 10, productId: 'p1', reason: 'RECEIPT', variantId: 'u1-v1' },
    'm1',
  );
  return stocked.state;
});

type PlaceStorefrontOrderInput = Extract<CommandInput, { _tag: 'PlaceStorefrontOrder' }>;

const guestOrder = (overrides: Partial<PlaceStorefrontOrderInput> = {}): PlaceStorefrontOrderInput => ({
  _tag: 'PlaceStorefrontOrder',
  clientRequestId: 'client-request-0001',
  contact: { email: 'tereza@example.cz', name: 'Tereza Ukázková' },
  deliveryAddress: { city: 'Brno', postalCode: '602 00', street: 'Ukázková 12' },
  lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 2, variantId: 'u1-v1' }],
  partyId: 'test-customer-party',
  shippingMethod: 'PPL',
  ...overrides,
});

it.effect('stores the admitted storefront registration with the order and keeps it out of the shop answer', () =>
  Effect.gen(function* originatingShop() {
    const storefrontAppId = StorefrontAppIdSchema.make('akros-storefront');
    const result = yield* evolveMerchandiseState(yield* seeded, decodeCommand(guestOrder()), {
      actor,
      now: t0,
      resourceId: 'order-1',
      storefrontAppId,
      tax: TEST_TAX,
    });
    const stored = EffectArray.getUnsafe(result.state.orders, 0);
    expect(stored.storefrontAppId).toBe(storefrontAppId);
    // The order's e-mails read it from the stored document; the shop's own answer never names it.
    const { document } = yield* orderRowOf({ legalEntityId: 'company', tenantId: actor.tenantId }, stored);
    expect(document).toMatchObject({ storefrontAppId });
    const answer = yield* Schema.encodeEffect(StorefrontRecordsAnswerSchema)({
      orders: [stored],
      products: [],
      revision: 1,
    });
    expect(answer.orders[0]?.id).toBe(stored.id);
    expect(answer.orders[0]).not.toHaveProperty('storefrontAppId');
  }),
);

it.effect('marks an order staff placed as the customer, and its note only when it is a test order', () =>
  Effect.gen(function* placedByStaff() {
    const staff = {
      staffName: 'Eva Obsluha',
      staffPrincipalId: '22222222-2222-4222-8222-222222222222',
    };
    const placedWith = (testOrders: boolean, note: string) =>
      Effect.gen(function* placeAs() {
        const result = yield* evolveMerchandiseState(yield* seeded, decodeCommand(guestOrder({ note })), {
          actor,
          now: t0,
          placedByStaff: { ...staff, testOrders },
          resourceId: 'order-1',
          tax: TEST_TAX,
        });
        return EffectArray.getUnsafe(result.state.orders, 0);
      });
    const test = yield* placedWith(true, 'Volejte předem');
    expect(test.note).toBe('TESTOVACÍ OBJEDNÁVKA Volejte předem');
    expect(test.placedByStaff).toEqual({ ...staff, testOrders: true });
    expect(test.history?.[0]?.actorLabel).toBe('Eva Obsluha – obsluha jménem zákazníka');
    expect((yield* placedWith(true, '')).note).toBe('TESTOVACÍ OBJEDNÁVKA');
    // The mark survives the longest note a shopper may write.
    const long = yield* placedWith(true, 'x'.repeat(1000));
    expect(long.note).toHaveLength(1000);
    expect(long.note?.startsWith('TESTOVACÍ OBJEDNÁVKA x')).toBe(true);
    const real = yield* placedWith(false, 'Volejte předem');
    expect(real.note).toBe('Volejte předem');
    expect(real.placedByStaff?.testOrders).toBe(false);
    const answer = yield* Schema.encodeEffect(StorefrontRecordsAnswerSchema)({
      orders: [test],
      products: [],
      revision: 1,
    });
    expect(answer.orders[0]).not.toHaveProperty('placedByStaff');
  }),
);

it.effect('the owner applies the dealer rate after the group net only for eligible ERP variants', () =>
  Effect.gen(function* dealerPrice() {
    const state = yield* seeded;
    const command = guestOrder({
      customerAccountId: 'customer-1',
      lines: [
        {
          customerGroupPrice: { catalogVariantId: 'catalog-1', netMinor: 285, priceGroupId: 'group-1' },
          dealerDiscountBps: 1000,
          expectedUnitPriceMinor: 257,
          productId: 'p1',
          quantity: 5,
          variantId: 'u1-v1',
        },
      ],
    });
    for (const discountsExcluded of [false, true]) {
      const products = state.products.map((product) => ({
        ...product,
        variants: (product.variants ?? []).map((variant) => ({
          ...variant,
          catalogVariantId: Schema.decodeSync(CatalogVariantIdReferenceSchema)('catalog-1'),
          discountsExcluded,
        })),
      }));
      const result = yield* apply({ ...state, products }, command, 'inv-dealer');
      if (discountsExcluded) {
        expect(result.storefrontOrder?.issues[0]?.currentUnitPriceMinor).toBe(285);
      } else {
        expect(result.state.orders[0]?.lines[0]).toMatchObject({
          dealerDiscount: { baseNetMinor: 285, bps: 1000 },
          unitPriceMinor: 257,
        });
        expect(result.storefrontOrder?.lines[0]?.lineTotalMinor).toBe(1437);
      }
    }
  }),
);

it.effect('variants get identities, gross prices and their own availability', () =>
  Effect.gen(function* variantRecords() {
    const state = yield* seeded;
    const record = recordOf(EffectArray.getUnsafe(state.products, 0), state.movements);
    expect(
      record.variantRecords?.map((variant) => [variant.id, variant.grossPriceMinor, variant.availability]),
    ).toEqual([
      ['u1-v1', 28_900, 'IN_STOCK'],
      ['u1-v2', 98_900, 'OUT_OF_STOCK'],
    ]);
    expect(record.grossPriceMinor).toBe(28_900);
    expect(record.availability).toBe('IN_STOCK');
  }),
);

it.effect('PlaceStorefrontOrder saves once and replays the same order for the same client request id', () =>
  Effect.gen(function* idempotent() {
    const state = yield* seeded;
    const first = yield* apply(state, guestOrder(), 'inv-1');
    expect(first.storefrontOrder?.outcome).toBe('PLACED');
    expect(first.storefrontOrder?.orderNumber).toBe('OBJ-2026-0001');
    expect(first.storefrontOrder?.totalMinor).toBe(70_701);
    const order = EffectArray.getUnsafe(first.state.orders, 0);
    expect(order?.demo).toBeUndefined();
    expect(order?.status).toBe('NEW');
    expect(first.state.movements).toHaveLength(state.movements.length + (order?.lines.length ?? 0));
    const again = yield* apply(first.state, guestOrder(), 'inv-2');
    expect(again.storefrontOrder?.outcome).toBe('REPLAYED');
    expect(again.storefrontOrder?.orderNumber).toBe('OBJ-2026-0001');
    expect(again.state).toBe(first.state);
    expect(again.state.orders).toHaveLength(1);
  }),
);

it.effect('settling a lost submission fences it: a late send of the same id never places an order', () =>
  Effect.gen(function* abandonedSubmission() {
    const state = yield* seeded;
    const settled = yield* apply(
      state,
      { _tag: 'AbandonStorefrontSubmission', clientRequestId: 'client-request-0001' },
      'inv-settle',
    );
    expect(settled.storefrontOrder?.outcome).toBe('ABANDONED');
    expect(settled.entityIds).toEqual([]);
    expect(settled.state.abandonedSubmissions).toEqual(['client-request-0001']);
    expect(settled.state.orders).toHaveLength(0);
    // The first send, still on its way when the storefront settled it, arrives afterwards.
    const late = yield* apply(settled.state, guestOrder(), 'inv-late').pipe(Effect.flip);
    expect(isConflict(late)).toBe(true);
    // Settling again answers the same and writes nothing.
    const again = yield* apply(
      settled.state,
      { _tag: 'AbandonStorefrontSubmission', clientRequestId: 'client-request-0001' },
      'inv-settle-2',
    );
    expect(again.storefrontOrder?.outcome).toBe('ABANDONED');
    expect(again.state).toBe(settled.state);
  }),
);

it.effect('settling a submission that was placed answers that order and fences nothing', () =>
  Effect.gen(function* placedSubmission() {
    const placed = yield* apply(yield* seeded, guestOrder(), 'inv-first');
    const settled = yield* apply(
      placed.state,
      {
        _tag: 'AbandonStorefrontSubmission',
        clientRequestId: 'client-request-0001',
        customerAccountId: 'someone-signed-in',
      },
      'inv-settle',
    );
    // A guest order is answered by its secret submission id alone.
    expect(settled.storefrontOrder?.outcome).toBe('REPLAYED');
    expect(settled.storefrontOrder?.orderNumber).toBe(placed.storefrontOrder?.orderNumber);
    expect(settled.storefrontOrder?.totalMinor).toBe(placed.storefrontOrder?.totalMinor);
    expect(settled.state).toBe(placed.state);
    expect(settled.state.abandonedSubmissions).toBeUndefined();
  }),
);

it.effect("a customer's order is answered only to that customer", () =>
  Effect.gen(function* customerSubmission() {
    const placed = yield* apply(yield* seeded, guestOrder({ customerAccountId: 'customer-1' }), 'inv-customer');
    const guest = { _tag: 'AbandonStorefrontSubmission', clientRequestId: 'client-request-0001' } as const;
    for (const command of [guest, { ...guest, customerAccountId: 'customer-2' }]) {
      const failure = yield* apply(placed.state, command, 'inv-other').pipe(Effect.flip);
      expect(isConflict(failure)).toBe(true);
    }
    const own = yield* apply(
      placed.state,
      { _tag: 'AbandonStorefrontSubmission', clientRequestId: 'client-request-0001', customerAccountId: 'customer-1' },
      'inv-own',
    );
    expect(own.storefrontOrder?.outcome).toBe('REPLAYED');
  }),
);

it.effect('VIES rejects only a negative answer, preserves VAT and never overrides an order replay', () =>
  Effect.gen(function* verifyBilling() {
    const state = yield* seeded;
    const command = decodeCommand(guestOrder({ billingCompany: { dic: 'CZ01234567' } }));
    const place = (current: MerchandiseState, status: 'VALID' | 'INVALID' | 'UNAVAILABLE') =>
      evolveMerchandiseState(current, command, {
        actor,
        demoCardGateway: true,
        now: t0,
        resourceId: 'inv-company',
        tax: TEST_TAX,
        vies: { checkedAt: t0, status },
      });
    const rejected = yield* place(state, 'INVALID');
    expect(rejected.state).toBe(state);
    expect(rejected.storefrontOrder).toMatchObject({
      issues: [{ code: 'NOT_FOUND', field: 'billingCompany.dic' }],
      outcome: 'REJECTED',
    });
    const verified = yield* place(state, 'VALID');
    const pending = yield* place(state, 'UNAVAILABLE');
    expect(verified.storefrontOrder?.totalVatMinor).toBeGreaterThan(0);
    expect(pending.storefrontOrder?.totalVatMinor).toBe(verified.storefrontOrder?.totalVatMinor);
    const row = yield* orderRowOf(
      { legalEntityId: 'company', tenantId: actor.tenantId },
      EffectArray.getUnsafe(pending.state.orders, 0),
    );
    expect((yield* decodeOrderDocument(row.document)).vies).toEqual({
      checkedAt: t0,
      status: 'UNAVAILABLE',
    });
    expect((yield* place(pending.state, 'INVALID')).storefrontOrder?.outcome).toBe('REPLAYED');
  }),
);

it.effect('PlaceStorefrontOrder persists the billing company independently of the note and replays once', () =>
  Effect.gen(function* companyOrder() {
    const billingCompany = { dic: 'CZ01234567', ico: '01234567', name: 'Firma s.r.o.' };
    const command = guestOrder({ billingCompany, note: 'Recepce' });
    const state = yield* seeded;
    const first = yield* apply(state, command, 'inv-company');
    const order = EffectArray.getUnsafe(first.state.orders, 0);
    const row = yield* orderRowOf({ legalEntityId: 'company', tenantId: actor.tenantId }, order);
    const stored = yield* decodeOrderDocument(row.document);
    expect(stored.billingCompany).toEqual(billingCompany);
    expect(stored.note).toBe('Recepce');
    const replay = yield* apply(first.state, command, 'inv-retry');
    expect(replay.storefrontOrder?.outcome).toBe('REPLAYED');
    expect(replay.state).toBe(first.state);
  }),
);

it('allows a DIČ without an IČO but rejects empty company data and malformed IČO', () => {
  const command = guestOrder({ billingCompany: { dic: 'SK0123456789' } });
  expect(decodeCommand(command)).toMatchObject({ billingCompany: { dic: 'SK0123456789' } });
  for (const billingCompany of [{}, { name: ' ' }, { ico: '1234567' }, { ico: 12_345_678 }]) {
    expect(() => decodeCommand({ ...command, billingCompany })).toThrow();
  }
});

it.effect('a dry run with a placed submission id checks current stock instead of returning the receipt', () =>
  Effect.gen(function* recheckStock() {
    const command = guestOrder({
      lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 10, variantId: 'u1-v1' }],
    });
    const placed = yield* apply(yield* seeded, command, 'original');
    const quote = yield* apply(placed.state, { ...command, dryRun: true }, 'quote');
    expect(quote.storefrontOrder?.outcome).toBe('REJECTED');
    expect(quote.storefrontOrder?.issues[0]?.code).toBe('OUT_OF_STOCK');
    expect(quote.storefrontOrder?.orderId).toBeUndefined();
    expect(quote.state).toBe(placed.state);
  }),
);

it.effect('a submission cannot replay a different regular cart, price, shipping or market', () =>
  Effect.gen(function* changedCart() {
    const placed = yield* apply(yield* seeded, guestOrder(), 'original');
    const line = EffectArray.getUnsafe(guestOrder().lines, 0);
    for (const change of [
      { lines: [{ ...line, variantId: 'u1-v2' }] },
      { lines: [{ ...line, expectedUnitPriceMinor: 1 }] },
      { lines: [line, line] },
      { shippingMethod: 'OSOBNI_ODBER' },
      { expectedShippingPriceMinor: 0 },
      { marketId: '20000000-0000-4000-8000-000000000003' },
    ] as const) {
      const failure = yield* apply(placed.state, guestOrder(change), 'retry').pipe(Effect.flip);
      expect(isConflict(failure)).toBe(true);
    }
  }),
);

it.effect('checkout identity includes buyer, billing, recipient and note, but not refreshed group pricing', () =>
  Effect.gen(function* checkoutIdentity() {
    const billingAddress = { city: 'Brno', postalCode: '60200', street: 'Billing 1' };
    const deliveryRecipient = { firstName: 'Alex', lastName: 'Buyer', phone: '+420777123456' };
    const command = guestOrder({ billingAddress, customerAccountId: 'account-1', deliveryRecipient, note: 'Gate A' });
    const placed = yield* apply(yield* seeded, command, 'original');
    for (const change of [
      { billingAddress: { ...billingAddress, street: 'Billing 2' } },
      { deliveryRecipient: { ...deliveryRecipient, firstName: 'Sam' } },
      { note: 'Gate B' },
      { billingCompany: { ico: '01234567' } },
      { partyId: 'another-party' },
      { customerAccountId: 'account-2' },
    ]) {
      const failure = yield* apply(placed.state, { ...command, ...change }, 'retry').pipe(Effect.flip);
      expect(isConflict(failure)).toBe(true);
    }
    const customerGroupPrice = { catalogVariantId: 'catalog-1', netMinor: 125, priceGroupId: 'group-2' };
    const retry = yield* apply(
      placed.state,
      {
        ...command,
        dryRun: false,
        lines: command.lines.map((line) => ({ ...line, customerGroupPrice })),
      },
      'retry',
    );
    expect(retry.storefrontOrder?.outcome).toBe('REPLAYED');
    expect(retry.state).toBe(placed.state);
  }),
);

it.effect('PlaceStorefrontOrder stores a guest order without a customer account under the guest party', () =>
  Effect.gen(function* guestWithoutAccount() {
    const state = yield* seeded;
    const { partyId: _customerParty, ...withoutParty } = guestOrder();
    const placed = yield* apply(state, withoutParty, 'inv-guest');
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    expect(order?.partyId).toBe('storefront-guest');
    expect(order?.customerAccountId).toBeUndefined();
    expect(order).not.toHaveProperty('billingCompany');
    expect(order?.contact?.email).toBe('tereza@example.cz');
  }),
);

it.effect('PlaceStorefrontOrder rounds fractional draft line totals consistently with placed and replayed orders', () =>
  Effect.gen(function* fractionalLineTotals() {
    const created = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'Materiál',
        lowStockThreshold: 0,
        name: 'Měřené zboží',
        priceMinor: 101,
        sku: 'LENGTH',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'm',
      },
      'p2',
      NON_PAYER_TAX,
    );
    const stocked = yield* apply(
      created.state,
      { _tag: 'RecordStockMovement', delta: 10, productId: 'p2', reason: 'RECEIPT' },
      'm2',
      NON_PAYER_TAX,
    );
    for (const [quantity, lineTotalMinor] of [
      [1.25, 126],
      [1.5, 152],
      [1.75, 177],
    ] as const) {
      const lines = [{ expectedUnitPriceMinor: 101, productId: 'p2', quantity }];
      const command = guestOrder({ lines });
      for (const expectedShippingPriceMinor of [12_900, 0]) {
        const draft = yield* apply(
          stocked.state,
          guestOrder({ dryRun: true, expectedShippingPriceMinor, lines }),
          'inv-draft',
          NON_PAYER_TAX,
        );
        const result = yield* Schema.decodeUnknownEffect(StorefrontOrderResultSchema)(draft.storefrontOrder);
        expect(result.outcome).toBe(expectedShippingPriceMinor === 0 ? 'REJECTED' : 'VALID');
        expect(result.lines[0]?.lineTotalMinor).toBe(lineTotalMinor);
        expect(result.shippingPriceMinor).toBe(12_900);
        expect(result.totalMinor).toBe(lineTotalMinor + 12_900);
        expect(draft.state).toBe(stocked.state);
      }
      const placed = yield* apply(stocked.state, command, 'inv-placed', NON_PAYER_TAX);
      const replayed = yield* apply(placed.state, command, 'inv-replayed', NON_PAYER_TAX);
      for (const change of [placed, replayed]) {
        const result = yield* Schema.decodeUnknownEffect(StorefrontOrderResultSchema)(change.storefrontOrder);
        expect(result.lines[0]?.lineTotalMinor).toBe(lineTotalMinor);
        expect(result.shippingPriceMinor).toBe(12_900);
        expect(result.totalMinor).toBe(lineTotalMinor + 12_900);
      }
    }
  }),
);

it.effect('PlaceStorefrontOrder rejects a stale price with the current one and saves nothing', () =>
  Effect.gen(function* stalePrice() {
    const state = yield* seeded;
    const result = yield* apply(
      state,
      guestOrder({ lines: [{ expectedUnitPriceMinor: 25_000, productId: 'p1', quantity: 1, variantId: 'u1-v1' }] }),
      'inv-1',
    );
    expect(result.state).toBe(state);
    expect(result.storefrontOrder?.outcome).toBe('REJECTED');
    expect(result.storefrontOrder?.issues[0]?.code).toBe('PRICE_CHANGED');
    expect(result.storefrontOrder?.issues[0]?.currentUnitPriceMinor).toBe(25_804);
  }),
);

/** Two products at 1,00 Kč and 2,00 Kč net, 21 %, in stock: the customer's acceptance order (T05). */
const acceptanceState = Effect.gen(function* acceptanceProducts() {
  let state = empty;
  for (const [id, sku, priceMinor] of [
    ['pa', 'UAT-A', 100],
    ['pb', 'UAT-B', 200],
  ] as const) {
    const created = yield* apply(
      state,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'Spojovací materiál',
        lowStockThreshold: 0,
        name: sku,
        priceMinor,
        sku,
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
      },
      id,
    );
    ({ state } = yield* apply(
      created.state,
      { _tag: 'RecordStockMovement', delta: 5000, productId: id, reason: 'RECEIPT' },
      `${id}-receipt`,
    ));
  }
  return state;
});
const acceptanceLines = [
  { expectedUnitPriceMinor: 100, productId: 'pa', quantity: 2003 },
  { expectedUnitPriceMinor: 200, productId: 'pb', quantity: 105 },
];

it.effect('places the acceptance order net first: 2 213,00 net, 464,73 VAT on goods, PPL net 106,61 at 21 %', () =>
  Effect.gen(function* acceptanceOrder() {
    const state = yield* acceptanceState;
    const placed = yield* apply(
      state,
      guestOrder({ lines: acceptanceLines, shippingMethod: 'PPL' }),
      'acceptance-order',
    );
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    expect(order.pricesIncludeVat).toBe(false);
    expect(order.lines.map((line) => line.unitPriceMinor)).toEqual([100, 200]);
    // Goods 221 300 net + PPL 10 661 net = 231 961; VAT 21 % once = 48 712; gross 280 673 (goods alone 2 677,73).
    expect(order.totalMinor).toBe(280_673);
    expect(order.totalVatMinor).toBe(48_712);
    expect(placed.storefrontOrder?.lines.map((line) => line.lineTotalMinor)).toEqual([242_363, 25_410]);
    // The back office reads the same numbers: the stored totals, the goods' gross and each line's gross.
    expect([order.totalMinor, order.totalVatMinor]).toEqual([
      placed.storefrontOrder?.totalMinor,
      placed.storefrontOrder?.totalVatMinor,
    ]);
    expect(goodsGrossMinor(order)).toBe(267_773);
    expect(order.lines.map((line) => lineGrossMinor(line, amountRuleOf(order)))).toEqual([242_363, 25_410]);
    // The dry run the storefront recap shows is the same order.
    const recap = yield* apply(
      state,
      guestOrder({ dryRun: true, lines: acceptanceLines, shippingMethod: 'PPL' }),
      'acceptance-recap',
    );
    expect([recap.storefrontOrder?.totalMinor, recap.storefrontOrder?.totalVatMinor]).toEqual([280_673, 48_712]);
  }),
);

it.effect('an order stored gross first keeps its stored totals; its amounts cannot be edited, its note can', () =>
  Effect.gen(function* legacyGrossOrder() {
    const state = yield* seeded;
    const placed = yield* apply(state, guestOrder(), 'legacy-order');
    const stored = EffectArray.getUnsafe(placed.state.orders, 0);
    // As OBJ-2026-0041 was stored: gross unit prices and totals summed from gross lines.
    const legacy = {
      ...stored,
      lines: stored.lines.map((line) => ({ ...line, unitPriceMinor: 28_900 })),
      pricesIncludeVat: true,
      totalMinor: 65_700,
      totalVatMinor: 7563,
    };
    const legacyState: MerchandiseState = { ...placed.state, orders: [legacy] };
    const refused = yield* Effect.flip(
      apply(
        legacyState,
        { _tag: 'EditOrder', id: legacy.id, lines: [{ productId: 'p1', quantity: 3, variantId: 'u1-v1' }] },
        'legacy-lines',
      ),
    );
    expect(isConflict(refused)).toBe(true);
    const noted = yield* apply(legacyState, { _tag: 'EditOrder', id: legacy.id, note: 'Volat předem' }, 'legacy-note');
    const kept = EffectArray.getUnsafe(noted.state.orders, 0);
    expect([kept.note, kept.totalMinor, kept.totalVatMinor, kept.pricesIncludeVat]).toEqual([
      'Volat předem',
      65_700,
      7563,
      true,
    ]);
    expect(goodsGrossMinor(kept)).toBe(57_800);
  }),
);

it.effect('refuses an order priced the old way: a gross unit price, or a total summed from gross unit prices', () =>
  Effect.gen(function* oldWay() {
    const state = yield* acceptanceState;
    const grossUnits = yield* apply(
      state,
      guestOrder({
        lines: [
          { expectedUnitPriceMinor: 121, productId: 'pa', quantity: 2003 },
          { expectedUnitPriceMinor: 242, productId: 'pb', quantity: 105 },
        ],
        shippingMethod: 'PPL',
      }),
      'gross-units',
    );
    expect(grossUnits.storefrontOrder?.issues.map((issue) => issue.code)).toEqual(['PRICE_CHANGED', 'PRICE_CHANGED']);
    expect(grossUnits.state).toBe(state);
    // 1 003 × 1,14 Kč: gross first summed 1 003 × 1,38 = 1 384,14 Kč; net first it is 1 383,54 Kč.
    const cheap = yield* apply(state, { _tag: 'ChangePrice', id: 'pa', priceMinor: 114 }, 'cheap-price');
    const cheapLines = [{ expectedUnitPriceMinor: 114, productId: 'pa', quantity: 1003 }];
    const oldTotal = yield* apply(
      cheap.state,
      guestOrder({ expectedTotalMinor: 138_414 + 12_900, lines: cheapLines }),
      'old-total',
    );
    expect(oldTotal.storefrontOrder?.outcome).toBe('REJECTED');
    expect(oldTotal.storefrontOrder?.issues[0]).toMatchObject({
      code: 'TOTAL_CHANGED',
      currentUnitPriceMinor: 151_254,
      expectedUnitPriceMinor: 151_314,
    });
    expect(oldTotal.state).toBe(cheap.state);
    const placed = yield* apply(
      cheap.state,
      guestOrder({ expectedTotalMinor: 151_254, lines: cheapLines }),
      'net-first-total',
    );
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
  }),
);

it.effect('PlaceStorefrontOrder rejects a zero owner price even when the storefront expects zero', () =>
  Effect.gen(function* zeroPrice() {
    const created = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'Zrnková káva',
        lowStockThreshold: 3,
        name: 'Vzorek bez ceny',
        priceMinor: 0,
        sku: 'FREE',
        taxClassificationCode: 'cz.vat.reduced',
        unit: 'ks',
      },
      'p0',
    );
    const stocked = yield* apply(
      created.state,
      { _tag: 'RecordStockMovement', delta: 10, productId: 'p0', reason: 'RECEIPT' },
      'm0',
    );
    const result = yield* apply(
      stocked.state,
      guestOrder({ lines: [{ expectedUnitPriceMinor: 0, productId: 'p0', quantity: 1 }] }),
      'inv-1',
    );
    expect(result.state).toBe(stocked.state);
    expect(result.storefrontOrder?.outcome).toBe('REJECTED');
    expect(result.storefrontOrder?.issues).toEqual([
      expect.objectContaining({
        code: 'PRICE_UNAVAILABLE',
        message: 'Vzorek bez ceny: cena není dostupná, položku proto nelze objednat.',
        productId: 'p0',
      }),
    ]);
    expect(result.state.orders).toHaveLength(0);
  }),
);

it.effect('PlaceStorefrontOrder rejects sold-out variants and missing variant choice', () =>
  Effect.gen(function* unavailable() {
    const state = yield* seeded;
    const soldOut = yield* apply(
      state,
      guestOrder({ lines: [{ expectedUnitPriceMinor: 88_304, productId: 'p1', quantity: 1, variantId: 'u1-v2' }] }),
      'inv-1',
    );
    expect(soldOut.storefrontOrder?.issues.map((issue) => issue.code)).toEqual(['OUT_OF_STOCK']);
    const noVariant = yield* apply(
      state,
      guestOrder({ lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 1 }] }),
      'inv-2',
    );
    expect(noVariant.storefrontOrder?.issues.map((issue) => issue.code)).toEqual(['VARIANT_REQUIRED']);
  }),
);

it.effect('EditOrder credits only its existing debited variant when checking replacement stock', () =>
  Effect.gen(function* editDebitedStock() {
    const state = yield* seeded;
    const placed = yield* apply(
      state,
      guestOrder({ lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 8, variantId: 'u1-v1' }] }),
      'inv-place',
    );
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    const [product] = state.products;
    if (order === undefined || product === undefined) {
      return yield* Effect.die(new Error('The native fixture must place its product order'));
    }
    expect(recordOf(product, placed.state.movements).variantRecords?.[0]?.stockOnHand).toBe(2);
    for (const quantity of [8, 7, 10]) {
      const edited = yield* apply(
        placed.state,
        { _tag: 'EditOrder', id: order.id, lines: [{ productId: 'p1', quantity, variantId: 'u1-v1' }] },
        `inv-edit-${quantity}`,
      );
      expect(edited.state.orders[0]?.lines[0]?.quantity).toBe(quantity);
      expect(recordOf(product, edited.state.movements).variantRecords?.[0]?.stockOnHand).toBe(10 - quantity);
      const added = edited.state.movements.slice(placed.state.movements.length);
      expect(added.map((movement) => movement.delta)).toEqual(quantity === 8 ? [] : [8 - quantity]);
      expect(added.every((movement) => movement.reason === 'ORDER' && movement.reference === order.number)).toBe(true);
    }
    const reduced = yield* apply(
      placed.state,
      { _tag: 'EditOrder', id: order.id, lines: [{ productId: 'p1', quantity: 7, variantId: 'u1-v1' }] },
      'inv-reduce',
    );
    const increased = yield* apply(
      reduced.state,
      { _tag: 'EditOrder', id: order.id, lines: [{ productId: 'p1', quantity: 10, variantId: 'u1-v1' }] },
      'inv-increase',
    );
    expect(recordOf(product, increased.state.movements).variantRecords?.[0]?.stockOnHand).toBe(0);
    const unreserved = { ...placed.state, movements: state.movements };
    const unreservedEdit = yield* Effect.flip(
      apply(
        unreserved,
        { _tag: 'EditOrder', id: order.id, lines: [{ productId: 'p1', quantity: 11, variantId: 'u1-v1' }] },
        'inv-unreserved',
      ),
    );
    expect(isConflict(unreservedEdit)).toBe(true);
    for (const lines of [
      [{ productId: 'p1', quantity: 11, variantId: 'u1-v1' }],
      [{ productId: 'p1', quantity: 1, variantId: 'u1-v2' }],
      [
        { productId: 'p1', quantity: 7, variantId: 'u1-v1' },
        { productId: 'p1', quantity: 7, variantId: 'u1-v1' },
      ],
    ]) {
      const rejected = yield* Effect.flip(
        apply(placed.state, { _tag: 'EditOrder', id: order.id, lines }, 'inv-reject'),
      );
      expect(isConflict(rejected)).toBe(true);
    }
    return yield* Effect.void;
  }),
);

it.effect('EditOrder uses the adopted minimum multiple while restoring the original stock debit', () =>
  Effect.gen(function* editMinimumMultiple() {
    const source = yield* seeded;
    const state = {
      ...source,
      products: source.products.map((product) => ({
        ...product,
        variants: (product.variants ?? []).map((variant) => ({
          ...variant,
          minimumQuantity: 2,
          orderQuantityMode: 'MINIMUM_MULTIPLE' as const,
          packageQuantity: 200,
        })),
      })),
    };
    const placed = yield* apply(
      state,
      guestOrder({ lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 8, variantId: 'u1-v1' }] }),
      'inv-minimum-place',
    );
    const orderId = EffectArray.getUnsafe(placed.state.orders, 0).id;
    const edited = yield* apply(
      placed.state,
      { _tag: 'EditOrder', id: orderId, lines: [{ productId: 'p1', quantity: 10, variantId: 'u1-v1' }] },
      'inv-minimum-edit',
    );
    expect(EffectArray.getUnsafe(EffectArray.getUnsafe(edited.state.orders, 0).lines, 0).quantity).toBe(10);
    expect(
      recordOf(EffectArray.getUnsafe(edited.state.products, 0), edited.state.movements).variantRecords?.[0]
        ?.stockOnHand,
    ).toBe(0);
    for (const quantity of [7, 12]) {
      const failure = yield* apply(
        placed.state,
        { _tag: 'EditOrder', id: orderId, lines: [{ productId: 'p1', quantity, variantId: 'u1-v1' }] },
        `inv-minimum-reject-${quantity}`,
      ).pipe(Effect.flip);
      expect(isConflict(failure)).toBe(true);
    }
  }),
);

it('order edit quantity rules retain minimum, package and absolute limits after restoring its debit', () => {
  const unit = { minimumQuantity: 4, packageQuantity: 2, stockOnHand: 2 };
  const rules = orderQuantityRules(unit, 8);
  expect(rules).toEqual({ maximum: 10, minimum: 4, multipleRequired: true, step: 2 });
  for (const quantity of [4, 6, 8, 10]) {
    expect(isOrderQuantityValid(quantity, rules)).toBe(true);
  }
  for (const quantity of [2, 7, 12]) {
    expect(isOrderQuantityValid(quantity, rules)).toBe(false);
  }
  expect(orderQuantityRules(unit).maximum).toBe(2);
  expect(orderQuantityRules({ stockOnHand: 1_000_000 }, 8).maximum).toBe(1_000_000);
});

it.effect('EditOrder recomputes totals and records before/after history; DELIVERED needs SHIPPED first', () =>
  Effect.gen(function* edit() {
    const state = yield* seeded;
    const placed = yield* apply(state, guestOrder(), 'inv-1');
    const orderId = EffectArray.getUnsafe(placed.state.orders, 0).id;
    const edited = yield* apply(
      placed.state,
      {
        _tag: 'EditOrder',
        id: orderId,
        lines: [{ productId: 'p1', quantity: 3, unitPriceMinor: 27_000, variantId: 'u1-v1' }],
        reason: 'Telefonická změna',
        shipping: { method: 'PPL', priceMinor: 9900 },
      },
      'inv-2',
    );
    const order = EffectArray.getUnsafe(edited.state.orders, 0);
    // Net first: 3 × 270,00 at 12 % (VAT 97,20) and PPL 99,00 gross = 81,82 net at 21 % (VAT 17,18).
    expect(order.totalMinor).toBe(100_620);
    expect(order.history?.map((entry) => entry.kind)).toEqual(['CREATED', 'LINES', 'SHIPPING']);
    expect(order.history?.[1]?.reason).toBe('Telefonická změna');
    const skip = yield* Effect.flip(
      apply(edited.state, { _tag: 'ChangeOrderStatus', id: orderId, status: 'DELIVERED' }, 'inv-3'),
    );
    expect(isConflict(skip)).toBe(true);
    const confirmed = yield* apply(
      edited.state,
      { _tag: 'ChangeOrderStatus', id: orderId, status: 'CONFIRMED' },
      'inv-4',
    );
    const packing = yield* apply(
      confirmed.state,
      { _tag: 'ChangeOrderStatus', id: orderId, status: 'PACKING' },
      'inv-5',
    );
    const shipped = yield* apply(packing.state, { _tag: 'ChangeOrderStatus', id: orderId, status: 'SHIPPED' }, 'inv-6');
    const done = yield* apply(shipped.state, { _tag: 'ChangeOrderStatus', id: orderId, status: 'DELIVERED' }, 'inv-7');
    expect(done.state.orders[0]?.status).toBe('DELIVERED');
    expect(done.state.orders[0]?.history?.filter((entry) => entry.kind === 'STATUS')).toHaveLength(4);
  }),
);

it.effect('ChangePrice on a variant appends its own price history', () =>
  Effect.gen(function* variantPrice() {
    const state = yield* seeded;
    const changed = yield* apply(
      state,
      { _tag: 'ChangePrice', id: 'p1', priceMinor: 26_696, variantId: 'u1-v1' },
      'c1',
    );
    const record = recordOf(EffectArray.getUnsafe(changed.state.products, 0), changed.state.movements);
    const variant = record.variantRecords?.[0];
    expect(variant?.grossPriceMinor).toBe(29_900);
    expect(variant?.priceHistory).toHaveLength(2);
  }),
);

it.effect('a product with variants refuses a stock movement without a variant', () =>
  Effect.gen(function* variantMovement() {
    const state = yield* seeded;
    const failure = yield* Effect.flip(
      apply(state, { _tag: 'RecordStockMovement', delta: 10, productId: 'p1', reason: 'RECEIPT' }, 'm2'),
    );
    expect(isConflict(failure)).toBe(true);
  }),
);

it.effect('CreateProduct generates a public, unique slug without extra storefront configuration', () =>
  Effect.gen(function* automaticSlugs() {
    const command: CommandInput = {
      _tag: 'CreateProduct',
      active: true,
      category: 'Šrouby',
      lowStockThreshold: 0,
      name: 'Šroub DIN 933 / nerez M8',
      priceMinor: 1200,
      sku: 'AKR-M8',
      taxClassificationCode: 'cz.vat.standard',
      unit: 'ks',
    };
    const first = yield* apply(empty, command, 'p1');
    const second = yield* apply(first.state, { ...command, sku: 'AKR-M8-2' }, 'p2');
    const third = yield* apply(second.state, { ...command, sku: 'AKR-M8-3' }, 'p3');
    expect(third.state.products.map((product) => product.slug)).toEqual([
      'sroub-din-933-nerez-m8',
      'sroub-din-933-nerez-m8-2',
      'sroub-din-933-nerez-m8-3',
    ]);
    const renamed = yield* apply(third.state, { _tag: 'UpdateProduct', id: 'p1', patch: { name: 'Nový název' } }, 'u1');
    expect(renamed.state.products[0]?.slug).toBe('sroub-din-933-nerez-m8');
    const explicit = yield* apply(renamed.state, { ...command, sku: 'AKR-M8-4', slug: 'moje-adresa' }, 'p4');
    expect(explicit.state.products[3]?.slug).toBe('moje-adresa');
    const duplicate = yield* Effect.flip(
      apply(explicit.state, { ...command, sku: 'AKR-M8-5', slug: 'moje-adresa' }, 'p5'),
    );
    expect(isConflict(duplicate)).toBe(true);
  }),
);

it.effect('UpdateProduct swaps outside photos next to uploads but never adds, drops or reorders an upload', () =>
  Effect.gen(function* mixedGallery() {
    const state = yield* seeded;
    const [first, second, other] = ['1', '2', '3'].map((n) => `media:00000000-0000-4000-8000-00000000000${n}`);
    const old = 'https://www.akros.cz/data/product/a.jpg';
    const cdn = 'https://cdn.example.com/images/a.jpg';
    const mixed: MerchandiseState = {
      ...state,
      products: state.products.map((product) => ({
        ...product,
        images: [old, `${first}`, `${second}`],
        imageSrc: old,
      })),
    };
    const save = (images: readonly string[]) =>
      apply(mixed, { _tag: 'UpdateProduct', id: 'p1', patch: { images } }, 'u2');
    const saved = yield* save([cdn, `${first}`, `${second}`]);
    expect(saved.state.products[0]).toMatchObject({ images: [cdn, first, second], imageSrc: cdn });
    for (const images of [
      [cdn, `${first}`],
      [cdn, `${second}`, `${first}`],
      [`${first}`, `${second}`, `${other}`],
    ]) {
      expect(isConflict(yield* Effect.flip(save(images)))).toBe(true);
    }
  }),
);

it.effect('generated slugs stay URL-safe and bounded even for punctuation or long names', () =>
  Effect.gen(function* safeSlugs() {
    const state = yield* seeded;
    const source = EffectArray.getUnsafe(state.products, 0);
    const command = {
      _tag: 'CreateProduct' as const,
      active: true,
      category: source.category,
      lowStockThreshold: 0,
      priceMinor: 100,
      taxClassificationCode: 'cz.vat.standard' as const,
      unit: 'ks' as const,
    };
    const punctuation = yield* apply(state, { ...command, name: '🔩', sku: 'M8/Č' }, 'p2');
    expect(punctuation.state.products[1]?.slug).toBe('m8-c');
    const fallback = yield* apply(punctuation.state, { ...command, name: '🔩', sku: '---' }, 'p3');
    expect(fallback.state.products[2]?.slug).toBe('produkt');
    const long = yield* apply(fallback.state, { ...command, name: 'Š'.repeat(200), sku: 'LONG' }, 'p4');
    expect(long.state.products[3]?.slug).toMatch(/^[a-z0-9-]{1,120}$/u);
    yield* Schema.encodeEffect(MerchandiseCommandSchema)(
      decodeCommand({
        _tag: 'UpdateProduct',
        id: 'p4',
        patch: { slug: long.state.products[3]?.slug },
      }),
    );
  }),
);

it.effect('UpdateProduct and CreateProduct refuse a storefront slug another product uses', () =>
  Effect.gen(function* duplicateSlug() {
    const state = yield* seeded;
    const named = yield* apply(state, { _tag: 'UpdateProduct', id: 'p1', patch: { slug: 'etiopie' } }, 'u2');
    const second = yield* apply(
      named.state,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'Zrnková káva',
        lowStockThreshold: 3,
        name: 'Keňa',
        priceMinor: 25_804,
        sku: 'KEN',
        taxClassificationCode: 'cz.vat.reduced',
        unit: 'ks',
      },
      'p2',
    );
    const taken = yield* Effect.flip(
      apply(second.state, { _tag: 'UpdateProduct', id: 'p2', patch: { slug: 'Etiopie' } }, 'u3'),
    );
    expect(isConflict(taken)).toBe(true);
    const same = yield* apply(named.state, { _tag: 'UpdateProduct', id: 'p1', patch: { slug: 'etiopie' } }, 'u4');
    expect(same.state.products[0]?.slug).toBe('etiopie');
  }),
);

it.effect('refuses a removed variant even after the final variant disappears', () =>
  Effect.gen(function* removedVariant() {
    const current = yield* seeded;
    const withoutVariants: MerchandiseState = {
      ...current,
      products: current.products.map((product) => ({ ...product, variants: [] })),
    };
    const refused = yield* apply(withoutVariants, guestOrder(), 'removed-variant-order');
    expect(refused.storefrontOrder?.issues[0]?.code).toBe('VARIANT_REQUIRED');
    expect(refused.state).toBe(withoutVariants);
    const baseOrder = guestOrder({
      lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 2 }],
    });
    const accepted = yield* apply(withoutVariants, baseOrder, 'base-product-order');
    expect(accepted.storefrontOrder?.outcome).toBe('PLACED');
    expect(accepted.state.orders[0]?.lines[0]?.variantId).toBeUndefined();
  }),
);

it.effect('uses the stored base gross below the first discount break for products and variants', () =>
  Effect.gen(function* belowFirstTier() {
    const current = yield* seeded;
    for (const variantProduct of [true, false]) {
      const tier = { minimumQuantity: 10, priceExcludingVatMinor: 20_000, priceMinor: 22_400 };
      const tiered: MerchandiseState = {
        ...current,
        products: current.products.map((product) => ({
          ...product,
          grossPriceMinor: 28_900,
          priceTiers: [tier],
          variants: variantProduct
            ? (product.variants ?? []).map((variant) => ({ ...variant, grossPriceMinor: 28_900, priceTiers: [tier] }))
            : [],
        })),
      };
      const identity = variantProduct ? { variantId: 'u1-v1' } : {};
      const accepted = yield* apply(
        tiered,
        guestOrder({
          lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 2, ...identity }],
        }),
        'base-price-order',
      );
      expect(accepted.storefrontOrder?.outcome).toBe('PLACED');
      expect(accepted.state.orders[0]?.lines[0]?.unitPriceMinor).toBe(25_804);
      const refused = yield* apply(
        tiered,
        guestOrder({
          lines: [{ expectedUnitPriceMinor: 20_000, productId: 'p1', quantity: 2, ...identity }],
        }),
        'discount-too-early',
      );
      expect(refused.storefrontOrder?.issues[0]?.code).toBe('PRICE_CHANGED');
      expect(refused.state).toBe(tiered);
      const discounted = yield* apply(
        tiered,
        guestOrder({
          lines: [{ expectedUnitPriceMinor: 20_000, productId: 'p1', quantity: 10, ...identity }],
        }),
        'discount-at-break',
      );
      expect(discounted.storefrontOrder?.outcome).toBe('PLACED');
      expect(discounted.state.orders[0]?.lines[0]?.unitPriceMinor).toBe(20_000);
    }
  }),
);

it.effect('sums duplicate original lines for the edit stock allowance without allowing overselling', () =>
  Effect.gen(function* duplicateEditAllowance() {
    const stocked = yield* seeded;
    const placed = yield* apply(stocked, guestOrder(), 'duplicate-order');
    const duplicated: MerchandiseState = {
      ...placed.state,
      orders: placed.state.orders.map((order) => ({
        ...order,
        lines: order.lines.flatMap((line) => [
          { ...line, quantity: 1 },
          { ...line, quantity: 1 },
        ]),
      })),
    };
    const edited = yield* apply(
      duplicated,
      {
        _tag: 'EditOrder',
        id: 'duplicate-order',
        lines: [{ productId: 'p1', quantity: 10, variantId: 'u1-v1' }],
      },
      'use-full-stock',
    );
    expect(edited.state.orders[0]?.lines).toHaveLength(1);
    expect(edited.state.orders[0]?.lines[0]?.quantity).toBe(10);
    expect(edited.state.movements.at(-1)?.delta).toBe(-8);
    const refused = yield* apply(
      duplicated,
      {
        _tag: 'EditOrder',
        id: 'duplicate-order',
        lines: [{ productId: 'p1', quantity: 11, variantId: 'u1-v1' }],
      },
      'exceed-full-stock',
    ).pipe(Effect.flip);
    expect(isConflict(refused)).toBe(true);
  }),
);

it.effect('consumes exact remaining fractional stock and cancels without a floating residue', () =>
  Effect.gen(function* exactFractionalStock() {
    const current = yield* seeded;
    const fractional: MerchandiseState = {
      ...current,
      movements: current.movements.map((movement) => ({ ...movement, delta: 0.3 })),
      products: current.products.map((product) => ({
        ...product,
        variants: (product.variants ?? []).map((variant) => ({
          ...variant,
          minimumQuantity: 0.1,
          packageQuantity: 0.1,
        })),
      })),
    };
    const first = yield* apply(
      fractional,
      guestOrder({
        clientRequestId: 'fraction-first',
        lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 0.1, variantId: 'u1-v1' }],
      }),
      'fraction-1',
    );
    expect(first.storefrontOrder?.outcome).toBe('PLACED');
    expect(
      recordOf(EffectArray.getUnsafe(first.state.products, 0), first.state.movements).variantRecords?.[0]?.stockOnHand,
    ).toBe(0.2);
    const second = yield* apply(
      first.state,
      guestOrder({
        clientRequestId: 'fraction-second',
        lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 0.2, variantId: 'u1-v1' }],
      }),
      'fraction-2',
    );
    expect(second.storefrontOrder?.outcome).toBe('PLACED');
    expect(
      recordOf(EffectArray.getUnsafe(second.state.products, 0), second.state.movements).variantRecords?.[0]
        ?.stockOnHand,
    ).toBe(0);
    const refused = yield* apply(
      second.state,
      guestOrder({
        clientRequestId: 'fraction-excess',
        lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 0.1, variantId: 'u1-v1' }],
      }),
      'fraction-3',
    );
    expect(refused.storefrontOrder?.outcome).toBe('REJECTED');
    expect(refused.state).toBe(second.state);
    const cancelled = yield* apply(
      second.state,
      { _tag: 'ChangeOrderStatus', id: 'fraction-2', status: 'CANCELLED' },
      'fraction-return',
    );
    expect(
      recordOf(EffectArray.getUnsafe(cancelled.state.products, 0), cancelled.state.movements).variantRecords?.[0]
        ?.stockOnHand,
    ).toBe(0.2);
  }),
);

it('refuses order quantities with more precision than the ledger can retain', () => {
  expect(Schema.is(MerchandiseCommandSchema)(decodeCommand(guestOrder()))).toBe(true);
  const encoded = guestOrder({
    lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 0.1234567, variantId: 'u1-v1' }],
  });
  expect(Schema.is(Schema.toEncoded(MerchandiseCommandSchema))(encoded)).toBe(false);
});

it.effect('refuses below-tier checkout when the tiered catalog has no authoritative base gross', () =>
  Effect.gen(function* missingBaseGross() {
    const current = yield* seeded;
    const noBase: MerchandiseState = {
      ...current,
      products: current.products.map((product) => ({
        ...product,
        variants: (product.variants ?? []).map(({ grossPriceMinor: _missing, ...variant }) => ({
          ...variant,
          priceTiers: [{ minimumQuantity: 10, priceExcludingVatMinor: 20_000, priceMinor: 22_400 }],
        })),
      })),
    };
    const refused = yield* apply(noBase, guestOrder(), 'missing-base-price');
    expect(refused.storefrontOrder?.issues[0]?.code).toBe('PRICE_UNAVAILABLE');
    expect(refused.state).toBe(noBase);
    return yield* Effect.void;
  }),
);

it.effect('owner checkout uses variant-only minimum and package constraints, independently of the parent', () =>
  Effect.gen(function* variantOnlyPurchaseConstraints() {
    const current = yield* seeded;
    const parentConstrained: MerchandiseState = {
      ...current,
      products: current.products.map((product) => ({ ...product, minimumQuantity: 10, packageQuantity: 10 })),
    };
    const accepted = yield* apply(parentConstrained, guestOrder(), 'variant-own-rules');
    expect(accepted.storefrontOrder?.outcome).toBe('PLACED');
    expect(accepted.state.orders[0]?.lines[0]?.quantity).toBe(2);
    const variantConstrained: MerchandiseState = {
      ...parentConstrained,
      products: parentConstrained.products.map((product) => ({
        ...product,
        variants: (product.variants ?? []).map((variant) => ({ ...variant, minimumQuantity: 3, packageQuantity: 3 })),
      })),
    };
    const refused = yield* apply(variantConstrained, guestOrder(), 'variant-explicit-rules');
    expect(refused.storefrontOrder?.issues[0]?.code).toBe('MINIMUM_QUANTITY');
    expect(refused.state).toBe(variantConstrained);
    return yield* Effect.void;
  }),
);

it.effect('online gateway orders start pending and record only confirmed mock payment outcomes idempotently', () =>
  Effect.gen(function* onlinePayment() {
    const state = yield* seeded;
    const placed = yield* apply(
      state,
      guestOrder({ clientRequestId: 'online-request-0001', paymentMethod: 'ONLINE_GATEWAY' }),
      'online-order',
    );
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    expect(placed.storefrontOrder?.paymentStatus).toBe('PENDING');
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    expect(order.payment).toMatchObject({
      label: 'Platba kartou',
      method: 'ONLINE_GATEWAY',
      priceMinor: 0,
      status: 'PENDING',
    });
    expect(order.payment).not.toHaveProperty('provider');
    expect(order.payment).not.toHaveProperty('providerRef');
    const providerRef = 'mock-00000000-0000-0000-0000-000000000001';
    const paid = yield* apply(
      placed.state,
      { _tag: 'RecordStorefrontPayment', orderId: order.id, outcome: 'PAID', provider: 'MOCK_HOSTED', providerRef },
      'payment-paid',
    );
    expect(paid.storefrontOrder).toMatchObject({
      orderId: order.id,
      orderNumber: order.number,
      outcome: 'PAYMENT_RECORDED',
      payment: { provider: 'MOCK_HOSTED', providerRef, status: 'PAID' },
      paymentStatus: 'PAID',
    });
    const paidOrder = EffectArray.getUnsafe(paid.state.orders, 0);
    expect(paidOrder.payment).toMatchObject({ provider: 'MOCK_HOSTED', providerRef, status: 'PAID' });
    expect(paidOrder.history?.at(-1)).toMatchObject({
      after: 'Platba zaplacena',
      before: 'Platba čeká na provedení',
      kind: 'PAYMENT',
    });
    const replay = yield* apply(
      paid.state,
      { _tag: 'RecordStorefrontPayment', orderId: order.id, outcome: 'PAID', provider: 'MOCK_HOSTED', providerRef },
      'payment-replay',
    );
    expect(replay.state).toBe(paid.state);
    const conflict = yield* apply(
      paid.state,
      { _tag: 'RecordStorefrontPayment', orderId: order.id, outcome: 'FAILED', provider: 'MOCK_HOSTED', providerRef },
      'payment-conflict',
    ).pipe(Effect.flip);
    expect(isConflict(conflict)).toBe(true);
    // A second successful payment from another gateway session of a paid order is refused, never a double payment.
    const secondPayment = yield* apply(
      paid.state,
      {
        _tag: 'RecordStorefrontPayment',
        orderId: order.id,
        outcome: 'PAID',
        provider: 'MOCK_HOSTED',
        providerRef: 'mock-00000000-0000-0000-0000-000000000009',
      },
      'payment-twice',
    ).pipe(Effect.flip);
    expect(isConflict(secondPayment)).toBe(true);
    // The shopper cancels on the gateway, then pays from a fresh session: both attempts are on the order.
    const cancelledAttempt = yield* apply(
      placed.state,
      {
        _tag: 'RecordStorefrontPayment',
        orderId: order.id,
        outcome: 'CANCELLED',
        provider: 'MOCK_HOSTED',
        providerRef: 'mock-00000000-0000-0000-0000-000000000002',
      },
      'payment-cancelled-attempt',
    );
    expect(EffectArray.getUnsafe(cancelledAttempt.state.orders, 0).payment?.status).toBe('CANCELLED');
    const retried = yield* apply(
      cancelledAttempt.state,
      {
        _tag: 'RecordStorefrontPayment',
        orderId: order.id,
        outcome: 'PAID',
        provider: 'MOCK_HOSTED',
        providerRef: 'mock-00000000-0000-0000-0000-000000000003',
      },
      'payment-retry',
    );
    expect(retried.storefrontOrder).toMatchObject({ outcome: 'PAYMENT_RECORDED', paymentStatus: 'PAID' });
    const retriedOrder = EffectArray.getUnsafe(retried.state.orders, 0);
    expect(retriedOrder.payment).toMatchObject({
      providerRef: 'mock-00000000-0000-0000-0000-000000000003',
      status: 'PAID',
    });
    expect(retriedOrder.history?.filter((entry) => entry.kind === 'PAYMENT')).toMatchObject([
      { after: 'Platba zrušena', before: 'Platba čeká na provedení' },
      { after: 'Platba zaplacena', before: 'Platba zrušena' },
    ]);
    // A failed attempt is retried the same way.
    const failedAttempt = yield* apply(
      placed.state,
      {
        _tag: 'RecordStorefrontPayment',
        orderId: order.id,
        outcome: 'FAILED',
        provider: 'MOCK_HOSTED',
        providerRef: 'mock-00000000-0000-0000-0000-000000000004',
      },
      'payment-failed-attempt',
    );
    const afterFailure = yield* apply(
      failedAttempt.state,
      {
        _tag: 'RecordStorefrontPayment',
        orderId: order.id,
        outcome: 'PAID',
        provider: 'MOCK_HOSTED',
        providerRef: 'mock-00000000-0000-0000-0000-000000000005',
      },
      'payment-after-failure',
    );
    expect(EffectArray.getUnsafe(afterFailure.state.orders, 0).payment?.status).toBe('PAID');
    // Staff cancel an order still waiting for its card payment: a late gateway outcome records nothing.
    const cancelled = yield* apply(
      placed.state,
      { _tag: 'ChangeOrderStatus', id: order.id, status: 'CANCELLED' },
      'cancel-unpaid',
    );
    const late = yield* apply(
      cancelled.state,
      { _tag: 'RecordStorefrontPayment', orderId: order.id, outcome: 'PAID', provider: 'MOCK_HOSTED', providerRef },
      'payment-after-cancel',
    );
    expect(late.storefrontOrder).toMatchObject({
      issues: [{ code: 'ORDER_NOT_PAYABLE' }],
      outcome: 'REJECTED',
    });
    expect(late.entityIds).toEqual([]);
    expect(late.state).toBe(cancelled.state);
    // Settling the submission now answers the cancelled order as it is, never a stored earlier answer.
    const settled = yield* apply(
      cancelled.state,
      { _tag: 'AbandonStorefrontSubmission', clientRequestId: 'online-request-0001' },
      'settle-cancelled',
    );
    expect(settled.storefrontOrder).toMatchObject({ outcome: 'REPLAYED', status: 'CANCELLED' });
    const cash = yield* apply(
      state,
      guestOrder({ clientRequestId: 'cash-request-0001', paymentMethod: 'CASH_ON_DELIVERY' }),
      'cash-order',
    );
    const cashOrder = EffectArray.getUnsafe(cash.state.orders, 0);
    expect(cashOrder.payment?.status).toBe('UNPAID');
    const refused = yield* apply(
      cash.state,
      { _tag: 'RecordStorefrontPayment', orderId: cashOrder.id, outcome: 'PAID', provider: 'MOCK_HOSTED', providerRef },
      'cash-refused',
    ).pipe(Effect.flip);
    expect(isConflict(refused)).toBe(true);
  }),
);

it.effect(
  'a Comgate attempt records its transId as PENDING, replays PAID once and lets a cancelled attempt retry',
  () =>
    Effect.gen(function* comgatePayment() {
      const state = yield* seeded;
      const placed = yield* apply(
        state,
        guestOrder({ clientRequestId: 'comgate-request-0001', paymentMethod: 'ONLINE_GATEWAY' }),
        'comgate-order',
      );
      const order = EffectArray.getUnsafe(placed.state.orders, 0);
      const pending = yield* apply(
        placed.state,
        {
          _tag: 'RecordStorefrontPayment',
          orderId: order.id,
          outcome: 'PENDING',
          provider: 'COMGATE',
          providerRef: 'CG-1',
        },
        'comgate-pending',
      );
      expect(EffectArray.getUnsafe(pending.state.orders, 0).payment).toMatchObject({
        provider: 'COMGATE',
        providerRef: 'CG-1',
        status: 'PENDING',
      });
      const paid = yield* apply(
        pending.state,
        {
          _tag: 'RecordStorefrontPayment',
          orderId: order.id,
          outcome: 'PAID',
          provider: 'COMGATE',
          providerRef: 'CG-1',
        },
        'comgate-paid',
      );
      expect(paid.storefrontOrder).toMatchObject({
        outcome: 'PAYMENT_RECORDED',
        payment: { provider: 'COMGATE', providerRef: 'CG-1', status: 'PAID' },
        paymentStatus: 'PAID',
      });
      const duplicate = yield* apply(
        paid.state,
        {
          _tag: 'RecordStorefrontPayment',
          orderId: order.id,
          outcome: 'PAID',
          provider: 'COMGATE',
          providerRef: 'CG-1',
        },
        'comgate-duplicate',
      );
      expect(duplicate.state).toBe(paid.state);
      // After cancellation a new Comgate attempt stores its new transId.
      const cancelled = yield* apply(
        pending.state,
        {
          _tag: 'RecordStorefrontPayment',
          orderId: order.id,
          outcome: 'CANCELLED',
          provider: 'COMGATE',
          providerRef: 'CG-1',
        },
        'comgate-cancelled',
      );
      const retried = yield* apply(
        cancelled.state,
        {
          _tag: 'RecordStorefrontPayment',
          orderId: order.id,
          outcome: 'PENDING',
          provider: 'COMGATE',
          providerRef: 'CG-2',
        },
        'comgate-retry-pending',
      );
      expect(EffectArray.getUnsafe(retried.state.orders, 0).payment).toMatchObject({
        provider: 'COMGATE',
        providerRef: 'CG-2',
        status: 'PENDING',
      });
    }),
);

/** The issue codes of a storefront answer. */
const issueOf = (result: { storefrontOrder?: { issues: readonly { code: string }[] } }) =>
  result.storefrontOrder?.issues.map((issue) => issue.code);

it.effect('a card payment is opened again only for its own shopper until it is paid: cancel or fail, retry, pay', () =>
  Effect.gen(function* startStorefrontPayment() {
    const state = yield* seeded;
    const clientRequestId = 'retry-request-0001';
    const placed = yield* apply(state, guestOrder({ clientRequestId, paymentMethod: 'ONLINE_GATEWAY' }), 'retry-order');
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    const start = (
      from: MerchandiseState,
      proof: { clientRequestId?: string; customerAccountId?: string },
      id: string,
    ) => apply(from, { _tag: 'StartStorefrontPayment', orderId: order.id, ...proof }, id);
    const record = (from: MerchandiseState, outcome: 'PAID' | 'FAILED' | 'CANCELLED', ref: string, id: string) =>
      apply(
        from,
        {
          _tag: 'RecordStorefrontPayment',
          orderId: order.id,
          outcome,
          provider: 'MOCK_HOSTED',
          providerRef: `mock-00000000-0000-0000-0000-${ref}`,
        },
        id,
      );

    // The guest who holds the order's secret submission id gets what the gateway needs, and nothing is written.
    const opened = yield* start(placed.state, { clientRequestId }, 'start-1');
    expect(opened.storefrontOrder).toMatchObject({
      orderId: order.id,
      orderNumber: order.number,
      outcome: 'PAYMENT_STARTED',
      paymentStatus: 'PENDING',
      totalMinor: order.totalMinor,
    });
    expect(opened.entityIds).toEqual([]);
    expect(opened.state).toBe(placed.state);

    // start -> cancel -> retry -> pay
    const cancelled = yield* record(placed.state, 'CANCELLED', '000000000011', 'cancel-1');
    const reopened = yield* start(cancelled.state, { clientRequestId }, 'start-2');
    expect(reopened.storefrontOrder).toMatchObject({ outcome: 'PAYMENT_STARTED', paymentStatus: 'CANCELLED' });
    const paid = yield* record(reopened.state, 'PAID', '000000000012', 'pay-1');
    expect(EffectArray.getUnsafe(paid.state.orders, 0).payment?.status).toBe('PAID');

    // failed -> retry -> pay
    const failed = yield* record(placed.state, 'FAILED', '000000000013', 'fail-1');
    const afterFailure = yield* start(failed.state, { clientRequestId }, 'start-3');
    expect(afterFailure.storefrontOrder).toMatchObject({ outcome: 'PAYMENT_STARTED', paymentStatus: 'FAILED' });
    const paidAfterFailure = yield* record(afterFailure.state, 'PAID', '000000000014', 'pay-2');
    expect(EffectArray.getUnsafe(paidAfterFailure.state.orders, 0).payment?.status).toBe('PAID');

    // A paid order opens no new payment, with its own reason.
    const again = yield* start(paid.state, { clientRequestId }, 'start-paid');
    expect(again.storefrontOrder).toMatchObject({ outcome: 'REJECTED' });
    expect(issueOf(again)).toEqual(['ORDER_ALREADY_PAID']);
    expect(again.state).toBe(paid.state);

    // Another shopper's proof, or none, finds nothing.
    for (const proof of [{ clientRequestId: 'retry-request-0002' }, { customerAccountId: 'customer-1' }, {}]) {
      const foreign = yield* start(cancelled.state, proof, 'start-foreign');
      expect(issueOf(foreign)).toEqual(['NOT_FOUND']);
      expect(foreign.storefrontOrder).not.toHaveProperty('orderId');
      expect(foreign.storefrontOrder).not.toHaveProperty('totalMinor');
    }

    // A cancelled order cannot be paid.
    const staffCancelled = yield* apply(
      cancelled.state,
      { _tag: 'ChangeOrderStatus', id: order.id, status: 'CANCELLED' },
      'cancel-order',
    );
    expect(issueOf(yield* start(staffCancelled.state, { clientRequestId }, 'start-cancelled'))).toEqual([
      'ORDER_NOT_PAYABLE',
    ]);

    // Without the demo gateway the owner still opens the payment; the storefront decides whether it is offered.
    const withoutDemo = yield* applyWithoutGateway(
      cancelled.state,
      { _tag: 'StartStorefrontPayment', clientRequestId, orderId: order.id },
      'start-off',
    );
    expect(withoutDemo.storefrontOrder).toMatchObject({ outcome: 'PAYMENT_STARTED', paymentStatus: 'CANCELLED' });
  }),
);

it.effect('a signed-in customer reopens the card payment of their own order only', () =>
  Effect.gen(function* customerStartsPayment() {
    const placed = yield* apply(
      yield* seeded,
      guestOrder({
        clientRequestId: 'customer-retry-0001',
        customerAccountId: 'customer-1',
        paymentMethod: 'ONLINE_GATEWAY',
      }),
      'customer-retry-order',
    );
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    const own = yield* apply(
      placed.state,
      { _tag: 'StartStorefrontPayment', customerAccountId: 'customer-1', orderId: order.id },
      'customer-start',
    );
    expect(own.storefrontOrder).toMatchObject({ orderId: order.id, outcome: 'PAYMENT_STARTED' });
    const other = yield* apply(
      placed.state,
      { _tag: 'StartStorefrontPayment', customerAccountId: 'customer-2', orderId: order.id },
      'customer-start-other',
    );
    expect(other.storefrontOrder?.issues.map((issue) => issue.code)).toEqual(['NOT_FOUND']);
    // A cash on delivery order has no card payment to open.
    const cash = yield* apply(
      yield* seeded,
      guestOrder({
        clientRequestId: 'cash-retry-0001',
        customerAccountId: 'customer-1',
        paymentMethod: 'CASH_ON_DELIVERY',
      }),
      'cash-retry-order',
    );
    const cashStart = yield* apply(
      cash.state,
      {
        _tag: 'StartStorefrontPayment',
        customerAccountId: 'customer-1',
        orderId: EffectArray.getUnsafe(cash.state.orders, 0).id,
      },
      'cash-start',
    );
    expect(cashStart.storefrontOrder?.issues.map((issue) => issue.code)).toEqual(['ORDER_NOT_PAYABLE']);
  }),
);

type ErpImportResultInput = Extract<CommandInput, { _tag: 'RecordOrderErpImport' }>['result'];
const refusal = (reason: string): ErpImportResultInput => ({ _tag: 'Rejected', reason });
const document = (documentNumber: string): ErpImportResultInput => ({ _tag: 'Imported', documentNumber });

it.effect('the ERP integrator report is stored on the order: refused since the first report, then imported once', () =>
  Effect.gen(function* erpImportReports() {
    const state = yield* seeded;
    const placed = yield* apply(state, guestOrder({ clientRequestId: 'erp-request-0001' }), 'erp-order');
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    expect(order.erpImport).toBeUndefined();
    const t1 = DateTime.makeUnsafe('2026-10-19T10:15:00Z');
    const report = (from: MerchandiseState, result: ErpImportResultInput, now = t0) =>
      evolveMerchandiseState(from, decodeCommand({ _tag: 'RecordOrderErpImport', orderId: order.id, result }), {
        actor,
        now,
        resourceId: 'erp-report',
        tax: TEST_TAX,
      });
    const reason = 'Množství 2 ks není násobkem nedělitelného množství 10 ks';
    const refused = yield* report(placed.state, refusal(reason));
    const refusedOrder = EffectArray.getUnsafe(refused.state.orders, 0);
    const firstRefusal = OrderErpRejectedSchema.make({ reason, rejectedSince: t0 });
    expect(refusedOrder.erpImport).toEqual(firstRefusal);
    // An ERP report is not an order edit.
    expect(refusedOrder.updatedAt).toEqual(order.updatedAt);
    expect(refusedOrder.history).toEqual(order.history);
    // The integrator retries on every pull: the same refusal changes nothing.
    expect((yield* report(refused.state, refusal(reason), t1)).state).toBe(refused.state);
    const otherReason = 'Skladová karta je zablokovaná';
    const stillRefused = yield* report(refused.state, refusal(otherReason), t1);
    const laterRefusal = OrderErpRejectedSchema.make({ reason: otherReason, rejectedSince: t0 });
    expect(EffectArray.getUnsafe(stillRefused.state.orders, 0).erpImport).toEqual(laterRefusal);
    const imported = yield* report(stillRefused.state, document('OPP-47/2025'), t1);
    const importedOrder = EffectArray.getUnsafe(imported.state.orders, 0);
    const importedReport = OrderErpImportedSchema.make({ documentNumber: 'OPP-47/2025', reportedAt: t1 });
    expect(importedOrder.erpImport).toEqual(importedReport);
    const row = yield* orderRowOf({ legalEntityId: 'company', tenantId: actor.tenantId }, importedOrder);
    expect((yield* decodeOrderDocument(row.document)).erpImport).toEqual(importedReport);
    expect((yield* report(imported.state, document('OPP-47/2025'))).state).toBe(imported.state);
    expectErpRefusal(
      yield* report(imported.state, document('OPP-48/2025')).pipe(Effect.flip),
      'order_erp_already_imported',
      'The order is already imported as ERP document OPP-47/2025 and cannot be reported again as ERP document OPP-48/2025.',
    );
    expectErpRefusal(
      yield* report(imported.state, refusal(reason)).pipe(Effect.flip),
      'order_erp_already_imported',
      'The order is already imported as ERP document OPP-47/2025 and cannot be reported again as rejected.',
    );
  }),
);

it.effect('local acceptance: every storefront payment choice persists its state, totals and line unit', () =>
  Effect.gen(function* localPaymentAcceptance() {
    const state = yield* seeded;
    const expected = [
      ['CASH_ON_DELIVERY', 'UNPAID'],
      ['BANK_TRANSFER_ADVANCE', 'UNPAID'],
      ['ONLINE_GATEWAY', 'PENDING'],
    ] as const;
    for (const [index, [method, status]] of expected.entries()) {
      const placed = yield* apply(
        state,
        guestOrder({ clientRequestId: `acceptance-${index}-${method}`, paymentMethod: method }),
        `acceptance-${method}`,
      );
      expect(placed.storefrontOrder?.outcome).toBe('PLACED');
      expect(placed.storefrontOrder?.paymentStatus).toBe(status);
      const order = EffectArray.getUnsafe(placed.state.orders, 0);
      expect(order.payment).toMatchObject({ method, priceMinor: 0, status });
      expect(order.lines[0]?.unit).toBe('ks');
      expect(order.totalMinor).toBe(70_701);
      expect(placed.storefrontOrder?.totalMinor).toBe(order.totalMinor);
    }
  }),
);

it.effect(
  'without the demo card gateway the owner accepts online orders but records no mock PAID and accepts Comgate PAID',
  () =>
    Effect.gen(function* gatewayOff() {
      const state = yield* seeded;
      const placed = yield* applyWithoutGateway(
        state,
        guestOrder({ clientRequestId: 'card-request-0001', paymentMethod: 'ONLINE_GATEWAY' }),
        'card-off',
      );
      expect(placed.storefrontOrder?.outcome).toBe('PLACED');
      const order = EffectArray.getUnsafe(placed.state.orders, 0);
      // The demo gateway's PAID is refused while the deployment has not switched it on.
      const mockPaid = yield* applyWithoutGateway(
        placed.state,
        {
          _tag: 'RecordStorefrontPayment',
          orderId: order.id,
          outcome: 'PAID',
          provider: 'MOCK_HOSTED',
          providerRef: 'mock-00000000-0000-0000-0000-000000000001',
        },
        'card-paid-off',
      ).pipe(Effect.flip);
      expect(isConflict(mockPaid)).toBe(true);
      // A Comgate PAID comes from the storefront's verified lookup and is recorded without the demo switch.
      const comgatePaid = yield* applyWithoutGateway(
        placed.state,
        {
          _tag: 'RecordStorefrontPayment',
          orderId: order.id,
          outcome: 'PAID',
          provider: 'COMGATE',
          providerRef: 'AB12-CD34-EF56',
        },
        'comgate-paid-off',
      );
      expect(comgatePaid.storefrontOrder).toMatchObject({
        outcome: 'PAYMENT_RECORDED',
        payment: { provider: 'COMGATE', providerRef: 'AB12-CD34-EF56', status: 'PAID' },
        paymentStatus: 'PAID',
      });
    }),
);

it.effect('a guest e-mail is stored lower case however the shopper typed it', () =>
  Effect.gen(function* guestEmail() {
    const placed = yield* apply(
      yield* seeded,
      guestOrder({ contact: { email: '  Jan.Novak@Example.CZ ', name: 'Jan Novák' } }),
      'mixed-case',
    );
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    expect(order.contact?.email).toBe('jan.novak@example.cz');
    const row = yield* orderRowOf({ legalEntityId: 'company', tenantId: actor.tenantId }, order);
    expect((yield* decodeOrderDocument(row.document)).contact?.email).toBe('jan.novak@example.cz');
  }),
);

it.effect('cash on delivery is labelled as dobírka, never as cash at a store', () =>
  Effect.gen(function* codLabel() {
    const placed = yield* apply(
      yield* seeded,
      guestOrder({ clientRequestId: 'cod-request-0001', paymentMethod: 'CASH_ON_DELIVERY' }),
      'cod-label',
    );
    expect(EffectArray.getUnsafe(placed.state.orders, 0).payment?.label).toBe('Dobírka (platba při převzetí)');
  }),
);

it.effect('DPD and Toptrans orders keep the carrier code, its Czech name and its price for the ERP', () =>
  Effect.gen(function* carrierSnapshots() {
    const state = yield* seeded;
    const expected = [
      ['DPD', 'DPD – doručení na adresu', 13_900],
      ['TOPTRANS', 'Toptrans – doručení na adresu (paletová a nadrozměrná zásilka)', 59_000],
    ] as const;
    for (const [method, label, priceMinor] of expected) {
      const placed = yield* apply(
        state,
        guestOrder({ clientRequestId: `carrier-${method}-0001`, shippingMethod: method }),
        `carrier-${method}`,
      );
      expect(placed.storefrontOrder?.outcome).toBe('PLACED');
      expect(EffectArray.getUnsafe(placed.state.orders, 0).shipping).toEqual({
        label,
        method,
        priceMinor,
        vatRate: 21,
      });
    }
  }),
);

const ERP_DOCUMENT = { id: '2A00000101', number: 'OPP-47/2025' } as const;
const erpReadAt = DateTime.makeUnsafe('2026-10-19T11:00:00Z');
const erpLaterReadAt = DateTime.makeUnsafe('2026-10-19T12:00:00Z');
const erpReportedAt = DateTime.makeUnsafe('2026-10-19T13:00:00Z');
type StateReportInput = Extract<ErpImportResultInput, { _tag: 'StateReported' }>;
const stateReport = (observedAt: string, fields: Partial<StateReportInput> = {}): StateReportInput => ({
  _tag: 'StateReported',
  erpDocument: ERP_DOCUMENT,
  observedAt,
  ...fields,
});

it.effect('an online order cannot receive any ERP import decision before real gateway confirmation', () =>
  Effect.gen(function* awaitingGateway() {
    const placed = yield* apply(yield* seeded, guestOrder({ paymentMethod: 'ONLINE_GATEWAY' }), 'await-gateway');
    const orderId = EffectArray.getUnsafe(placed.state.orders, 0).id;
    const simulated = yield* apply(
      placed.state,
      {
        _tag: 'RecordStorefrontPayment',
        orderId,
        outcome: 'PAID',
        provider: 'MOCK_HOSTED',
        providerRef: 'mock-00000000-0000-0000-0000-000000000001',
      },
      'simulated',
    );
    for (const state of [placed.state, simulated.state]) {
      for (const result of [document(ERP_DOCUMENT.number), refusal('Cannot import')]) {
        const error = yield* apply(state, { _tag: 'RecordOrderErpImport', orderId, result }, 'gated').pipe(Effect.flip);
        expectErpRefusal(
          error,
          'order_erp_payment_unconfirmed',
          'The card payment has not been confirmed by Comgate; the order is not available for ERP import.',
        );
        expect(EffectArray.getUnsafe(state.orders, 0).erpImport).toBeUndefined();
      }
    }
  }),
);

/** A storefront order the ERP imported as OPP-47/2025. */
const importedOrder = (paymentMethod: PlaceStorefrontOrderInput['paymentMethod'] = 'BANK_TRANSFER_ADVANCE') =>
  Effect.gen(function* imported() {
    const placed = yield* apply(yield* seeded, guestOrder({ clientRequestId: 'erp-state-0001', paymentMethod }), 'erp');
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    const eligible =
      paymentMethod === 'ONLINE_GATEWAY'
        ? yield* apply(
            placed.state,
            {
              _tag: 'RecordStorefrontPayment',
              orderId: order.id,
              outcome: 'PAID',
              provider: 'COMGATE',
              providerRef: 'CG-1',
            },
            'verified-comgate',
          )
        : placed;
    const reported = yield* apply(
      eligible.state,
      { _tag: 'RecordOrderErpImport', orderId: order.id, result: document(ERP_DOCUMENT.number) },
      'erp-import',
    );
    return { order, state: reported.state };
  });

const reportState = (from: MerchandiseState, orderId: string, result: ErpImportResultInput, now = erpReportedAt) =>
  evolveMerchandiseState(from, decodeCommand({ _tag: 'RecordOrderErpImport', orderId, result }), {
    actor,
    now,
    resourceId: 'erp-state',
    tax: TEST_TAX,
  });

it.effect('the ERP state moves an imported order forward, skipping steps, and never back', () =>
  Effect.gen(function* erpStatus() {
    const { order, state } = yield* importedOrder();
    const shipped = yield* reportState(
      state,
      order.id,
      stateReport('2026-10-19T11:00:00Z', {
        abraStatus: 'Expedováno',
        shipments: [
          {
            carrier: 'PPL',
            trackingNumber: '40512345678',
            trackingUrl: 'https://www.ppl.cz/vyhledat-zasilku?shipmentId=40512345678',
          },
        ],
        status: 'SHIPPED',
      }),
    );
    expect(shipped.erpState).toEqual({ outcome: 'applied', paymentStatus: 'UNPAID', status: 'SHIPPED' });
    const shippedOrder = EffectArray.getUnsafe(shipped.state.orders, 0);
    expect(shippedOrder.status).toBe('SHIPPED');
    expect(shippedOrder.updatedAt).toEqual(erpReportedAt);
    expect(shippedOrder.history?.at(-1)).toMatchObject({
      actorLabel: 'ABRA',
      after: 'Předáno dopravci',
      before: 'Nová',
      kind: 'STATUS',
    });
    expect(shippedOrder.erpState).toMatchObject({
      abraStatus: 'Expedováno',
      erpDocumentId: '2A00000101',
      observedAt: erpReadAt,
    });
    expect(shippedOrder.erpState?.shipments).toHaveLength(1);
    // The same report again, a report with nothing new and an older report change nothing.
    const replay = yield* reportState(
      shipped.state,
      order.id,
      stateReport('2026-10-19T11:00:00Z', { status: 'SHIPPED' }),
    );
    expect(replay.erpState?.outcome).toBe('unchanged');
    expect(replay.state).toBe(shipped.state);
    const stale = yield* reportState(
      shipped.state,
      order.id,
      stateReport('2026-10-19T10:30:00Z', { status: 'CONFIRMED' }),
    );
    expect(stale.erpState).toMatchObject({ outcome: 'stale', status: 'SHIPPED' });
    expect(stale.state).toBe(shipped.state);
    // A newer report behind the order's status is refused, so is a cancel of a shipped order.
    const back = (status: 'CANCELLED' | 'CONFIRMED') =>
      reportState(shipped.state, order.id, stateReport('2026-10-19T12:00:00Z', { status })).pipe(Effect.flip);
    expectErpRefusal(
      yield* back('CONFIRMED'),
      'order_erp_status_backwards',
      'The ERP reports status CONFIRMED but the order is already SHIPPED; the status never moves back.',
    );
    expectErpRefusal(
      yield* back('CANCELLED'),
      'order_erp_cancel_after_shipped',
      'The ERP reports status CANCELLED but the order is already SHIPPED; a shipped order cannot be cancelled.',
    );
    // Shipments and documents are replaced as a whole when sent, kept when left out.
    const invoiced = yield* reportState(
      shipped.state,
      order.id,
      stateReport('2026-10-19T12:00:00Z', {
        documents: [{ issuedAt: '2026-10-19T11:30:00Z', kind: 'INVOICE', number: 'FV-12/2025', totalMinor: 70_701 }],
        status: 'DELIVERED',
      }),
    );
    const invoicedOrder = EffectArray.getUnsafe(invoiced.state.orders, 0);
    expect(invoicedOrder.status).toBe('DELIVERED');
    expect(invoicedOrder.erpState?.shipments).toEqual(shippedOrder.erpState?.shipments);
    expect(invoicedOrder.erpState?.documents?.map((entry) => entry.number)).toEqual(['FV-12/2025']);
    expect(invoicedOrder.erpState?.observedAt).toEqual(erpLaterReadAt);
    // The customer sees shipments and document numbers, never the ERP's ids or raw state.
    const answer = yield* Schema.encodeEffect(StorefrontRecordsAnswerSchema)({
      orders: [invoicedOrder],
      products: [],
      revision: 1,
    });
    expect(answer.orders[0]?.erpState).toMatchObject({
      documents: [{ number: 'FV-12/2025' }],
      shipments: [{ carrier: 'PPL' }],
    });
    expect(answer.orders[0]?.erpState).not.toHaveProperty('erpDocumentId');
    expect(answer.orders[0]?.erpState).not.toHaveProperty('abraStatus');
    expect(answer.orders[0]).not.toHaveProperty('erpImport');
    // A different content under the same read time is refused rather than guessed.
    const sameInstant = yield* reportState(
      invoiced.state,
      order.id,
      stateReport('2026-10-19T12:00:00Z', { abraStatus: 'Uzavřeno' }),
    ).pipe(Effect.flip);
    expectErpRefusal(
      sameInstant,
      'order_erp_observed_at_conflict',
      'A report observed at 2026-10-19T12:00:00.000Z is already stored with different content; send a new observedAt.',
    );
  }),
);

it.effect('the ERP state of an order not imported, or imported as another document, is refused', () =>
  Effect.gen(function* erpStateIdentity() {
    const placed = yield* apply(yield* seeded, guestOrder({ clientRequestId: 'erp-state-0002' }), 'erp-waiting');
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    const waiting = yield* reportState(
      placed.state,
      order.id,
      stateReport('2026-10-19T11:00:00Z', { status: 'CONFIRMED' }),
    ).pipe(Effect.flip);
    expectErpRefusal(
      waiting,
      'order_erp_not_imported',
      'The order has not been reported as imported yet; report its import first.',
    );
    const rejected = yield* apply(
      placed.state,
      { _tag: 'RecordOrderErpImport', orderId: order.id, result: refusal('Chybí IČO') },
      'erp-rejected',
    );
    expectErpRefusal(
      yield* reportState(rejected.state, order.id, stateReport('2026-10-19T11:00:00Z')).pipe(Effect.flip),
      'order_erp_not_imported',
      'The order was last reported as rejected by the ERP, not imported; report its import first.',
    );
    const { order: imported, state } = yield* importedOrder();
    const other = yield* reportState(state, imported.id, {
      ...stateReport('2026-10-19T11:00:00Z'),
      erpDocument: { id: '2A00000101', number: 'OPP-48/2025' },
    }).pipe(Effect.flip);
    expectErpRefusal(
      other,
      'order_erp_document_mismatch',
      'The order was imported as ERP document OPP-47/2025, not OPP-48/2025.',
    );
    const stated = yield* reportState(state, imported.id, stateReport('2026-10-19T11:00:00Z'));
    const otherId = yield* reportState(stated.state, imported.id, {
      ...stateReport('2026-10-19T12:00:00Z'),
      erpDocument: { id: '2A00000102', number: ERP_DOCUMENT.number },
    }).pipe(Effect.flip);
    expectErpRefusal(
      otherId,
      'order_erp_document_id_mismatch',
      'ERP document OPP-47/2025 was reported with ERP id 2A00000101, not 2A00000102.',
    );
  }),
);

it.effect('an ERP cancel returns the order stock', () =>
  Effect.gen(function* erpCancel() {
    const { order, state } = yield* importedOrder();
    const product = EffectArray.getUnsafe(state.products, 0);
    expect(recordOf(product, state.movements).variantRecords?.[0]?.stockOnHand).toBe(8);
    const cancelled = yield* reportState(state, order.id, stateReport('2026-10-19T11:00:00Z', { status: 'CANCELLED' }));
    expect(EffectArray.getUnsafe(cancelled.state.orders, 0).status).toBe('CANCELLED');
    expect(recordOf(product, cancelled.state.movements).variantRecords?.[0]?.stockOnHand).toBe(10);
    const paidAfterCancel = yield* reportState(
      cancelled.state,
      order.id,
      stateReport('2026-10-19T12:00:00Z', { payment: { currencyCode: 'CZK', paidMinor: 70_701 } }),
    ).pipe(Effect.flip);
    expectErpRefusal(
      paidAfterCancel,
      'order_erp_payment_cancelled_order',
      'The ERP reports paidMinor 70701 of the 70701 order total but the order is CANCELLED; a cancelled order never becomes paid.',
    );
    const revived = yield* reportState(
      cancelled.state,
      order.id,
      stateReport('2026-10-19T12:00:00Z', { status: 'CONFIRMED' }),
    ).pipe(Effect.flip);
    expectErpRefusal(
      revived,
      'order_erp_order_cancelled',
      'The order is CANCELLED and stays cancelled; the ERP reports status CONFIRMED.',
    );
  }),
);

it.effect('the ERP paid amount pays a bank-transfer order only in full and never lowers it', () =>
  Effect.gen(function* erpPayment() {
    const { order, state } = yield* importedOrder();
    const partial = yield* reportState(
      state,
      order.id,
      stateReport('2026-10-19T11:00:00Z', {
        payment: { currencyCode: 'CZK', documentNumber: 'ZF-3/2025', paidMinor: 30_000 },
      }),
    );
    const partialOrder = EffectArray.getUnsafe(partial.state.orders, 0);
    expect(partial.erpState).toEqual({ outcome: 'applied', paymentStatus: 'UNPAID', status: 'NEW' });
    expect(partialOrder.payment).toMatchObject({
      erp: { documentNumber: 'ZF-3/2025', paidMinor: 30_000, reportedAt: erpReportedAt },
      method: 'BANK_TRANSFER_ADVANCE',
      status: 'UNPAID',
    });
    expect(partialOrder.payment).not.toHaveProperty('provider');
    expect(partialOrder.status).toBe('NEW');
    const paid = yield* reportState(
      partial.state,
      order.id,
      stateReport('2026-10-19T12:00:00Z', {
        payment: {
          currencyCode: 'CZK',
          documentNumber: 'ZF-3/2025',
          paidAt: '2026-10-19T11:45:00Z',
          paidMinor: 70_701,
        },
      }),
    );
    const paidOrder = EffectArray.getUnsafe(paid.state.orders, 0);
    expect(paid.erpState).toEqual({ outcome: 'applied', paymentStatus: 'PAID', status: 'NEW' });
    expect(paidOrder.payment?.status).toBe('PAID');
    expect(paidOrder.history?.at(-1)).toMatchObject({
      actorLabel: 'ABRA',
      after: 'Platba zaplacena',
      before: 'Platba neuhrazena',
      kind: 'PAYMENT',
    });
    const lower = yield* reportState(
      paid.state,
      order.id,
      stateReport('2026-10-19T13:00:00Z', { payment: { currencyCode: 'CZK', paidMinor: 10_000 } }),
    ).pipe(Effect.flip);
    expectErpRefusal(
      lower,
      'order_erp_paid_amount_decreased',
      'The ERP reports paidMinor 10000, lower than the paidMinor 70701 already reported; a paid amount never decreases.',
    );
    const otherCurrency = yield* reportState(
      state,
      order.id,
      stateReport('2026-10-19T11:00:00Z', { payment: { currencyCode: 'EUR', paidMinor: 70_701 } }),
    ).pipe(Effect.flip);
    expectErpRefusal(
      otherCurrency,
      'order_erp_currency_mismatch',
      'The ERP payment is in EUR but the order is in CZK.',
    );
  }),
);

it.effect('cash at the store goes only with personal pickup and cash on delivery only with a carrier', () =>
  Effect.gen(function* paymentShippingPairs() {
    const state = yield* seeded;
    const refusals = [
      ['CASH_AT_STORE', 'PPL'],
      ['CASH_AT_STORE', 'TOPTRANS'],
      ['CASH_ON_DELIVERY', 'OSOBNI_ODBER'],
    ] as const;
    for (const [paymentMethod, shippingMethod] of refusals) {
      const refused = yield* apply(
        state,
        guestOrder({ clientRequestId: `pair-${paymentMethod}-${shippingMethod}`, paymentMethod, shippingMethod }),
        `pair-${paymentMethod}-${shippingMethod}`,
      );
      expect(refused.storefrontOrder).toMatchObject({
        issues: [{ code: 'PAYMENT_SHIPPING_MISMATCH' }],
        outcome: 'REJECTED',
      });
      expect(refused.state.orders).toHaveLength(0);
    }
    // Online card payment is never offered with Toptrans; every other offered shipping accepts it.
    const topOnline = yield* applyAkros(
      state,
      guestOrder({
        clientRequestId: 'pair-online-toptrans-0001',
        paymentMethod: 'ONLINE_GATEWAY',
        shippingMethod: 'TOPTRANS',
      }),
      'pair-online-toptrans',
    );
    expect(topOnline.storefrontOrder).toMatchObject({
      issues: [{ code: 'PAYMENT_SHIPPING_MISMATCH' }],
      outcome: 'REJECTED',
    });
    expect(topOnline.state.orders).toHaveLength(0);
    for (const shippingMethod of ['PPL', 'DPD', 'OSOBNI_ODBER'] as const) {
      const online = yield* applyAkros(
        state,
        guestOrder({
          clientRequestId: `online-${shippingMethod.toLowerCase()}-0001`,
          paymentMethod: 'ONLINE_GATEWAY',
          shippingMethod,
        }),
        `online-${shippingMethod.toLowerCase()}`,
      );
      expect(online.storefrontOrder?.outcome).toBe('PLACED');
    }
    const placed = yield* apply(
      state,
      guestOrder({
        clientRequestId: 'cash-at-store-0001',
        paymentMethod: 'CASH_AT_STORE',
        shippingMethod: 'OSOBNI_ODBER',
      }),
      'cash-at-store',
    );
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    expect(order.payment).toEqual({
      label: 'Platba v prodejně při převzetí',
      method: 'CASH_AT_STORE',
      priceMinor: 0,
      status: 'UNPAID',
    });
    expect(order.shipping).toMatchObject({ method: 'OSOBNI_ODBER', priceMinor: 0 });
    // The store takes the cash; ABRA reports it paid like a bank transfer or dobírka.
    const imported = yield* apply(
      placed.state,
      { _tag: 'RecordOrderErpImport', orderId: order.id, result: document(ERP_DOCUMENT.number) },
      'cash-at-store-import',
    );
    const paid = yield* reportState(
      imported.state,
      order.id,
      stateReport('2026-10-19T11:00:00Z', {
        payment: { currencyCode: 'CZK', documentNumber: 'FV-9/2025', paidMinor: order.totalMinor },
      }),
    );
    expect(paid.erpState).toEqual({ outcome: 'applied', paymentStatus: 'PAID', status: 'NEW' });
  }),
);

it.effect('AKROS derives parcel and COD fees from the same discounted basket on preview and submission', () =>
  Effect.gen(function* akrosParcels() {
    const state = yield* seeded;
    const place = (overrides: Partial<PlaceStorefrontOrderInput>, products = state.products) =>
      evolveMerchandiseState(
        { ...state, products },
        decodeCommand(guestOrder({ paymentMethod: 'CASH_ON_DELIVERY', ...overrides })),
        {
          actor,
          akrosStorefront: true,
          now: t0,
          resourceId: 'parcel',
          storefrontBrand: 'AKROS',
          tax: TEST_TAX,
        },
      );
    const preview = yield* place({ dryRun: true });
    expect(preview.storefrontOrder).toMatchObject({ outcome: 'VALID', paymentMinor: 4000, shippingPriceMinor: 13_000 });
    const placed = yield* place({ expectedPaymentPriceMinor: 4000, expectedShippingPriceMinor: 13_000 });
    expect(placed.storefrontOrder).toMatchObject({
      outcome: 'PLACED',
      totalMinor: preview.storefrontOrder?.totalMinor,
    });
    expect(placed.state.orders[0]).toMatchObject({
      payment: { priceMinor: 4000 },
      shipping: { priceMinor: 13_000, requiresReview: true },
    });
    const bank = yield* place({ paymentMethod: 'BANK_TRANSFER_ADVANCE' });
    expect(bank.storefrontOrder?.paymentMinor).toBe(0);
    expect(
      EffectArray.getUnsafe(placed.state.orders, 0).totalMinor - EffectArray.getUnsafe(bank.state.orders, 0).totalMinor,
    ).toBe(4000);
    const dpd = yield* place({ shippingMethod: 'DPD' });
    expect(dpd.storefrontOrder).toMatchObject({ outcome: 'PLACED', paymentMinor: 5000, shippingPriceMinor: 15_000 });
    const stale = yield* place({ expectedPaymentPriceMinor: 0, expectedShippingPriceMinor: 12_900 });
    expect(stale.storefrontOrder?.issues.map(({ code }) => code)).toEqual([
      'SHIPPING_PRICE_CHANGED',
      'PAYMENT_PRICE_CHANGED',
    ]);
    expect(stale.state.orders).toHaveLength(0);
    const free = yield* place({
      lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 11, variantId: 'u1-v1' }],
    });
    expect(free.storefrontOrder).toMatchObject({ outcome: 'PLACED', paymentMinor: 0, shippingPriceMinor: 0 });
    const long = state.products.map((product) => ({ ...product, lengthMm: Option.some(1201) }));
    const refused = yield* place({}, long);
    expect(refused.storefrontOrder).toMatchObject({ issues: [{ code: 'SHIPPING_UNAVAILABLE' }], outcome: 'REJECTED' });
    expect(refused.state.orders).toHaveLength(0);
    const longerCarrier = yield* place({ shippingMethod: 'DPD' }, long);
    expect(longerCarrier.storefrontOrder?.outcome).toBe('PLACED');
  }),
);

it.effect('DOP-14/15 holds unpriced TOPTRANS until a single agreed freight charge replaces the estimate', () =>
  Effect.gen(function* confirmFreight() {
    const state = yield* seeded;
    const input = {
      actor,
      akrosStorefront: true,
      now: t0,
      resourceId: 'freight',
      storefrontBrand: 'AKROS',
      tax: TEST_TAX,
    };
    const request = guestOrder({
      lines: [{ expectedUnitPriceMinor: 25_804, productId: 'p1', quantity: 11, variantId: 'u1-v1' }],
      paymentMethod: 'CASH_ON_DELIVERY',
      shippingMethod: 'TOPTRANS',
    });
    const place = (extra: Partial<PlaceStorefrontOrderInput>) =>
      evolveMerchandiseState(state, decodeCommand({ ...request, ...extra }), input);
    const preview = yield* place({ dryRun: true });
    expect(preview.storefrontOrder).toMatchObject({
      outcome: 'VALID',
      paymentMinor: 0,
      shippingFromMinor: 24_000,
      shippingPriceMinor: 0,
    });
    const terms = { expectedPaymentPriceMinor: 0, expectedShippingFromMinor: 24_000, expectedShippingPriceMinor: 0 };
    for (const extra of [
      {},
      { expectedShippingPriceMinor: 59_000 },
      { expectedShippingFromMinor: 24_000, expectedShippingPriceMinor: 0 },
      { expectedPaymentPriceMinor: 0, expectedShippingFromMinor: 24_000 },
      { ...terms, expectedShippingPriceMinor: 24_000 },
      { ...terms, paymentMethod: 'ONLINE_GATEWAY' },
      { ...terms, shippingMethod: 'PPL' },
    ] as const) {
      const stale = yield* place(extra);
      expect(stale.storefrontOrder?.outcome).toBe('REJECTED');
      expect(stale.state.orders).toHaveLength(0);
    }
    const placed = yield* place(terms);
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    expect(order.shipping).toMatchObject({
      fromMinor: 24_000,
      method: 'TOPTRANS',
      priceMinor: 0,
      requiresReview: true,
    });
    expect(order.payment).toMatchObject({ method: 'CASH_ON_DELIVERY', priceMinor: 0 });
    expect(order.totalMinor).toBeGreaterThan(300_000);
    expect(order.totalMinor).toBe(preview.storefrontOrder?.totalMinor);
    const claim = { _tag: 'RecordOrderErpImport', orderId: order.id, result: document('OPP-42') } as const;
    const premature = yield* apply(placed.state, claim, 'before-price').pipe(Effect.flip);
    expect(premature).toMatchObject({ code: 'order_erp_shipping_unconfirmed' });
    const confirm = { _tag: 'ChangeOrderStatus', id: order.id, status: 'CONFIRMED' } as const;
    expect(isConflict(yield* apply(placed.state, confirm, 'before-price').pipe(Effect.flip))).toBe(true);
    const edit = (priceMinor: number): CommandInput => ({
      _tag: 'EditOrder',
      id: order.id,
      shipping: { method: 'TOPTRANS', priceMinor },
    });
    expect(isConflict(yield* apply(placed.state, edit(0), 'zero').pipe(Effect.flip))).toBe(true);
    const agreed = yield* apply(placed.state, edit(36_000), 'agreed');
    const updated = EffectArray.getUnsafe(agreed.state.orders, 0);
    expect(updated.lines).toEqual(order.lines);
    expect(updated.shipping?.priceMinor).toBe(36_000);
    expect(updated.shipping?.fromMinor).toBeUndefined();
    expect(updated.totalMinor).toBe(order.totalMinor + 36_000);
    expect(updated.history?.at(-1)?.before).toContain('od 240');
    const repeated = yield* apply(agreed.state, edit(36_000), 'repeated');
    expect(repeated.state.orders).toEqual(agreed.state.orders);
    const accepted = yield* apply(agreed.state, claim, 'after-price');
    expect(Schema.is(OrderErpImportedSchema)(accepted.state.orders[0]?.erpImport)).toBe(true);
  }),
);

it.effect(
  'AKROS keeps the selected pickup branch, not stale carrier metadata, and does not require a branch for a goods-only quote',
  () =>
    Effect.gen(function* akrosPickup() {
      const state = yield* seeded;
      const place = (overrides: Partial<PlaceStorefrontOrderInput>) =>
        evolveMerchandiseState(state, decodeCommand(guestOrder({ shippingMethod: 'OSOBNI_ODBER', ...overrides })), {
          actor,
          akrosStorefront: true,
          now: t0,
          resourceId: 'pickup',
          tax: TEST_TAX,
        });
      const preview = yield* place({ dryRun: true });
      expect(preview.storefrontOrder?.outcome).toBe('VALID');
      for (const invalid of [{}, { pickupBranch: '011', shippingMethod: 'DPD' }] as const) {
        const refused = yield* place(invalid);
        expect(refused.storefrontOrder).toMatchObject({
          issues: [{ code: 'SHIPPING_UNAVAILABLE' }],
          outcome: 'REJECTED',
        });
        expect(refused.state.orders).toHaveLength(0);
      }
      for (const [pickupBranch, title] of [
        ['001', 'Praha 8 – Ďáblice'],
        ['011', 'Ostrava – Vítkovice'],
        ['006', 'Údlice'],
      ] as const) {
        const placed = yield* place({ paymentMethod: 'CASH_AT_STORE', pickupBranch });
        expect(placed.state.orders[0]?.shipping).toMatchObject({
          label: `Osobní odběr – ${title}`,
          method: 'OSOBNI_ODBER',
          pickupBranch,
          priceMinor: 0,
        });
        const edited = yield* apply(
          placed.state,
          {
            _tag: 'EditOrder',
            id: EffectArray.getUnsafe(placed.state.orders, 0).id,
            shipping: { method: 'OSOBNI_ODBER', priceMinor: 1000 },
          },
          'pickup-edit',
        );
        const order = EffectArray.getUnsafe(edited.state.orders, 0);
        expect(order.shipping).toMatchObject({ label: `Osobní odběr – ${title}`, pickupBranch, priceMinor: 1000 });
        expect(order.history?.at(-1)?.after).toContain(title);
      }
    }),
);

const configureParcelLimit = (maxWeightGrams: number): CommandInput => ({
  _tag: 'ConfigureStorefrontCatalog',
  mainSourceProductsOnly: true,
  parcelTariffs: {
    ...defaultAkrosParcelSettings,
    PPL: { ...defaultAkrosParcelSettings.PPL, grossPriceMinor: 14_000, maxLengthCm: 130, maxWeightGrams },
  },
  storefrontAppId: 'akros-storefront',
});
const applyParcelCommand = (store: MerchandiseState, command: CommandInput) =>
  evolveMerchandiseState(store, decodeCommand(command), {
    actor,
    akrosStorefront: true,
    now: t0,
    resourceId: 'tariff',
    tax: TEST_TAX,
  });

it.effect('AKROS requires a complete delivery by default and stores the split permission without a second charge', () =>
  Effect.gen(function* shipmentPreference() {
    const state = yield* seeded;
    const note = 'Přibalit šrouby Ø 10 mm';
    const together = yield* applyParcelCommand(state, guestOrder({ note }));
    const first = EffectArray.getUnsafe(together.state.orders, 0);
    expect(first).toMatchObject({ note, shipTogether: true });
    const split = guestOrder({ note, shipTogether: false });
    const partial = yield* applyParcelCommand(state, split);
    expect(partial.state.orders[0]).toMatchObject({
      note,
      shipping: first.shipping,
      shipTogether: false,
      totalMinor: first.totalMinor,
    });
    const replay = yield* applyParcelCommand(partial.state, split);
    expect(replay.storefrontOrder?.outcome).toBe('REPLAYED');
    const changed = yield* applyParcelCommand(partial.state, guestOrder({ note, shipTogether: true })).pipe(
      Effect.flip,
    );
    expect(isConflict(changed)).toBe(true);
    const other = yield* apply(state, guestOrder(), 'other-store');
    expect(other.state.orders[0]?.shipTogether).toBeUndefined();
  }),
);

it.effect('AKROS never weighs a piece as a whole pack on a single-variant product', () =>
  Effect.gen(function* inheritedParcelWeight() {
    const state = yield* seeded;
    const configured = yield* applyParcelCommand(state, configureParcelLimit(20_000));
    const withParentWeight = (sourceUnit: string) => ({
      ...configured.state,
      products: state.products.map((product) => ({
        ...product,
        lengthMm: Option.some(100),
        sourceUnit,
        variants: product.variants?.slice(0, 1).map((variant) => ({ ...variant, sourceUnit: 'ks' })) ?? [],
        weightGrams: Option.some(11_000),
      })),
    });
    const mismatch = yield* applyParcelCommand(withParentWeight('bal'), guestOrder());
    expect(mismatch.storefrontOrder?.outcome).toBe('PLACED');
    expect(mismatch.state.orders[0]?.shipping?.requiresReview).toBe(true);
    const same = yield* applyParcelCommand(withParentWeight('KS'), guestOrder());
    expect(same.storefrontOrder?.issues[0]?.code).toBe('SHIPPING_UNAVAILABLE');
  }),
);

it.effect('edited AKROS parcel limits change the next quote and cannot be configured in another shop', () =>
  Effect.gen(function* configuredParcels() {
    const state = yield* seeded;
    const current = {
      ...state,
      products: state.products.map((product) => ({
        ...product,
        lengthMm: Option.some(1210),
        variants: product.variants?.map((variant) => ({ ...variant, weightGrams: 10_050 })) ?? [],
        weightGrams: Option.some(10_050),
      })),
    };
    const denied = yield* apply(current, configureParcelLimit(21_000), 'wrong-shop').pipe(Effect.flip);
    expect(isConflict(denied)).toBe(true);
    const quote = guestOrder({ dryRun: true });
    const tooLong = yield* applyParcelCommand(current, quote);
    expect(tooLong.storefrontOrder?.issues[0]?.code).toBe('SHIPPING_UNAVAILABLE');
    const low = yield* applyParcelCommand(current, configureParcelLimit(20_000));
    const heavy = yield* applyParcelCommand(low.state, quote);
    expect(heavy.storefrontOrder?.issues[0]?.code).toBe('SHIPPING_UNAVAILABLE');
    const high = yield* applyParcelCommand(low.state, configureParcelLimit(21_000));
    const valid = yield* applyParcelCommand(high.state, quote);
    expect(valid.storefrontOrder).toMatchObject({ outcome: 'VALID', shippingPriceMinor: 14_000 });
    const placed = yield* applyParcelCommand(high.state, guestOrder({ expectedShippingPriceMinor: 14_000 }));
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    expect(placed.state.orders[0]?.shipping?.requiresReview).toBeUndefined();
  }),
);

const configureCardServices = (enabled: boolean): CommandInput => ({
  _tag: 'ConfigureStorefrontCatalog',
  mainSourceProductsOnly: true,
  onlinePaymentByShipping: { DPD: true, OSOBNI_ODBER: enabled, PPL: enabled },
  storefrontAppId: 'akros-storefront',
});

it.effect('AKROS shipping policy blocks stale card submissions and starts without losing an existing settlement', () =>
  Effect.gen(function* cardShippingPolicy() {
    const state = yield* seeded;
    const clientRequestId = 'card-policy-ppl-001';
    const card = guestOrder({ clientRequestId, paymentMethod: 'ONLINE_GATEWAY' });
    const placed = yield* applyParcelCommand(state, card);
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    const orderId = EffectArray.getUnsafe(placed.state.orders, 0).id;
    const denied = yield* apply(state, configureCardServices(false), 'not-akros').pipe(Effect.flip);
    expect(isConflict(denied)).toBe(true);
    const gateway = {
      _tag: 'RecordStorefrontPayment',
      orderId,
      provider: 'COMGATE',
      providerRef: 'CG-policy-1',
    } as const;
    const unregistered = yield* applyParcelCommand(placed.state, { ...gateway, outcome: 'PAID' }).pipe(Effect.flip);
    expect(isConflict(unregistered)).toBe(true);
    const registered = yield* applyParcelCommand(placed.state, { ...gateway, outcome: 'PENDING' });
    const disabled = yield* applyParcelCommand(registered.state, configureCardServices(false));
    const start = { _tag: 'StartStorefrontPayment', clientRequestId, orderId } as const;
    const blocked = yield* applyParcelCommand(disabled.state, start);
    expect(blocked.storefrontOrder?.issues[0]?.code).toBe('ORDER_NOT_PAYABLE');
    for (const selection of [
      { shippingMethod: 'PPL' },
      { pickupBranch: '011', shippingMethod: 'OSOBNI_ODBER' },
      { shippingMethod: 'TOPTRANS' },
    ] as const) {
      const attempt = yield* applyParcelCommand(
        disabled.state,
        guestOrder({
          clientRequestId: `disabled-${selection.shippingMethod}`,
          paymentMethod: 'ONLINE_GATEWAY',
          ...selection,
        }),
      );
      expect(attempt.storefrontOrder?.issues[0]?.code).toBe('PAYMENT_SHIPPING_MISMATCH');
      expect(attempt.state.orders).toHaveLength(1);
    }
    const dpd = yield* applyParcelCommand(
      disabled.state,
      guestOrder({ dryRun: true, paymentMethod: 'ONLINE_GATEWAY', shippingMethod: 'DPD' }),
    );
    expect(dpd.storefrontOrder?.outcome).toBe('VALID');
    const enabled = yield* applyParcelCommand(disabled.state, configureCardServices(true));
    const allowed = yield* applyParcelCommand(enabled.state, start);
    expect(allowed.storefrontOrder?.outcome).toBe('PAYMENT_STARTED');
    const paid = yield* applyParcelCommand(disabled.state, {
      _tag: 'RecordStorefrontPayment',
      orderId,
      outcome: 'PAID',
      provider: 'COMGATE',
      providerRef: 'CG-policy-1',
    });
    expect(paid.storefrontOrder?.paymentStatus).toBe('PAID');
  }),
);

it.effect('an e-shop refuses a shipping or payment it does not offer', () =>
  Effect.gen(function* unofferedMethods() {
    const state = yield* seeded;
    for (const shippingMethod of ['ZASILKOVNA', 'CESKA_POSTA'] as const) {
      const refused = yield* applyAkros(
        state,
        guestOrder({ clientRequestId: `unoffered-${shippingMethod}`, shippingMethod }),
        `unoffered-${shippingMethod}`,
      );
      expect(refused.storefrontOrder).toMatchObject({
        issues: [{ code: 'SHIPPING_UNAVAILABLE' }],
        outcome: 'REJECTED',
      });
      expect(refused.state.orders).toHaveLength(0);
    }
    const placed = yield* applyAkros(
      state,
      guestOrder({ clientRequestId: 'akros-dpd-0001', shippingMethod: 'DPD' }),
      'akros-dpd',
    );
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    // Online card payment is accepted by the owner; the storefront's config decides whether it is offered.
    const cardPlaced = yield* applyWithoutGateway(
      state,
      guestOrder({ clientRequestId: 'card-offered-0001', paymentMethod: 'ONLINE_GATEWAY' }),
      'card-offered',
    );
    expect(cardPlaced.storefrontOrder?.outcome).toBe('PLACED');
    // Online card payment never pairs with Toptrans, even where the storefront offers it.
    const cardToptrans = yield* applyAkros(
      state,
      guestOrder({
        clientRequestId: 'card-toptrans-0001',
        paymentMethod: 'ONLINE_GATEWAY',
        shippingMethod: 'TOPTRANS',
      }),
      'card-toptrans',
    );
    expect(cardToptrans.storefrontOrder).toMatchObject({
      issues: [{ code: 'PAYMENT_SHIPPING_MISMATCH' }],
      outcome: 'REJECTED',
    });
  }),
);

it.effect('a staff edit cannot save a shipping that does not go with the order payment', () =>
  Effect.gen(function* staffEditPairing() {
    const state = yield* seeded;
    const cash = yield* applyAkros(
      state,
      guestOrder({ clientRequestId: 'edit-cash-0001', paymentMethod: 'CASH_AT_STORE', shippingMethod: 'OSOBNI_ODBER' }),
      'edit-cash',
    );
    const cashOrder = EffectArray.getUnsafe(cash.state.orders, 0);
    const toCarrier = yield* applyAkros(
      cash.state,
      { _tag: 'EditOrder', id: cashOrder.id, shipping: { method: 'PPL', priceMinor: 12_900 } },
      'edit-cash-ppl',
    ).pipe(Effect.flip);
    expect(isConflict(toCarrier)).toBe(true);
    const cod = yield* applyAkros(
      state,
      guestOrder({ clientRequestId: 'edit-cod-0001', paymentMethod: 'CASH_ON_DELIVERY', shippingMethod: 'PPL' }),
      'edit-cod',
    );
    const codOrder = EffectArray.getUnsafe(cod.state.orders, 0);
    const toPickup = yield* applyAkros(
      cod.state,
      { _tag: 'EditOrder', id: codOrder.id, shipping: { method: 'OSOBNI_ODBER', priceMinor: 0 } },
      'edit-cod-pickup',
    ).pipe(Effect.flip);
    expect(isConflict(toPickup)).toBe(true);
    const transfer = yield* applyAkros(
      state,
      guestOrder({ clientRequestId: 'edit-bank-0001', paymentMethod: 'BANK_TRANSFER_ADVANCE', shippingMethod: 'PPL' }),
      'edit-bank',
    );
    const transferOrder = EffectArray.getUnsafe(transfer.state.orders, 0);
    const edited = yield* applyAkros(
      transfer.state,
      { _tag: 'EditOrder', id: transferOrder.id, shipping: { method: 'DPD', priceMinor: 13_900 } },
      'edit-bank-dpd',
    );
    expect(EffectArray.getUnsafe(edited.state.orders, 0).shipping).toMatchObject({ method: 'DPD' });
  }),
);

it.effect('an order that carries an old carrier (Česká pošta) still loads and exports its shipping', () =>
  Effect.gen(function* oldCarrier() {
    const state = yield* seeded;
    const placed = yield* applyAkros(
      state,
      guestOrder({ clientRequestId: 'old-carrier-0001', shippingMethod: 'PPL' }),
      'old-carrier',
    );
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    const old = {
      ...order,
      shipping: { label: 'Česká pošta – doručení na adresu', method: 'CESKA_POSTA', priceMinor: 11_900, vatRate: 21 },
    } as const;
    const row = yield* orderRowOf({ legalEntityId: 'company', tenantId: actor.tenantId }, old);
    const stored = yield* decodeOrderDocument(row.document);
    expect(stored.shipping).toMatchObject({ method: 'CESKA_POSTA', priceMinor: 11_900 });
    // The demo order export reads the order's shipping with this schema.
    expect(yield* Schema.decodeUnknownEffect(OrderShippingSchema)(stored.shipping)).toMatchObject({
      method: 'CESKA_POSTA',
    });
  }),
);

it.effect('the ERP never records a card payment: the gateway owns it', () =>
  Effect.gen(function* erpCardPayment() {
    const { order, state } = yield* importedOrder('ONLINE_GATEWAY');
    const refused = yield* reportState(
      state,
      order.id,
      stateReport('2026-10-19T11:00:00Z', { payment: { currencyCode: 'CZK', paidMinor: 70_701 } }),
    ).pipe(Effect.flip);
    expectErpRefusal(
      refused,
      'order_erp_payment_card',
      'The order is paid by card through the payment gateway, so the ERP payment is not recorded.',
    );
  }),
);

it.effect('the ERP never records a payment on an order without a bank transfer or cash on delivery payment', () =>
  Effect.gen(function* erpWithoutPayment() {
    const { order, state } = yield* importedOrder();
    const { payment: _payment, ...unpaid } = EffectArray.getUnsafe(state.orders, 0);
    const refused = yield* reportState(
      { ...state, orders: [unpaid] },
      order.id,
      stateReport('2026-10-19T11:00:00Z', { payment: { currencyCode: 'CZK', paidMinor: 70_701 } }),
    ).pipe(Effect.flip);
    expectErpRefusal(
      refused,
      'order_erp_payment_missing',
      'The order has no bank transfer, cash on delivery or cash at the store payment, so the ERP payment cannot be recorded.',
    );
  }),
);

it.effect('an order the ERP imported is no longer edited in OntOS; a refused one is', () =>
  Effect.gen(function* erpEditLock() {
    const { order, state } = yield* importedOrder();
    const locked = yield* apply(state, { _tag: 'EditOrder', id: order.id, note: 'Volat předem' }, 'edit-imported').pipe(
      Effect.flip,
    );
    expect(locked).toMatchObject({ reason: erpImportedOrderEditReason(ERP_DOCUMENT.number) });
    // Status changes stay separate commands.
    const confirmed = yield* apply(state, { _tag: 'ChangeOrderStatus', id: order.id, status: 'CONFIRMED' }, 'confirm');
    expect(EffectArray.getUnsafe(confirmed.state.orders, 0).status).toBe('CONFIRMED');
    const placed = yield* apply(yield* seeded, guestOrder({ clientRequestId: 'erp-state-0003' }), 'erp-refused');
    const waiting = EffectArray.getUnsafe(placed.state.orders, 0);
    const refused = yield* apply(
      placed.state,
      { _tag: 'RecordOrderErpImport', orderId: waiting.id, result: refusal('Chybí IČO') },
      'erp-refusal',
    );
    const edited = yield* apply(refused.state, { _tag: 'EditOrder', id: waiting.id, note: 'Opraveno' }, 'edit-refused');
    expect(EffectArray.getUnsafe(edited.state.orders, 0).note).toBe('Opraveno');
  }),
);

it.effect('a refusal names its refused lines; the same lines again change nothing, other lines are a new refusal', () =>
  Effect.gen(function* erpRefusedLines() {
    const state = yield* seeded;
    const placed = yield* apply(state, guestOrder({ clientRequestId: 'erp-request-lines' }), 'erp-order-lines');
    const order = EffectArray.getUnsafe(placed.state.orders, 0);
    const t1 = DateTime.makeUnsafe('2026-10-19T10:15:00Z');
    const report = (from: MerchandiseState, result: ErpImportResultInput, now = t0) =>
      evolveMerchandiseState(from, decodeCommand({ _tag: 'RecordOrderErpImport', orderId: order.id, result }), {
        actor,
        now,
        resourceId: 'erp-report-lines',
        tax: TEST_TAX,
      });
    const reason = 'Položka SKU ERP-SKU-1: množství 2 ks není násobkem nedělitelného množství 10 ks';
    const lines = [
      {
        code: 'QUANTITY_NOT_MULTIPLE',
        detail: 'objednáno 2 ks, prodává se jen po 10 ks',
        orderedQuantity: '2',
        requiredMultiple: '10',
        sku: 'ERP-SKU-1',
      },
    ] as const;
    const refused = yield* report(placed.state, { _tag: 'Rejected', lines, reason });
    expect(EffectArray.getUnsafe(refused.state.orders, 0).erpImport).toEqual(
      OrderErpRejectedSchema.make({ lines, reason, rejectedSince: t0 }),
    );
    // The integrator retries the same refusal on every pull: nothing changes.
    expect((yield* report(refused.state, { _tag: 'Rejected', lines, reason }, t1)).state).toBe(refused.state);
    // Other lines for the same reason are a new refusal; the first refusal time is kept.
    const otherLines = [{ code: 'UNKNOWN_ITEM', sku: 'ERP-SKU-1' }] as const;
    const changed = yield* report(refused.state, { _tag: 'Rejected', lines: otherLines, reason }, t1);
    expect(EffectArray.getUnsafe(changed.state.orders, 0).erpImport).toEqual(
      OrderErpRejectedSchema.make({ lines: otherLines, reason, rejectedSince: t0 }),
    );
    // A refusal that names no lines drops the stored lines and keeps the refusal as before.
    const plain = yield* report(changed.state, refusal(reason), t1);
    expect(EffectArray.getUnsafe(plain.state.orders, 0).erpImport).toEqual(
      OrderErpRejectedSchema.make({ reason, rejectedSince: t0 }),
    );
  }),
);

/** What filing changed: the order's documents after it, the file it replaced, or `null` when nothing changed. */
const filingOf = (decision: Effect.Success<ReturnType<typeof orderErpDocumentFiled>>) =>
  Match.value(decision).pipe(
    Match.tag('Apply', ({ erpState, replacedMediaAssetId }) => ({
      documents: erpState.documents,
      erpState,
      replaced: Option.getOrNull(replacedMediaAssetId),
    })),
    Match.tag('Unchanged', () => null),
    Match.exhaustive,
  );

it.effect('a filed PDF joins its document by kind and number and survives the next state report', () =>
  Effect.gen(function* erpDocumentFile() {
    const { order, state } = yield* importedOrder();
    const invoice = { kind: 'INVOICE', number: 'FV-12/2025' } as const;
    const file = {
      byteSize: 48,
      contentSha256: 'a'.repeat(64),
      filename: 'FV-12/2025.pdf',
      mediaAssetId: MediaAssetIdSchema.make('00000000-0000-4000-8000-0000000000f1'),
    };
    // Before the ERP state is reported the order takes no document.
    const imported = EffectArray.getUnsafe(state.orders, 0);
    expectErpRefusal(
      yield* orderErpDocumentFiled(imported, invoice, file).pipe(Effect.flip),
      'order_erp_state_missing',
      'The order has no ERP state reported yet; report its erp-state before sending its documents.',
    );
    expectErpRefusal(
      yield* orderErpDocumentFiled(order, invoice, file).pipe(Effect.flip),
      'order_erp_not_imported',
      'The order has not been reported as imported yet; report its import first.',
    );
    const reported = yield* reportState(
      state,
      order.id,
      stateReport('2026-10-19T11:00:00Z', { documents: [{ ...invoice, totalMinor: 65_701 }] }),
    );
    const withState = EffectArray.getUnsafe(reported.state.orders, 0);
    const filed = filingOf(yield* orderErpDocumentFiled(withState, invoice, file));
    expect(filed?.documents).toEqual([{ ...invoice, file, totalMinor: 65_701 }]);
    expect(filed?.replaced).toBeNull();
    const withFile = filed === null ? withState : { ...withState, erpState: filed.erpState };
    // The same file again changes nothing; another file of the same document replaces it.
    expect(filingOf(yield* orderErpDocumentFiled(withFile, invoice, file))).toBeNull();
    const corrected = filingOf(
      yield* orderErpDocumentFiled(withFile, invoice, {
        ...file,
        contentSha256: 'b'.repeat(64),
        mediaAssetId: MediaAssetIdSchema.make('00000000-0000-4000-8000-0000000000f2'),
      }),
    );
    expect(corrected?.replaced).toBe(file.mediaAssetId);
    // A document the state never listed is added; a later state report listing the invoice keeps its file.
    const delivery = filingOf(
      yield* orderErpDocumentFiled(withFile, { kind: 'DELIVERY_NOTE', number: 'DL-3/2025' }, file),
    );
    expect(delivery?.documents?.map(({ number }) => number)).toEqual(['FV-12/2025', 'DL-3/2025']);
    const later = yield* reportState(
      { ...reported.state, orders: [withFile] },
      order.id,
      stateReport('2026-10-19T12:00:00Z', { documents: [{ ...invoice, paidMinor: 65_701, totalMinor: 65_701 }] }),
    );
    expect(EffectArray.getUnsafe(later.state.orders, 0).erpState?.documents).toEqual([
      { ...invoice, file, paidMinor: 65_701, totalMinor: 65_701 },
    ]);
  }),
);
