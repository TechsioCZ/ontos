import { Predicate, Schema } from 'effect';
import { describe, it, expect } from 'effect-rstest';
import {
  AdoptionInputSchema,
  AdoptionResultSchema,
  ChargeResultSchema,
  TariffSchema,
} from '../../shared/domain/charge.ts';
import type { ChargeInput, AdoptionInput, Tariff } from '../../shared/domain/charge.ts';
import { priceCharge, adoptCharge, chargeWeight, verifyShippingHandoff } from '../../src/domain/charge.ts';

const scope = { legalEntityId: 'seller', marketId: 'cz', tenantId: 'tenant' };
const target = { country: 'CZ', methodRef: 'method' };
const tariff: Tariff = {
  ...scope,
  ...target,
  amountBasis: 'GROSS',
  amountMinor: 9900,
  audience: 'COMMON',
  currency: 'CZK',
  revision: 1,
  tariffId: 'common',
  validFrom: 1,
  validUntil: 100,
};
const manual: Tariff = { ...tariff, amountMinor: 8900, audience: 'B2B', tariffId: 'manual' };
const line = { occurrenceId: 'a', quantity: '2.54', requestedQuantity: '2.537', unitRef: 'm' };
const fixture = (status: 'PAYER' | 'NONPAYER' | 'RETAIL' = 'RETAIL') => {
  const buyer = status === 'RETAIL' ? undefined : status === 'PAYER';
  const purchase: ChargeInput['purchase'] = {
    ...scope,
    cartRevision: '1',
    channel: buyer === undefined ? 'B2C' : 'B2B',
    counterpartyId: 'buyer',
    purchaseRef: 'purchase',
  };
  const evidence = { purchase, revision: '1', sourceRef: 'source', validUntil: 110 };
  const goods: NonNullable<ChargeInput['goods']> = {
    ...evidence,
    displayBasis: buyer === true ? 'NET' : 'GROSS',
    sellerVatPayer: true,
  };
  const service: ChargeInput['service'] = { ...target, ...evidence, kind: 'FIXED', status: 'SUPPORTED' };
  return {
    ...target,
    b2bVerified: true,
    goods: buyer === undefined ? goods : { ...goods, buyerVatPayer: buyer },
    now: 10,
    occurrences: [line, { ...line, occurrenceId: 'b' }],
    offerRef: 'offer',
    ownerRevision: 'r1',
    purchase,
    service,
    tariffs: [tariff],
    validUntil: 120,
  } as const;
};
const base = fixture();
const select = (current: ChargeInput = base): AdoptionInput => {
  const selected = priceCharge(current);
  if (!Predicate.isTagged(selected, 'PRICED')) {
    throw new Error(selected.reason);
  }
  return { current, promotionRequired: false, revision: 1, selected, shippingAmountId: 'amount' };
};
const taxFor = (input: ReturnType<typeof fixture>, source: Tariff, displayMinor: number) => ({
  ...input.goods,
  affectedOccurrenceIds: ['a', 'b'] as const,
  displayMinor,
  tariff: source,
});

