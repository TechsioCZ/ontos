import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { AcceptedPurchaseSchema } from '../../shared/domain/accepted-purchase.ts';
import { AcceptedCommercialSchema, isAcceptedCommercialValid } from '../../shared/domain/accepted-commercial.ts';
import { acceptedCommercial, commercialScenario } from '../support/accepted-commercial.ts';
import { acceptedPurchase } from '../support/accepted-purchase.ts';

const t = '2026-12-20T10:00:00.000Z';
const purchaseFor = (kind: 'GUEST' | 'RETAIL' | 'COUNTERPARTY') =>
  Schema.decodeUnknownSync(AcceptedPurchaseSchema)({
    ...Schema.encodeSync(AcceptedPurchaseSchema)(acceptedPurchase(kind)),
    tenantId: '33333333-3333-4333-8333-333333333333',
  });
describe('Accepted commercial terms', () => {
  for (const kind of ['GUEST', 'RETAIL', 'COUNTERPARTY'] as const) {
    it(`binds final TAX and a gross charge once for ${kind}`, () => {
      const p = purchaseFor(kind);
      const c = acceptedCommercial(p);
      expect(isAcceptedCommercialValid(c, p, t)).toBe(true);
      expect(c.payable.amount).toBe('1309');
      expect(c.purchaseValue.monetaryAmount.amount).toBe('1000');
      expect(isAcceptedCommercialValid(c, p, '2026-12-20T10:01:00.000Z')).toBe(false);
    });
  }
  it('rejects repeated shipping VAT, substituted sources and missing terms', () => {
    const p = purchaseFor('GUEST');
    const c = acceptedCommercial(p);
    const valid = (change: Partial<typeof c>) => isAcceptedCommercialValid({ ...c, ...change }, p, t);
    const forged = {
      includedShippingTax: { ...c.includedShippingTax, amount: '0' },
      payable: { ...c.payable, amount: '1326.18' },
    };
    expect(valid(forged)).toBe(false);
    expect(
      valid({ ...forged, checkoutNetTax: c.checkoutNetTax.map((item) => ({ ...item, exactAmount: '227.18' })) }),
    ).toBe(false);
    expect(valid({ checkoutNetTax: c.checkoutNetTax.map((item) => ({ ...item, exactAmount: '210.001' })) })).toBe(
      false,
    );
    expect(valid({ pricingResultRevision: 2 })).toBe(false);
    expect(valid({ purchaseValue: { ...c.purchaseValue, roundingRuleRevision: 'other' } })).toBe(false);
    expect(valid({ payment: { ...c.payment, method: 'CASH_ON_DELIVERY' } })).toBe(false);
    expect(valid({ delivery: null })).toBe(false);
    expect(Schema.is(AcceptedCommercialSchema)({ ...c, payment: { ...c.payment, resolution: null } })).toBe(false);
  });
});

for (const basis of ['NET', 'GROSS'] as const) {
  it(`retains the mixed-rate checkout total with ${basis} shipping`, () => {
    const raw = Schema.encodeSync(AcceptedPurchaseSchema)(purchaseFor('RETAIL'));
    const p = Schema.decodeUnknownSync(AcceptedPurchaseSchema)({
      ...raw,
      lines: [raw.lines[0], { ...raw.lines[0], lineId: 'line-2', occurrenceId: 'occurrence-2' }],
    });
    const c = commercialScenario(p, basis);
    expect(isAcceptedCommercialValid(c, p, t)).toBe(true);
    expect(c.purchaseValue.monetaryAmount.amount).toBe('200');
    expect(c.payable.amount).toBe(basis === 'NET' ? '348.51' : '332');
  });
}

