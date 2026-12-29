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

it('checks the longest known piece against the current service limit, including its endpoint', () => {
  for (const [method, maxLengthCm] of [
    ['PPL_SMART', 100],
    ['PPL', 120],
    ['DPD', 170],
  ] as const) {
    const quote = (lengthCm: number) =>
      quoteAkrosShipping({ ...ppl, maxLengthCm, method }, { ...cart, lines: [{ ...line, lengthCm, quantity: 1 }] });
    expect(quote(maxLengthCm - 1)?.requiresReview).toBe(false);
    expect(quote(maxLengthCm)?.requiresReview).toBe(false);
    expect(quote(maxLengthCm + 1)).toBeNull();
  }
  const long = { ...cart, lines: [{ quantity: 1 }, { lengthCm: 121, quantity: 1 }] };
  expect(quoteAkrosShipping(ppl, long)).toBeNull();
  expect(quoteAkrosShipping({ ...ppl, maxLengthCm: 130 }, long)?.requiresReview).toBe(true);
});

it('keeps incomplete measurements for review unless a known weight already exceeds the limit', () => {
  const incomplete = { ...cart, lines: [line, { quantity: 1 }] };
  expect(quoteAkrosShipping(ppl, incomplete)?.requiresReview).toBe(true);
  const heavy = { ...cart, lines: [...incomplete.lines, { quantity: 1, unitWeightGrams: 100 }] };
  expect(quoteAkrosShipping(ppl, heavy)).toBeNull();
  expect(quoteAkrosShipping({ ...ppl, maxWeightGrams: 21_000 }, heavy)?.requiresReview).toBe(true);
});

it('does not interpret an absent parcel limit as confirmed unlimited capacity', () => {
  const tariff: AkrosTariff = { grossPriceMinor: 13_000, maxLengthCm: 120, method: 'PPL' };
  expect(quoteAkrosShipping(tariff, cart)?.requiresReview).toBe(true);
  expect(quoteAkrosShipping({ ...tariff, maxWeightGrams: Number.NaN }, cart)).toBeNull();
});

it('uses the current inclusive weight limit without rounding away fractional excess', () => {
  const quote = (quantity: number, maxWeightGrams = 20_000) =>
    quoteAkrosShipping({ ...ppl, maxWeightGrams }, { ...cart, lines: [{ ...line, quantity, unitWeightGrams: 1000 }] });
  expect(quote(19.9)?.requiresReview).toBe(false);
  expect(quote(20)?.requiresReview).toBe(false);
  expect(quote(20.000001)).toBeNull();
  expect(quote(20.1)).toBeNull();
  expect(quote(20.1, 21_000)?.requiresReview).toBe(false);
  const fractional = { ...cart, lines: [{ ...line, unitWeightGrams: 10_000.25 }] };
  expect(quoteAkrosShipping(ppl, fractional)).toBeNull();
  expect(quoteAkrosShipping({ ...ppl, maxWeightGrams: 20_000.5 }, fractional)?.requiresReview).toBe(false);
});

const exactRate = (_postcode: string, grams: number) => (grams === 20_000 ? 36_000 : undefined);

it('preserves the exact decimal boundary for both availability and the weight sent to TOPTRANS', () => {
  const exact = {
    ...cart,
    lines: [
      { ...line, quantity: 1.12, unitWeightGrams: 17_100 },
      { ...line, quantity: 1, unitWeightGrams: 848 },
    ],
  };
  expect(quoteAkrosShipping(ppl, exact)?.requiresReview).toBe(false);

  expect(quoteAkrosShipping({ method: 'TOPTRANS', toptransRate: exactRate }, exact)?.grossPriceMinor).toBe(36_000);
});

it('applies a per-parcel limit only to explicit packing groups, not to individual cart rows', () => {
  const perParcel: AkrosTariff = { ...ppl, weightLimitScope: 'parcel' };
  const piece = { ...line, quantity: 1, unitWeightGrams: 12_000 };
  const first = { ...piece, parcelId: 'A' };
  const split = { ...cart, lines: [first, { ...piece, parcelId: 'B' }] };
  expect(quoteAkrosShipping(ppl, split)).toBeNull();
  expect(quoteAkrosShipping(perParcel, split)?.requiresReview).toBe(false);
  expect(quoteAkrosShipping(perParcel, { ...cart, lines: [piece, piece] })?.requiresReview).toBe(true);
  expect(quoteAkrosShipping(perParcel, { ...cart, lines: [first, { quantity: 1 }, first] })).toBeNull();
});

const provisional = { codMinor: 0, fromMinor: 24_000, grossPriceMinor: null, requiresReview: true };
const aboveThreshold = { ...cart, discountedGoodsGrossMinor: 300_001 };

it('requotes TOPTRANS for changed postcode and weight and never adds the estimate or a COD fee', () => {
  const syntheticRates = new Map([
    ['10000:20000', 36_000],
    ['20000:20000', 24_000],
    ['20000:30000', 42_000],
    ['10000:30000', 39_000],
  ]);
  const tariff: AkrosTariff = {
    codMinor: 4000,
    freeFromMinor: 300_000,
    method: 'TOPTRANS',
    toptransRate: (postcode, grams) => syntheticRates.get(`${postcode}:${grams}`),
  };
  for (const [postcode, quantity, grossPriceMinor] of [
    ['100 00', 2, 36_000],
    ['20000', 2, 24_000],
    ['20000', 3, 42_000],
    ['100 00', 3, 39_000],
  ] as const) {
    const order = { ...aboveThreshold, lines: [{ ...line, quantity }], postcode };
    expect(quoteAkrosShipping(tariff, order)).toEqual({ codMinor: 0, grossPriceMinor, requiresReview: false });
  }
  expect(quoteAkrosShipping(tariff, { ...aboveThreshold, postcode: '30000' })).toEqual(provisional);
  const missingLength = { ...aboveThreshold, lines: [{ quantity: 2, unitWeightGrams: 10_000 }] };
  expect(quoteAkrosShipping(tariff, missingLength)).toEqual({
    codMinor: 0,
    grossPriceMinor: 36_000,
    requiresReview: true,
  });
});

it('does not confirm a rate from an incomplete weight or malformed Czech postcode', () => {
  const tariff: AkrosTariff = { method: 'TOPTRANS', toptransRate: () => 36_000 };
  for (const order of [
    { ...aboveThreshold, lines: [line, { quantity: 1 }] },
    { ...aboveThreshold, postcode: '' },
    { ...aboveThreshold, postcode: '1000' },
    { ...aboveThreshold, postcode: '1 0 0 0 0' },
    { ...aboveThreshold, postcode: '100XX' },
  ]) {
    expect(quoteAkrosShipping(tariff, order)).toEqual(provisional);
  }
});

const unavailable = () => {
  throw new Error('Tariff unavailable');
};

it('keeps TOPTRANS available but unpriced when the calculation fails or returns an invalid price', () => {
  for (const toptransRate of [() => 0, () => -1, () => 1.5, () => Number.NaN, unavailable]) {
    expect(quoteAkrosShipping({ method: 'TOPTRANS', toptransRate }, aboveThreshold)).toEqual(provisional);
  }
  expect(quoteAkrosShipping({ method: 'TOPTRANS' }, aboveThreshold)).toEqual(provisional);
});