describe('merchant pricing', () => {
  it('ends a common B2B offer at the first applicable manual tariff transition', () => {
    const input = { ...fixture('NONPAYER'), tariffs: [tariff, { ...manual, validFrom: 25 }] };
    expect(priceCharge(input)).toMatchObject({ amountMinor: 9900, validUntil: 25 });
    expect(priceCharge({ ...input, now: 25 })).toMatchObject({ amountMinor: 8900, validUntil: 100 });
    expect(priceCharge({ ...base, tariffs: input.tariffs })).toMatchObject({ amountMinor: 9900, validUntil: 100 });
  });
  it('ignores carrier costs and cannot substitute them for missing or ambiguous tariffs', () => {
    for (const carrierCost of [7000, 8500]) {
      const input = { ...base, carrierCost };
      expect(priceCharge(input)).toMatchObject({ amountMinor: 9900, validUntil: 100 });
      expect(priceCharge({ ...input, tariffs: [] })).toMatchObject({ reason: 'TARIFF_MISSING' });
    }
    for (const changed of [
      { marketId: 'other' },
      { country: 'DE' },
      { legalEntityId: 'other' },
      { tenantId: 'other' },
      { validUntil: 10 },
      { validFrom: 11 },
    ]) {
      expect(priceCharge({ ...base, tariffs: [{ ...tariff, ...changed }] })).toMatchObject({
        reason: 'TARIFF_MISSING',
      });
    }
    expect(priceCharge({ ...base, tariffs: [tariff, { ...tariff, amountMinor: 1 }] })).toMatchObject({
      reason: 'TARIFF_CONFLICT',
    });
    for (const amountMinor of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(Schema.is(TariffSchema)({ ...tariff, amountMinor })).toBe(false);
    }
  });
  it('honors only verified channel priority without bypassing restrictions', () => {
    const b2b = fixture('NONPAYER');
    const tariffs = [manual, tariff];
    expect(priceCharge({ ...base, tariffs })).toMatchObject({ amountMinor: 9900 });
    expect(priceCharge({ ...b2b, tariffs })).toMatchObject({ amountMinor: 8900 });
    expect(priceCharge(b2b)).toMatchObject({ amountMinor: 9900 });
    expect(priceCharge({ ...b2b, b2bVerified: false })).toMatchObject({ reason: 'B2B_UNVERIFIED' });
    expect(priceCharge({ ...b2b, service: { ...b2b.service, status: 'LIMIT_EXCEEDED' }, tariffs })).toMatchObject({
      reason: 'LIMIT_EXCEEDED',
    });
  });
  it('uses exact resulting quantities and carrier-specific bands at the same boundary', () => {
    const measured = { ...line, weight: { kgPerUnit: '0.1', unitRef: 'm' } };
    expect(chargeWeight([measured])).toBe('0.254');
    const piece = {
      ...line,
      quantity: '1',
      requestedQuantity: '1',
      unitRef: 'pc',
      weight: { kgPerUnit: '2.5', unitRef: 'pc' },
    };
    const occurrences = [piece, { ...piece, occurrenceId: 'b' }] as const;
    for (const [methodRef, bandRef, amountMinor] of [
      ['A', 'A1', 10_900],
      ['B', 'B2', 12_900],
    ] as const) {
      const service = { ...base.service, bandRef, kind: 'WEIGHT', methodRef, weightKg: '5.00' } as const;
      const input = {
        ...base,
        methodRef,
        occurrences,
        service,
        tariffs: [{ ...tariff, amountMinor, bandRef, methodRef }],
      };
      expect(priceCharge(input)).toMatchObject({ amountMinor });
      expect(priceCharge({ ...input, occurrences: [line] })).toMatchObject({ reason: 'WEIGHT_UNKNOWN' });
      expect(priceCharge({ ...input, service: { ...service, weightKg: '4' } })).toMatchObject({
        reason: 'BAND_UNVERIFIED',
      });
      expect(priceCharge({ ...input, service: { ...service, status: 'UNVERIFIED' } })).toMatchObject({
        reason: 'BAND_UNVERIFIED',
      });
      expect(priceCharge({ ...input, service: { ...service, bandRef: 'other' } })).toMatchObject({
        reason: 'BAND_GAP',
      });
    }
  });
});