it('requires a current source and all affected occurrences even at a zero tariff', () => {
  const p = purchaseFor('GUEST');
  const c = commercialScenario(p, 'free');
  expect(isAcceptedCommercialValid(c, p, t)).toBe(true);
  const { delivery } = c;
  if (delivery === null || !('shippingSourceRef' in delivery.shipping.source)) {
    expect.fail('Expected a CURRENT delivery');
    return;
  }
  const { shipping } = delivery;
  const { source } = delivery.shipping;
  const changed = { ...source, shippingSourceRef: { ...source.shippingSourceRef, revision: 2 } };
  expect(
    isAcceptedCommercialValid({ ...c, delivery: { ...delivery, shipping: { ...shipping, source: changed } } }, p, t),
  ).toBe(false);
  expect(
    Schema.is(AcceptedCommercialSchema)({
      ...c,
      delivery: {
        ...delivery,
        shipping: {
          ...shipping,
          affectedOccurrenceIds: [...shipping.affectedOccurrenceIds, ...shipping.affectedOccurrenceIds],
        },
      },
    }),
  ).toBe(false);
});

it('binds payment on pickup to the selected place and its collection capability', () => {
  const base = purchaseFor('RETAIL');
  const p = Schema.decodeUnknownSync(Schema.toType(AcceptedPurchaseSchema))({
    ...base,
    deliveryDestination: {
      ...base.deliveryDestination,
      destination: {
        kind: 'PICKUP',
        place: { id: 'shop', kind: 'PickupPoint', owner: 'commerce.delivery', revision: 1, tenantId: base.tenantId },
      },
    },
  });
  const c = commercialScenario(p, 'free');
  const prepaidPickup = Schema.decodeUnknownSync(AcceptedCommercialSchema)({
    ...c,
    delivery: { ...c.delivery, method: 'PICKUP' },
  });
  expect(isAcceptedCommercialValid(prepaidPickup, p, t)).toBe(true);
  expect(isAcceptedCommercialValid(prepaidPickup, base, t)).toBe(false);
  expect(isAcceptedCommercialValid(c, p, t)).toBe(false);
  const collectionRef = 'pay-at-shop';
  const pickup = Schema.decodeUnknownSync(AcceptedCommercialSchema)({
    ...c,
    delivery: { ...c.delivery, collectionRef, method: 'PICKUP' },
    payment: { ...c.payment, collectionRef, method: 'PAY_ON_PICKUP_OR_ON_SITE', methodRef: 'pickup' },
  });
  expect(isAcceptedCommercialValid(pickup, p, t)).toBe(true);
  expect(isAcceptedCommercialValid(pickup, base, t)).toBe(false);
  expect(isAcceptedCommercialValid({ ...pickup, payment: { ...pickup.payment, collectionRef: 'other' } }, p, t)).toBe(
    false,
  );
});

it('preserves a deferred definition and rejects substituted purchase values', () => {
  const p = purchaseFor('COUNTERPARTY');
  const c = acceptedCommercial(p);
  const { resolution } = c.payment;
  if (!('definition' in resolution)) {
    expect.fail('Expected resolved terms');
    return;
  }
  const semantics = {
    calculationRuleVersion: 2,
    calendarRule: 'CALENDAR_DAYS',
    days: 30,
    dueDateAnchor: 'INVOICE_ISSUE_DATE',
    kind: 'NET_DAYS',
  };
  const deferred = Schema.decodeUnknownSync(AcceptedCommercialSchema)({
    ...c,
    payment: {
      ...c.payment,
      method: 'DEFERRED_INVOICE',
      name: 'Faktura',
      resolution: { ...resolution, definition: { ...resolution.definition, code: 'NET30', name: '30 dní', semantics } },
    },
  });
  expect(isAcceptedCommercialValid(deferred, p, t)).toBe(true);
  const forged = Schema.decodeUnknownSync(AcceptedCommercialSchema)({
    ...deferred,
    purchaseValue: { ...c.purchaseValue, monetaryAmount: c.payable },
  });
  expect(isAcceptedCommercialValid(forged, p, t)).toBe(false);
});

it('retains the full shipping price without allocating VAT for a declared non-payer', () => {
  const p = purchaseFor('GUEST');
  const c = commercialScenario(p, 'nonpayer');
  expect(isAcceptedCommercialValid(c, p, t)).toBe(true);
  expect(isAcceptedCommercialValid({ ...c, payable: { ...c.payable, amount: '1000' } }, p, t)).toBe(false);
});
