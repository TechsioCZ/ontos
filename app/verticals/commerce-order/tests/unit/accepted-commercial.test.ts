import type { PaymentTermDefinitionSnapshotSchema } from '@app/payment-term-catalog-contracts/payment-term';
import { Effect, Option, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { AcceptedPurchaseSchema } from '../../shared/domain/accepted-purchase.ts';
import {
  AcceptedCommercialSchema,
  commercialTrustOf,
  isAcceptedCommercialValid,
} from '../../shared/domain/accepted-commercial.ts';
import { guestPurchaseRefOf } from '@app/tax-contracts/domain/guest-purchase-binding';
import {
  acceptedCommercial,
  commercialScenario,
  fixtureGuestPurchaseRef,
  fixtureTrust,
  withTaxPurchaser,
} from '../support/accepted-commercial.ts';
import { acceptedPurchase } from '../support/accepted-purchase.ts';

const t = '2026-12-20T10:00:00.000Z';
type Purchase = Parameters<typeof isAcceptedCommercialValid>[1];
type Commercial = Parameters<typeof isAcceptedCommercialValid>[0];
const accepts = (c: Commercial, p: Purchase, at = t) => isAcceptedCommercialValid(c, p, at, fixtureTrust(p));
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
      expect(accepts(c, p, t)).toBe(true);
      expect(c.payable.amount).toBe('1309');
      expect(c.purchaseValue.monetaryAmount.amount).toBe('1000');
      expect(accepts(c, p, '2026-12-20T10:01:00.000Z')).toBe(false);
    });
  }
  it('rejects repeated shipping VAT, substituted sources and missing terms', () => {
    const p = purchaseFor('GUEST');
    const c = acceptedCommercial(p);
    const valid = (change: Partial<typeof c>) => accepts({ ...c, ...change }, p, t);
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

const twoLinePurchase = () => {
  const raw = Schema.encodeSync(AcceptedPurchaseSchema)(purchaseFor('RETAIL'));
  return Schema.decodeUnknownSync(AcceptedPurchaseSchema)({
    ...raw,
    lines: [raw.lines[0], { ...raw.lines[0], lineId: 'line-2', occurrenceId: 'occurrence-2' }],
  });
};

for (const basis of ['NET', 'GROSS'] as const) {
  it(`retains the mixed-rate checkout total with ${basis} shipping`, () => {
    const p = twoLinePurchase();
    const c = commercialScenario(p, basis);
    expect(accepts(c, p, t)).toBe(true);
    expect(c.purchaseValue.monetaryAmount.amount).toBe('200');
    expect(c.payable.amount).toBe(basis === 'NET' ? '348.51' : '332');
  });
}

for (const [key, payable, previousPayable, offset] of [
  ['centDown', '341.04', '341.05', '17.17'],
  ['centUp', '341.08', '341.07', '17.19'],
] as const) {
  it(`accepts ${payable} CZK with separately rounded shipping VAT and rejects the former combined calculation`, () => {
    const purchase = twoLinePurchase();
    const commercial = commercialScenario(purchase, key);
    expect(commercial.payable.amount).toBe(payable);
    expect(accepts(commercial, purchase)).toBe(true);
    // Even an offsetting change to included VAT that keeps the total balanced must fail.
    const altered = {
      ...commercial,
      includedShippingTax: { ...commercial.includedShippingTax, amount: offset },
      payable: { ...commercial.payable, amount: previousPayable },
    };
    expect(accepts(altered, purchase)).toBe(false);
  });
}

it('requires a current source and all affected occurrences even at a zero tariff', () => {
  const p = purchaseFor('GUEST');
  const c = commercialScenario(p, 'free');
  expect(accepts(c, p, t)).toBe(true);
  const { delivery } = c;
  if (delivery === null || !('shippingSourceRef' in delivery.shipping.source)) {
    expect.fail('Expected a CURRENT delivery');
    return;
  }
  const { shipping } = delivery;
  const { source } = delivery.shipping;
  const changed = { ...source, shippingSourceRef: { ...source.shippingSourceRef, revision: 2 } };
  expect(accepts({ ...c, delivery: { ...delivery, shipping: { ...shipping, source: changed } } }, p, t)).toBe(false);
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
  expect(accepts(prepaidPickup, p, t)).toBe(true);
  expect(accepts(prepaidPickup, base, t)).toBe(false);
  expect(accepts(c, p, t)).toBe(false);
  const collectionRef = 'pay-at-shop';
  const pickup = Schema.decodeUnknownSync(AcceptedCommercialSchema)({
    ...c,
    delivery: { ...c.delivery, collectionRef, method: 'PICKUP' },
    payment: { ...c.payment, collectionRef, method: 'PAY_ON_PICKUP_OR_ON_SITE', methodRef: 'pickup' },
  });
  expect(accepts(pickup, p, t)).toBe(true);
  expect(accepts(pickup, base, t)).toBe(false);
  expect(accepts({ ...pickup, payment: { ...pickup.payment, collectionRef: 'other' } }, p, t)).toBe(false);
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
  expect(accepts(deferred, p, t)).toBe(true);
  const forged = Schema.decodeUnknownSync(AcceptedCommercialSchema)({
    ...deferred,
    purchaseValue: { ...c.purchaseValue, monetaryAmount: c.payable },
  });
  expect(accepts(forged, p, t)).toBe(false);
});

it('retains the full shipping price without allocating VAT for a declared non-payer', () => {
  const p = purchaseFor('GUEST');
  const c = commercialScenario(p, 'nonpayer');
  expect(accepts(c, p, t)).toBe(true);
  expect(accepts({ ...c, payable: { ...c.payable, amount: '1000' } }, p, t)).toBe(false);
});

const otherGuest = (p: Purchase): Purchase => {
  const buyer = p.buyer.kind === 'GUEST' ? { ...p.buyer, guestId: 'guest-2' } : p.buyer;
  return Schema.decodeUnknownSync(Schema.toType(AcceptedPurchaseSchema))({
    ...p,
    authority: { ...p.authority, buyer },
    buyer,
  });
};

// #2394: a Guest's final TAX names TAX's reference of the Guest's own purchase (#2392), not the Party that the
// later #341 attribution names. Only a Bundle retained from before #2394 may still name that Party.
describe('Guest purchaser of the final TAX', () => {
  it.effect('derives the Guest reference exactly as TAX does, only for a Guest', () =>
    Effect.gen(function* sameDerivation() {
      const guest = purchaseFor('GUEST');
      if (guest.buyer.kind !== 'GUEST') {
        expect.fail('Expected a Guest');
        return;
      }
      const expected = yield* guestPurchaseRefOf({
        guestSessionRef: guest.buyer.guestId,
        sellingLegalEntityRef: guest.legalEntityId,
        tenantId: guest.tenantId,
      });
      expect(fixtureGuestPurchaseRef(guest)).toBe(expected);
      expect(yield* commercialTrustOf(guest, 'NEW')).toEqual({
        admission: 'NEW',
        guestPurchaseRef: Option.some(expected),
      });
      for (const kind of ['RETAIL', 'COUNTERPARTY'] as const) {
        expect(yield* commercialTrustOf(purchaseFor(kind), 'NEW')).toEqual(fixtureTrust(purchaseFor(kind)));
      }
    }),
  );

  it('rejects the Tax of another Guest with the same e-mail and price', () => {
    const p = purchaseFor('GUEST');
    const c = acceptedCommercial(p);
    const other = otherGuest(p);
    expect(other.confirmation.email).toBe(p.confirmation.email);
    expect(accepts(c, p)).toBe(true);
    expect(accepts(c, other)).toBe(false);
    expect(isAcceptedCommercialValid(c, p, t, fixtureTrust(other))).toBe(false);
    expect(isAcceptedCommercialValid(c, p, t, { admission: 'NEW', guestPurchaseRef: Option.none() })).toBe(false);
  });

  it('keeps the Guest Tax when #341 attributes a person, and never treats the Guest as Retail or a company', () => {
    const p = purchaseFor('GUEST');
    const c = acceptedCommercial(p);
    const buyer = { ...p.buyer, partyId: 'party-attributed-later' };
    const attributed = Schema.decodeUnknownSync(Schema.toType(AcceptedPurchaseSchema))({
      ...p,
      authority: { ...p.authority, buyer },
      buyer,
    });
    expect(accepts(c, attributed)).toBe(true);
    expect(accepts(withTaxPurchaser(c, { _tag: 'RETAIL_CUSTOMER', purchasingSubjectRef: p.buyer.partyId }), p)).toBe(
      false,
    );
    expect(accepts(withTaxPurchaser(c, { _tag: 'COUNTERPARTY', counterpartyRef: p.buyer.partyId }), p)).toBe(false);
    const retail = purchaseFor('RETAIL');
    expect(
      accepts(
        withTaxPurchaser(acceptedCommercial(retail), {
          _tag: 'GUEST',
          guestPurchaseRef: Option.getOrThrow(fixtureTrust(p).guestPurchaseRef),
        }),
        retail,
      ),
    ).toBe(false);
  });

  it('keeps reading a Guest Bundle retained from before #2394 without admitting a new one', () => {
    const p = purchaseFor('GUEST');
    const legacy = withTaxPurchaser(acceptedCommercial(p), {
      _tag: 'RETAIL_CUSTOMER',
      purchasingSubjectRef: p.buyer.partyId,
    });
    expect(isAcceptedCommercialValid(legacy, p, t, fixtureTrust(p, 'RETAINED'))).toBe(true);
    expect(isAcceptedCommercialValid(legacy, p, t, fixtureTrust(p, 'NEW'))).toBe(false);
    const another = withTaxPurchaser(acceptedCommercial(p), {
      _tag: 'RETAIL_CUSTOMER',
      purchasingSubjectRef: 'party-2',
    });
    expect(isAcceptedCommercialValid(another, p, t, fixtureTrust(p, 'RETAINED'))).toBe(false);
  });
});

it('binds a new Retail purchase to its verified profile and preserves a historical Party-based statement', () => {
  const purchase = purchaseFor('RETAIL');
  const current = acceptedCommercial(purchase);
  const legacy = withTaxPurchaser(current, { _tag: 'RETAIL_CUSTOMER', purchasingSubjectRef: purchase.buyer.partyId });
  expect(purchase.buyer.profileId).not.toBe(purchase.buyer.partyId);
  expect(accepts(current, purchase)).toBe(true);
  expect(accepts(legacy, purchase)).toBe(false);
  expect(isAcceptedCommercialValid(legacy, purchase, t, fixtureTrust(purchase, 'RETAINED'))).toBe(true);
  const other = withTaxPurchaser(current, { _tag: 'RETAIL_CUSTOMER', purchasingSubjectRef: 'other-profile' });
  expect(isAcceptedCommercialValid(other, purchase, t, fixtureTrust(purchase, 'RETAINED'))).toBe(false);
});

it('replays the revision 1 payable only for a retained order', () => {
  const purchase = twoLinePurchase();
  const c = commercialScenario(purchase, 'centUp');
  const { result } = c.tax;
  if (!Predicate.isTagged(result, 'FINALIZED') || !Predicate.isTagged(result.handoff.outcome, 'TAX_DETERMINED')) {
    throw new Error('Expected a finalized purchase');
  }
  const { outcome } = result.handoff;
  const policy = { ...outcome.result.taxRoundingPolicy, revision: 1 };
  const historical = {
    ...outcome.result,
    taxRoundingPolicy: policy,
    units: outcome.result.units.map(({ shippingTax: _shippingTax, ...unit }) => ({
      ...unit,
      taxRoundingPolicy: policy,
    })),
  };
  const legacy = Schema.decodeUnknownSync(Schema.toType(AcceptedCommercialSchema))({
    ...c,
    includedShippingTax: { ...c.includedShippingTax, amount: '17.19' },
    payable: { ...c.payable, amount: '341.07' },
    tax: {
      ...c.tax,
      result: { ...result, handoff: { ...result.handoff, outcome: { ...outcome, result: historical } } },
    },
  });
  expect(accepts(legacy, purchase)).toBe(false);
  expect(isAcceptedCommercialValid(legacy, purchase, t, fixtureTrust(purchase, 'RETAINED'))).toBe(true);
});

const net14 = {
  calculationRuleVersion: 2,
  calendarRule: 'CALENDAR_DAYS',
  days: 14,
  dueDateAnchor: 'INVOICE_ISSUE_DATE',
  kind: 'NET_DAYS',
} as const;
const withTerm = (
  c: ReturnType<typeof acceptedCommercial>,
  method: (typeof c)['payment']['method'],
  definition: Partial<typeof PaymentTermDefinitionSnapshotSchema.Encoded>,
) => {
  const { resolution } = c.payment;
  if (!('definition' in resolution)) {
    return expect.fail('Expected resolved terms');
  }
  return Schema.decodeUnknownSync(AcceptedCommercialSchema)({
    ...c,
    payment: {
      ...c.payment,
      method,
      resolution: { ...resolution, definition: { ...resolution.definition, ...definition } },
    },
  });
};

it('keeps a confirmed NET_DAYS term when the buyer pays earlier by card', () => {
  const p = purchaseFor('COUNTERPARTY');
  const c = acceptedCommercial(p);
  const card = withTerm(c, 'ONLINE_GATEWAY', { code: 'NET14', name: '14 dní', semantics: net14 });
  expect(accepts(card, p, t)).toBe(true);
  const { resolution } = card.payment;
  expect('definition' in resolution && resolution.definition.semantics).toEqual(net14);
  expect(accepts(withTerm(c, 'DEFERRED_INVOICE', { code: 'NET14', semantics: net14 }), p, t)).toBe(true);
  expect(accepts(withTerm(c, 'DEFERRED_INVOICE', {}), p, t)).toBe(false);
});

it('keeps a Payment Term Current at T until its scheduled end', () => {
  const p = purchaseFor('RETAIL');
  const c = acceptedCommercial(p);
  const ending = (effectiveTo: string) =>
    withTerm(c, 'ONLINE_GATEWAY', {
      lifecycle: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo, state: 'RETIRED' },
    });
  expect(accepts(ending('2027-01-01T00:00:00.000Z'), p, t)).toBe(true);
  expect(accepts(ending(t), p, t)).toBe(false);
  expect(accepts(ending('2026-12-20T09:59:59.999Z'), p, t)).toBe(false);
  const future = withTerm(c, 'ONLINE_GATEWAY', {
    lifecycle: { effectiveFrom: '2026-12-20T10:00:00.001Z', effectiveTo: null, state: 'ACTIVE' },
  });
  expect(accepts(future, p, t)).toBe(false);
});

it('rejects cheaper goods with dearer shipping even when the payable stays the same', () => {
  const p = purchaseFor('GUEST');
  const c = acceptedCommercial(p);
  const { delivery, pricing, purchaseValue } = c;
  if (delivery === null || !('shippingSourceRef' in delivery.shipping.source)) {
    expect.fail('Expected a CURRENT delivery');
    return;
  }
  const { source } = delivery.shipping;
  const goods = (amount: string) => ({
    pricing: {
      ...pricing,
      breakdown: { ...pricing.breakdown, baseLineTotal: { ...pricing.breakdown.baseLineTotal, amount } },
      lines: pricing.lines.map((line) => ({ ...line, publishedLineValue: { ...line.publishedLineValue, amount } })),
      pricingNetCommercialTotal: { ...pricing.pricingNetCommercialTotal, amount },
    },
    purchaseValue: { ...purchaseValue, monetaryAmount: { ...purchaseValue.monetaryAmount, amount } },
  });
  const shipping = (amount: string) => ({
    delivery: {
      ...delivery,
      displayMinor: Number(amount) * 100,
      price: { ...delivery.price, amount },
      shipping: {
        ...delivery.shipping,
        source: { ...source, amount: { ...source.amount, amount: { denominator: '1', numerator: amount } } },
      },
    },
  });
  const changed = (...changes: object[]) =>
    Schema.decodeUnknownSync(AcceptedCommercialSchema)(Object.assign({}, c, ...changes));
  // Goods -50 and shipping +50: the customer still pays 1309, but under terms TAX never finalized.
  const swapped = changed(goods('950'), shipping('149'));
  expect(swapped.payable).toEqual(c.payable);
  expect(accepts(swapped, p, t)).toBe(false);
  expect(accepts(changed(goods('950'), { payable: { ...c.payable, amount: '1259' } }), p, t)).toBe(false);
  expect(accepts(changed(shipping('149'), { payable: { ...c.payable, amount: '1359' } }), p, t)).toBe(false);
  expect(accepts(changed(), p, t)).toBe(true);
});