describe('merchandise presentation and TAX source', () => {
  it('requires matching TAX evidence in both directions and keeps the original basis', () => {
    const payer = fixture('PAYER');
    const gross = { ...tariff, amountMinor: 12_100 };
    const net = { ...tariff, amountBasis: 'NET', amountMinor: 10_000 } as const;
    for (const [input, source, displayMinor] of [
      [payer, gross, 10_000],
      [base, net, 12_100],
      [fixture('NONPAYER'), net, 12_100],
    ] as const) {
      const current = { ...input, tariffs: [source] };
      const tax = taxFor(input, source, displayMinor);
      expect(priceCharge(current)).toMatchObject({ reason: 'TAX_UNVERIFIED' });
      expect(priceCharge({ ...current, tax: { ...tax, affectedOccurrenceIds: ['a'] } })).toMatchObject({
        reason: 'TAX_UNVERIFIED',
      });
      const selected = select({ ...current, tax });
      expect(Schema.is(ChargeResultSchema)(selected.selected)).toBe(true);
      expect(adoptCharge(selected)).toMatchObject({
        displayBasis: input.goods.displayBasis,
        displayMinor,
        shipping: {
          source: {
            amount: { amount: { numerator: String(source.amountMinor / 100) }, amountBasis: source.amountBasis },
          },
        },
      });
    }
  });
  it('rejects unknown status, conflicting display and foreign goods, preserves nonpayer final prices', () => {
    const payer = fixture('PAYER');
    expect(priceCharge({ ...payer, goods: { ...base.goods, purchase: payer.purchase } })).toMatchObject({
      reason: 'BUYER_STATUS_UNKNOWN',
    });
    expect(priceCharge({ ...payer, goods: { ...payer.goods, displayBasis: 'GROSS' } })).toMatchObject({
      reason: 'BASIS_CONFLICT',
    });
    expect(priceCharge({ ...payer, goods: base.goods })).toMatchObject({ reason: 'GOODS_UNVERIFIED' });
    expect(
      priceCharge({ ...base, goods: { ...base.goods, displayBasis: 'FINAL', sellerVatPayer: false } }),
    ).toMatchObject({ displayBasis: 'FINAL', displayMinor: 9900 });
  });
  it('keeps 99 CZK NET separate from 99 CZK GROSS across two occurrences', () => {
    const payer = fixture('PAYER');
    const net = { ...tariff, amountBasis: 'NET' } as const;
    for (const [input, source] of [
      [base, tariff],
      [payer, net],
    ] as const) {
      const result = adoptCharge(select({ ...input, tariffs: [source] }));
      expect(result).toMatchObject({
        shipping: {
          affectedOccurrenceIds: ['a', 'b'],
          source: { amount: { amount: { denominator: '1', numerator: '99' }, amountBasis: source.amountBasis } },
        },
      });
    }
  });
  it('keeps manual B2B priority with a TAX-backed NET display', () => {
    const payer = fixture('PAYER');
    const source = { ...manual, amountMinor: 12_100 };
    const input = { ...payer, tariffs: [tariff, source] };
    expect(priceCharge({ ...input, tax: taxFor(payer, tariff, 8182) })).toMatchObject({ reason: 'TAX_UNVERIFIED' });
    expect(priceCharge({ ...input, tax: taxFor(payer, source, 10_000) })).toMatchObject({
      displayMinor: 10_000,
      tariff: source,
    });
  });
  it('requires reselection on either price change, cart or company switch', () => {
    const selected = select(fixture('NONPAYER'));
    for (const amountMinor of [8900, 10_900]) {
      expect(
        adoptCharge({ ...selected, current: { ...fixture('NONPAYER'), tariffs: [{ ...tariff, amountMinor }] } }),
      ).toMatchObject({ reason: 'OFFER_CHANGED' });
    }
    const input = fixture('NONPAYER');
    for (const change of [{ counterpartyId: 'other' }, { cartRevision: '2' }]) {
      const purchase = { ...input.purchase, ...change };
      const current = {
        ...input,
        goods: { ...input.goods, purchase },
        purchase,
        service: { ...input.service, purchase },
      };
      expect(adoptCharge({ ...selected, current })).toMatchObject({ reason: 'OFFER_CHANGED' });
    }
  });
});

