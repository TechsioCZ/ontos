import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { AcceptedPurchaseSchema } from '../../shared/domain/accepted-purchase.ts';
import { directOrderFacts } from '../../src/services/accepted-order-facts.ts';
import { acceptedPurchase } from '../support/accepted-purchase.ts';
import { acceptedCommercial, commercialScenario } from '../support/accepted-commercial.ts';

const tenantId = '33333333-3333-4333-8333-333333333333';
const purchaseFor = (kind: 'GUEST' | 'RETAIL' | 'COUNTERPARTY') => acceptedPurchase(kind, { tenantId });
for (const kind of ['GUEST', 'RETAIL', 'COUNTERPARTY'] as const) {
  it.effect(`projects ${kind} frozen lines, price, tax and delivery without approval or contact proofs`, () =>
    Effect.gen(function* projection() {
      const purchase = purchaseFor(kind);
      const commercial = acceptedCommercial(purchase);
      const facts = yield* directOrderFacts({ commercial, purchase });
      expect(facts).toMatchObject({
        delivery: { kind: 'POSTAL', shippingCharge: { amount: '99' } },
        lines: [
          {
            lineId: 'line-1',
            publishedLineValue: { amount: '1000' },
            quantity: '1',
            taxUnits: [{ ratePercent: '21', unitId: 'unit-0' }],
            unit: 'pcs',
          },
        ],
        payable: { amount: '1309' },
        purchaseTaxTotal: { amount: '227.18' },
        purchaseValue: { amount: '1000' },
      });
      expect('counterpartyRef' in facts ? facts.counterpartyRef.resourceId : undefined).toBe(
        kind === 'COUNTERPARTY' ? 'counterparty-1' : undefined,
      );
      for (const key of ['authority', 'confirmation', 'contacts', 'buyer', 'proofs', 'tax']) {
        expect(facts).not.toHaveProperty(key);
      }
      expect(facts.lines[0]).not.toHaveProperty('membership');
    }),
  );
}
it.effect('rejects a mismatched selection even when the occurrence is the same', () =>
  Effect.gen(function* wrongSelection() {
    const purchase = purchaseFor('GUEST');
    const commercial = acceptedCommercial(purchase);
    const [price] = commercial.pricing.lines;
    const failure = yield* Effect.flip(
      directOrderFacts({
        commercial: {
          ...commercial,
          pricing: { ...commercial.pricing, lines: [{ ...price, selectionRevision: price.selectionRevision + 1 }] },
        },
        purchase,
      }),
    );
    expect(failure).toMatchObject({ code: 'order_commitment_unavailable' });
  }),
);
it.effect('keeps cuts of the same variant distinct when price rows arrive in reverse order', () =>
  Effect.gen(function* cuts() {
    const raw = yield* Schema.encodeEffect(AcceptedPurchaseSchema)(purchaseFor('RETAIL'));
    const cut = (id: string, value: string) => ({
      ...raw.lines[0],
      configuration: [
        {
          choiceKey: 'length',
          definition: { id: 'cut', kind: 'ConfigurationDefinition', owner: 'catalog', revision: 1, tenantId },
          unit: 'cm',
          value,
        },
      ],
      lineId: `line-${id}`,
      occurrenceId: `occurrence-${id}`,
      selectionId: `selection-${id}`,
    });
    const purchase = yield* Schema.decodeUnknownEffect(AcceptedPurchaseSchema)({
      ...raw,
      lines: [cut('1', '30'), cut('2', '50')],
    });
    const commercial = commercialScenario(purchase, 'GROSS');
    const [first, second] = commercial.pricing.lines;
    if (second === undefined) {
      throw new Error('Missing second price');
    }
    const facts = yield* directOrderFacts({
      commercial: {
        ...commercial,
        pricing: {
          ...commercial.pricing,
          lines: [{ ...second, publishedLineValue: { ...second.publishedLineValue, amount: '0' } }, first],
        },
      },
      purchase,
    });
    expect(facts.lines).toMatchObject([
      {
        configuration: [{ choiceKey: 'length', unit: 'cm', value: '30' }],
        lineId: 'line-1',
        publishedLineValue: { amount: '100' },
        taxUnits: [{ unitId: 'unit-0' }],
      },
      {
        configuration: [{ choiceKey: 'length', unit: 'cm', value: '50' }],
        lineId: 'line-2',
        publishedLineValue: { amount: '0' },
        taxUnits: [{ unitId: 'unit-1' }],
      },
    ]);
  }),
);

it.effect('keeps pickup and no-delivery orders free of invented postal addresses', () =>
  Effect.gen(function* delivery() {
    const original = purchaseFor('GUEST');
    const commercial = acceptedCommercial(original);
    const raw = yield* Schema.encodeEffect(AcceptedPurchaseSchema)(original);
    const pickup = yield* Schema.decodeUnknownEffect(AcceptedPurchaseSchema)({
      ...raw,
      deliveryDestination: {
        ...raw.deliveryDestination,
        destination: {
          kind: 'PICKUP',
          place: { id: 'shop', kind: 'PickupPoint', owner: 'commerce.delivery', revision: 2, tenantId },
        },
      },
    });
    const facts = yield* directOrderFacts({ commercial, purchase: pickup });
    expect(facts.delivery).toMatchObject({ kind: 'PICKUP', pickup: { id: 'shop', revision: 2 } });
    expect(facts).not.toHaveProperty('deliveryAddress');
    const noDelivery = yield* Schema.decodeUnknownEffect(AcceptedPurchaseSchema)({
      ...raw,
      deliveryDestination: {
        ...raw.deliveryDestination,
        evidence: { ...raw.deliveryDestination.evidence, kind: 'ORDER_ACCEPTANCE_NO_DELIVERY_V1' },
        result: 'DELIVERY_NOT_REQUIRED',
      },
    });
    const other = yield* directOrderFacts({ commercial: { ...commercial, delivery: null }, purchase: noDelivery });
    expect(other.delivery).toEqual({ kind: 'DELIVERY_NOT_REQUIRED' });
    expect(other).not.toHaveProperty('deliveryAddress');
  }),
);
