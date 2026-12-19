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

const CESKA_POSTA = { priceMinor: 11_900, vatRate: 21 };

/** Half-up VAT of a net at `rate` percent, in integers: the rule stated independently of the module. */
const vatHalfUp = (netMinor: number, rate: number) => Math.floor((netMinor * rate + 50) / 100);

it('customer acceptance T05: 2 003 × 1,00 Kč and 105 × 2,00 Kč at 21 % → 2 213,00 + 464,73 = 2 677,73 Kč', () => {
  const lines = [
    { quantity: 2003, unitPriceMinor: 100, vatRate: 21 },
    { quantity: 105, unitPriceMinor: 200, vatRate: 21 },
  ];
  // 2 003,00 + 210,00 = 2 213,00 net; 21 % of it is 464,73; gross 2 677,73.
  expect(orderAmountsOf({ lines })).toEqual({
    goodsGrossMinor: 267_773,
    netMinor: 221_300,
    totalMinor: 267_773,
    vatMinor: 46_473,
    vatSummary: [{ netMinor: 221_300, vatMinor: 46_473, vatRate: 21 }],
  });
  expect(goodsGrossMinor({ lines, pricesIncludeVat: false })).toBe(267_773);
  // PPL 129 Kč contains 129 / 1,21 = 106,61 net. One 21 % base: 2 213,00 + 106,61 = 2 319,61 net,
  // VAT 21 % × 2 319,61 = 487,1181 → 487,12, total 2 806,73.
  expect(orderAmountsOf({ lines, shipping: PPL })).toEqual({
    goodsGrossMinor: 267_773,
    netMinor: 231_961,
    totalMinor: 280_673,
    vatMinor: 48_712,
    vatSummary: [{ netMinor: 231_961, vatMinor: 48_712, vatRate: 21 }],
  });
  // Česká pošta 119 Kč contains 119 / 1,21 = 98,347… → 98,35 net. 2 213,00 + 98,35 = 2 311,35 net,
  // VAT 21 % × 2 311,35 = 485,3835 → 485,38, total 2 796,73.
  expect(orderAmountsOf({ lines, shipping: CESKA_POSTA })).toMatchObject({
    netMinor: 231_135,
    totalMinor: 279_673,
    vatMinor: 48_538,
  });
});

it('cheap goods in quantity: the gross unit price is never multiplied by the quantity', () => {
  // 1 003 × 1,14 Kč: the shown gross unit is 1,38 Kč, but the line is 1 143,42 net → 1 383,54 gross, not 1 384,14.
  expect(grossUnitPriceMinor(114, 21)).toBe(138);
  expect(lineNetMinor(1003, 114)).toBe(114_342);
  expect(orderAmountsOf({ lines: [{ quantity: 1003, unitPriceMinor: 114, vatRate: 21 }] }).totalMinor).toBe(138_354);
  expect(netOfGrossMinor(12_900, 21)).toBe(10_661);
  const order = {
    lines: [
      { quantity: 1003, unitPriceMinor: 114, vatRate: 21 },
      { quantity: 105, unitPriceMinor: 308, vatRate: 21 },
    ],
    shipping: PPL,
  };
  // Goods 1 143,42 + 323,40 = 1 466,82 net (1 774,85 with their VAT); with PPL 106,61 net the 21 % base is
  // 1 573,43, VAT 330,4203 → 330,42, total 1 903,85 (gross first it would be 1 904,79).
  expect(orderAmountsOf(order)).toEqual({
    goodsGrossMinor: 177_485,
    netMinor: 157_343,
    totalMinor: 190_385,
    vatMinor: 33_042,
    vatSummary: [{ netMinor: 157_343, vatMinor: 33_042, vatRate: 21 }],
  });
  expect(goodsGrossMinor({ ...order, pricesIncludeVat: false })).toBe(177_485);
});

it('a few cheap goods with PPL: one 21 % base over goods and shipping (6 × 1,14 Kč + 129 Kč = 137,27 Kč)', () => {
  const order = { lines: [{ quantity: 6, unitPriceMinor: 114, vatRate: 21 }], shipping: PPL };
  // 6,84 + 106,61 = 113,45 net; VAT 23,8245 → 23,82; total 137,27, a haléř under goods gross 8,28 + tariff 129.
  expect(orderAmountsOf(order)).toMatchObject({
    goodsGrossMinor: 828,
    netMinor: 11_345,
    totalMinor: 13_727,
    vatMinor: 2382,
  });
});

