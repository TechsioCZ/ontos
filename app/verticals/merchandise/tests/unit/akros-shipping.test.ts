import { quoteAkrosShipping } from '@app/merchandise-storefront-contracts/akros-shipping';
import type { AkrosTariff } from '@app/merchandise-storefront-contracts/akros-shipping';
import { expect, it } from 'effect-rstest';

const ppl: AkrosTariff = {
  codMinor: 4000,
  freeFromMinor: 300_000,
  grossPriceMinor: 13_000,
  maxLengthCm: 120,
  maxWeightGrams: 20_000,
  method: 'PPL',
};
const line = { lengthCm: 120, quantity: 2, unitWeightGrams: 10_000 };
const cart = { discountedGoodsGrossMinor: 299_999, lines: [line], postcode: '100 00' };

it('waives both fees only at the discounted goods threshold and never permits Smart COD', () => {
  const free = { ...cart, discountedGoodsGrossMinor: 300_000 };
  expect(quoteAkrosShipping(ppl, cart)).toEqual({ codMinor: 4000, grossPriceMinor: 13_000, requiresReview: false });
  expect(quoteAkrosShipping({ ...ppl, codMinor: 5000, grossPriceMinor: 15_000, method: 'DPD' }, cart)).toMatchObject({
    codMinor: 5000,
    grossPriceMinor: 15_000,
  });
  expect(quoteAkrosShipping(ppl, free)).toMatchObject({ codMinor: 0, grossPriceMinor: 0 });
  expect(quoteAkrosShipping({ ...ppl, method: 'PPL_SMART' }, free)?.codMinor).toBeNull();
  expect(quoteAkrosShipping({ method: 'OSOBNI_ODBER' }, cart)).toEqual({
    codMinor: null,
    grossPriceMinor: 0,
    requiresReview: false,
  });
});

it('applies inclusive market limits to longest piece and combined known weight even with missing data', () => {
  for (const maxLengthCm of [100, 120, 170]) {
    const tariff = { ...ppl, maxLengthCm };
    const at = { ...cart, lines: [{ lengthCm: maxLengthCm, quantity: 1 }] };
    expect(quoteAkrosShipping(tariff, at)?.requiresReview).toBe(true);
    expect(quoteAkrosShipping(tariff, { ...cart, lines: [{ lengthCm: maxLengthCm + 1, quantity: 1 }] })).toBeNull();
  }
  const heavy = { ...cart, lines: [line, { quantity: 1 }, { quantity: 1, unitWeightGrams: 100 }] };
  expect(quoteAkrosShipping(ppl, heavy)).toBeNull();
  expect(quoteAkrosShipping({ ...ppl, maxWeightGrams: 21_000 }, heavy)?.requiresReview).toBe(true);
});

it('keeps TOPTRANS estimates out of charges and requotes complete shipments by postcode and weight', () => {
  const tariff: AkrosTariff = {
    freeFromMinor: 300_000,
    method: 'TOPTRANS',
    toptransRate: (postcode, grams) => (postcode === '10000' && grams === 20_000 ? 36_000 : undefined),
  };
  const order = { ...cart, discountedGoodsGrossMinor: 300_000 };
  expect(quoteAkrosShipping(tariff, order)).toEqual({ codMinor: 0, grossPriceMinor: 36_000, requiresReview: false });
  for (const changed of [
    { ...order, postcode: '20000' },
    { ...order, lines: [{ ...line, quantity: 3 }] },
    { ...order, lines: [line, { quantity: 1 }] },
  ]) {
    expect(quoteAkrosShipping(tariff, changed)).toEqual({
      codMinor: 0,
      fromMinor: 24_000,
      grossPriceMinor: null,
      requiresReview: true,
    });
  }
});
