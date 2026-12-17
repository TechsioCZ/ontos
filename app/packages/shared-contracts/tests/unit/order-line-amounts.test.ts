import { expect, it } from 'effect-rstest';

import {
  goodsGrossMinor,
  grossUnitPriceMinor,
  lineGrossMinor,
  lineNetMinor,
  netOfGrossMinor,
  orderAmounts,
  orderAmountsOf,
  orderTotals,
} from '@app/shared-contracts/order-line-amounts';

const PPL = { priceMinor: 12_900, vatRate: 21 };

it('customer acceptance T05: 2 003 × 1,00 Kč and 105 × 2,00 Kč at 21 % → 2 213,00 + 464,73 = 2 677,73 Kč', () => {
  const lines = [
    { quantity: 2003, unitPriceMinor: 100, vatRate: 21 },
    { quantity: 105, unitPriceMinor: 200, vatRate: 21 },
  ];
  expect(orderAmountsOf({ lines })).toEqual({
    goodsGrossMinor: 267_773,
    netMinor: 221_300,
    totalMinor: 267_773,
    vatMinor: 46_473,
    vatSummary: [{ kind: 'GOODS', netMinor: 221_300, vatMinor: 46_473, vatRate: 21 }],
  });
  expect(goodsGrossMinor({ lines, pricesIncludeVat: false })).toBe(267_773);
  // Shipping is added as its gross: 2 677,73 + 129 = 2 806,73.
  expect(orderAmountsOf({ lines, shipping: PPL }).totalMinor).toBe(267_773 + 12_900);
});

it('cheap goods in quantity: the gross unit price is never multiplied by the quantity', () => {
  // 1 003 × 1,14 Kč: the shown gross unit is 1,38 Kč, but the line is 1 143,42 net → 1 383,54 gross, not 1 384,14.
  expect(grossUnitPriceMinor(114, 21)).toBe(138);
  expect(lineNetMinor(1003, 114)).toBe(114_342);
  expect(orderAmountsOf({ lines: [{ quantity: 1003, unitPriceMinor: 114, vatRate: 21 }] }).totalMinor).toBe(138_354);
  // With 105 × 3,08 Kč and PPL 129 Kč: the tariff is a fixed gross amount (106,61 Kč net + 22,39 Kč VAT in it).
  expect(netOfGrossMinor(12_900, 21)).toBe(10_661);
  const order = {
    lines: [
      { quantity: 1003, unitPriceMinor: 114, vatRate: 21 },
      { quantity: 105, unitPriceMinor: 308, vatRate: 21 },
    ],
    shipping: PPL,
  };
  // Goods 1 143,42 + 323,40 = 1 466,82 net, VAT 308,03 once: 1 774,85; plus PPL 129 = 1 903,85 (gross first: 1 904,79).
  expect(orderAmountsOf(order)).toEqual({
    goodsGrossMinor: 177_485,
    netMinor: 157_343,
    totalMinor: 190_385,
    vatMinor: 33_042,
    vatSummary: [
      { kind: 'GOODS', netMinor: 146_682, vatMinor: 30_803, vatRate: 21 },
      { kind: 'SHIPPING', netMinor: 10_661, vatMinor: 2239, vatRate: 21 },
    ],
  });
  expect(goodsGrossMinor({ ...order, pricesIncludeVat: false })).toBe(177_485);
});

it('a few cheap goods with PPL: goods and shipping shown add up to the total (6 × 1,14 Kč + 129 Kč = 137,28 Kč)', () => {
  const order = { lines: [{ quantity: 6, unitPriceMinor: 114, vatRate: 21 }], shipping: PPL };
  // Goods 6,84 net + 1,44 VAT = 8,28; folded into one 21 % base the VAT would be 23,82 and the total 137,27.
  expect(orderAmountsOf(order)).toMatchObject({ goodsGrossMinor: 828, totalMinor: 13_728, vatMinor: 2383 });
});

it('for every order goods gross + shipping gross + fee is the total, and the VAT summary adds up to it', () => {
  for (let quantity = 1; quantity <= 400; quantity += 1) {
    for (const unitPriceMinor of [1, 7, 99, 114, 308, 1709, 25_804]) {
      for (const shipping of [undefined, PPL, { priceMinor: 11_900, vatRate: 21 }, { priceMinor: 320, vatRate: 21 }]) {
        const order = {
          lines: [
            { quantity, unitPriceMinor, vatRate: 21 },
            { quantity: (quantity % 7) + 1, unitPriceMinor: unitPriceMinor + 3, vatRate: 12 },
          ],
          payment: { priceMinor: quantity % 3 === 0 ? 250 : 0 },
          shipping,
        };
        const amounts = orderAmountsOf(order);
        const fee = order.payment.priceMinor;
        expect(amounts.totalMinor).toBe(amounts.goodsGrossMinor + (shipping?.priceMinor ?? 0) + fee);
        expect(amounts.vatSummary.reduce((total, row) => total + row.netMinor + row.vatMinor, 0)).toBe(
          amounts.totalMinor,
        );
        expect(amounts.netMinor + amounts.vatMinor).toBe(amounts.totalMinor);
      }
    }
  }
});