it('goods net 1 000,03 Kč with PPL: VAT 232,39 as ABRA computes it, not goods VAT + tariff VAT (232,40)', () => {
  const order = { lines: [{ quantity: 1, unitPriceMinor: 100_003, vatRate: 21 }], shipping: PPL };
  // 1 000,03 + 106,61 = 1 106,64 net; 21 % = 232,3944 → 232,39; total 1 339,03.
  expect(orderAmountsOf(order)).toMatchObject({ netMinor: 110_664, totalMinor: 133_903, vatMinor: 23_239 });
});

it('for every order the VAT summary adds up to the total and each rate’s VAT is that rate × its summed nets', () => {
  for (let quantity = 1; quantity <= 400; quantity += 1) {
    for (const unitPriceMinor of [1, 7, 99, 114, 308, 1709, 25_804]) {
      for (const shipping of [undefined, PPL, CESKA_POSTA, { priceMinor: 320, vatRate: 21 }]) {
        const reduced = { quantity: (quantity % 7) + 1, unitPriceMinor: unitPriceMinor + 3, vatRate: 12 };
        const order = {
          lines: [{ quantity, unitPriceMinor, vatRate: 21 }, reduced],
          payment: { priceMinor: quantity % 3 === 0 ? 250 : 0 },
          shipping,
        };
        const amounts = orderAmountsOf(order);
        const nets = new Map<number, number>([
          [12, lineNetMinor(reduced.quantity, reduced.unitPriceMinor)],
          [
            21,
            lineNetMinor(quantity, unitPriceMinor) +
              (shipping === undefined ? 0 : netOfGrossMinor(shipping.priceMinor, shipping.vatRate)),
          ],
        ]);
        if (order.payment.priceMinor !== 0) {
          nets.set(0, order.payment.priceMinor);
        }
        expect(amounts.vatSummary).toEqual(
          [...nets]
            .toSorted(([left], [right]) => left - right)
            .map(([vatRate, netMinor]) => ({ netMinor, vatMinor: vatHalfUp(netMinor, vatRate), vatRate })),
        );
        expect(amounts.vatSummary.reduce((total, row) => total + row.netMinor + row.vatMinor, 0)).toBe(
          amounts.totalMinor,
        );
        expect(amounts.vatSummary.reduce((total, row) => total + row.vatMinor, 0)).toBe(amounts.vatMinor);
        expect(amounts.netMinor + amounts.vatMinor).toBe(amounts.totalMinor);
      }
    }
  }
});

it('mixed VAT rates: VAT once per rate on that rate’s summed nets, shipping in its rate’s base', () => {
  const order = {
    lines: [
      { quantity: 10, unitPriceMinor: 10_000, vatRate: 21 },
      { quantity: 3, unitPriceMinor: 3333, vatRate: 12 },
      { quantity: 1, unitPriceMinor: 5000, vatRate: 0 },
    ],
    shipping: PPL,
  };
  // 21 %: 1 000,00 + 106,61 = 1 106,61 → VAT 232,3881 → 232,39. 12 %: 99,99 → 11,9988 → 12,00. 0 %: 50,00.
  expect(orderAmountsOf(order)).toEqual({
    goodsGrossMinor: 137_199,
    netMinor: 125_660,
    totalMinor: 150_099,
    vatMinor: 24_439,
    vatSummary: [
      { netMinor: 5000, vatMinor: 0, vatRate: 0 },
      { netMinor: 9999, vatMinor: 1200, vatRate: 12 },
      { netMinor: 110_661, vatMinor: 23_239, vatRate: 21 },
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

it('the payment fee carries no VAT and joins the 0 % row; the totals are what an order stores', () => {
  const order = {
    lines: [{ quantity: 2, unitPriceMinor: 1000, vatRate: 0 }],
    payment: { priceMinor: 250 },
    shipping: { priceMinor: 1210, vatRate: 21 },
  };
  // 0 %: 20,00 goods + 2,50 fee; 21 %: shipping 12,10 / 1,21 = 10,00 net, VAT 2,10. Total 22,50 + 12,10 = 34,60.
  expect(orderTotals(order)).toEqual({ totalMinor: 3460, totalVatMinor: 210 });
  expect(orderAmountsOf(order).vatSummary).toEqual([
    { netMinor: 2250, vatMinor: 0, vatRate: 0 },
    { netMinor: 1000, vatMinor: 210, vatRate: 21 },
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