describe('selected offer adoption', () => {
  const required = { ...select(), merchandiseProofId: 'merch', promotionRequired: true };
  const none = {
    delivery: required.selected.selectedOffer,
    merchandiseProofId: 'merch',
    outcome: 'PROVEN_NONE',
    proofId: 'proof',
    stage: 'SHIPPING',
    validUntil: 50,
  } as const;
  const applied = {
    ...none,
    application: { applicationId: 'app', benefit: 'FREE_SHIPPING', promotionRef: 'promo', voucherRef: 'voucher' },
    outcome: 'APPLIED',
  } as const;
  it('requires one exact shipping decision when enabled', () => {
    expect(adoptCharge(required)).toMatchObject({ reason: 'PROMOTION_UNVERIFIED' });
    expect(adoptCharge({ ...required, promotion: none })).toMatchObject({ amountMinor: 9900 });
    for (const promotion of [
      { ...none, outcome: 'APPLIED' },
      { ...applied, outcome: 'PROVEN_NONE' },
      { ...none, validUntil: 10 },
      { ...none, merchandiseProofId: 'old' },
      { ...applied, delivery: { ...none.delivery, offerRef: 'other' } },
    ] as const) {
      expect(adoptCharge({ ...required, promotion })).toMatchObject({ reason: 'PROMOTION_UNVERIFIED' });
    }
  });
  it('retains the original and checks both halves of a verified zero including every occurrence', () => {
    const input = { ...required, promotion: applied };
    const result = adoptCharge(input);
    expect(Schema.is(AdoptionResultSchema)(result)).toBe(true);
    expect(result).toMatchObject({
      amountMinor: 0,
      displayMinor: 0,
      promotion: applied,
      selected: { amountMinor: 9900 },
      validUntil: 50,
    });
    if (!Predicate.isTagged(result, 'CURRENT')) {
      return;
    }
    expect(verifyShippingHandoff(input, result)).toBe(true);
    expect(verifyShippingHandoff({ ...input, current: { ...base, now: 50 } }, result)).toBe(false);
    for (const ids of [['a'], ['a', 'a'], ['a', 'other']] as const) {
      expect(
        verifyShippingHandoff(input, { ...result, shipping: { ...result.shipping, affectedOccurrenceIds: ids } }),
      ).toBe(false);
    }
    expect(
      verifyShippingHandoff(input, {
        ...result,
        purchase: { shippingSourceRef: { revision: 2, shippingAmountId: 'amount' } },
      }),
    ).toBe(false);
  });
  it('rejects a merchandise decision, a changed offer revision and a stale service', () => {
    expect(Schema.is(AdoptionInputSchema)({ ...required, promotion: { ...none, stage: 'MERCHANDISE' } })).toBe(false);
    expect(adoptCharge({ ...required, current: { ...base, ownerRevision: 'r2' }, promotion: applied })).toMatchObject({
      reason: 'OFFER_CHANGED',
    });
    expect(priceCharge({ ...base, service: { ...base.service, validUntil: 10 } })).toMatchObject({
      reason: 'SERVICE_UNVERIFIED',
    });
  });
  it('preserves a zero tariff even with an applied entitlement', () => {
    const input = select({ ...base, tariffs: [{ ...tariff, amountMinor: 0 }] });
    expect(
      adoptCharge({
        ...input,
        merchandiseProofId: 'merch',
        promotion: { ...applied, delivery: input.selected.selectedOffer },
      }),
    ).toMatchObject({ amountMinor: 0, displayMinor: 0, selected: { amountMinor: 0 } });
  });
  it('issues reduced rational CZK and never credits a zero tariff', () => {
    for (const [amountMinor, numerator, denominator] of [
      [0, '0', '1'],
      [9900, '99', '1'],
      [9950, '199', '2'],
    ] as const) {
      const input = select({ ...base, tariffs: [{ ...tariff, amountMinor }] });
      expect(adoptCharge(input)).toMatchObject({
        shipping: { source: { amount: { amount: { denominator, numerator } } } },
      });
    }
  });
});