it('mixed VAT rates: VAT once per rate on that rate’s summed nets', () => {
  const order = {
    lines: [
      { quantity: 10, unitPriceMinor: 10_000, vatRate: 21 },
      { quantity: 3, unitPriceMinor: 3333, vatRate: 12 },
      { quantity: 1, unitPriceMinor: 5000, vatRate: 0 },
    ],
    shipping: PPL,
  };
  expect(orderAmountsOf(order)).toEqual({
    goodsGrossMinor: 137_199,
    netMinor: 125_660,
    totalMinor: 150_099,
    vatMinor: 24_439,
    vatSummary: [
      { kind: 'GOODS', netMinor: 5000, vatMinor: 0, vatRate: 0 },
      { kind: 'GOODS', netMinor: 9999, vatMinor: 1200, vatRate: 12 },
      { kind: 'GOODS', netMinor: 100_000, vatMinor: 21_000, vatRate: 21 },
      { kind: 'SHIPPING', netMinor: 10_661, vatMinor: 2239, vatRate: 21 },
    ],
  });
  // Three nets of 0,01 at 21 %: VAT on their sum (0,01), where per-line rounding would give 0,00.
  expect(
    orderAmounts([
      { netMinor: 1, vatRate: 21 },
      { netMinor: 1, vatRate: 21 },
      { netMinor: 1, vatRate: 21 },
    ]),
  ).toEqual({ netMinor: 3, totalMinor: 4, vatMinor: 1, vatRates: [{ netMinor: 3, vatMinor: 1, vatRate: 21 }] });
});

it('a line net is rounded once, exactly, for metre quantities', () => {
  expect(lineNetMinor(2.5, 333)).toBe(833);
  expect(lineNetMinor(1.005, 100)).toBe(101);
  expect(lineNetMinor(0.001, 49)).toBe(0);
  expect(lineNetMinor(123.456789, 100_001)).toBe(12_345_802);
});

it('the payment fee carries no VAT, has its own summary row and the totals are what an order stores', () => {
  const order = {
    lines: [{ quantity: 2, unitPriceMinor: 1000, vatRate: 0 }],
    payment: { priceMinor: 250 },
    shipping: { priceMinor: 1210, vatRate: 21 },
  };
  expect(orderTotals(order)).toEqual({ totalMinor: 3460, totalVatMinor: 210 });
  // A 0 % goods line and the fee (no VAT) stay distinguishable by kind.
  expect(orderAmountsOf(order).vatSummary).toEqual([
    { kind: 'GOODS', netMinor: 2000, vatMinor: 0, vatRate: 0 },
    { kind: 'SHIPPING', netMinor: 1000, vatMinor: 210, vatRate: 21 },
    { kind: 'PAYMENT_FEE', netMinor: 250, vatMinor: 0, vatRate: 0 },
  ]);
});

it('a cut line is its material net plus its cutting net', () => {
  const cut = { cuttingGrossMinor: 2400, cuttingVatMinor: 417, materialNetMinor: 24_000 };
  const line = { cut, quantity: 6, unitPriceMinor: 4000, vatRate: 21 };
  expect(orderAmountsOf({ lines: [line] })).toMatchObject({ netMinor: 25_983, vatMinor: 5456 });
  expect(lineGrossMinor(line, 'NET_FIRST')).toBe(31_439);
});

it('a line stored gross first shows its stored gross; nothing of it is recomputed', () => {
  expect(lineGrossMinor({ quantity: 103, unitPriceMinor: 1709, vatRate: 21 }, 'GROSS_FIRST_STORED')).toBe(176_027);
  expect(
    goodsGrossMinor({ lines: [{ quantity: 103, unitPriceMinor: 1709, vatRate: 21 }], pricesIncludeVat: true }),
  ).toBe(176_027);
  // A staff order stored with VAT per line shows its stored line grosses: 2 × (0,50 + 0,11) = 1,22, never 1,21.
  const perLine = [
    { quantity: 1, unitPriceMinor: 50, vatRate: 21 },
    { quantity: 1, unitPriceMinor: 50, vatRate: 21 },
  ];
  expect(goodsGrossMinor({ lines: perLine })).toBe(122);
  expect(goodsGrossMinor({ lines: perLine, pricesIncludeVat: false })).toBe(121);
  // The same line net first: 103 × 14,12 = 1 454,36 net → 1 759,78 gross.
  expect(lineGrossMinor({ quantity: 103, unitPriceMinor: 1412, vatRate: 21 }, 'NET_FIRST')).toBe(175_978);
});

it('the net in a gross tariff inverts the shown gross exactly', () => {
  for (const net of [1, 99, 114, 1412, 9835, 10_661, 123_457]) {
    expect(netOfGrossMinor(grossUnitPriceMinor(net, 21), 21)).toBe(net);
    expect(netOfGrossMinor(grossUnitPriceMinor(net, 12), 12)).toBe(net);
  }
});
