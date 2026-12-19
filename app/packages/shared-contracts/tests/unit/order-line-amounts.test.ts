import { expect, it } from 'effect-rstest';

import {
  goodsGrossMinor,
  grossUnitPriceMinor,
  lineGrossMinor,
  lineNetMinor,
  netOfGrossMinor,
  orderAmounts,
  orderAmountsOf,
  orderLineGrossesMinor,
  orderRowsOf,
  orderTotals,
  quantityTierForQuantity,
  unitNetForQuantity,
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

/** A small deterministic generator (a linear congruential one), so a failing order is reproduced from its seed. */
const generator = (seed: number) => {
  let state = seed;
  const next = () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
  const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  return { between, pick: <T>(values: readonly [T, ...T[]]): T => values[between(0, values.length - 1)] ?? values[0] };
};

/**
 * OBJ-2026-0084 on STABLE, the AKROS e2e guest order: 3 × 2,55 Kč net (10093300020005) and PPL 129 Kč, stored total
 * 138,25 Kč (13 825) with VAT 23,99 (2 399). The ERP connector refused it: its rows summed to 138,26 Kč. The rows were
 * the line at its own half-up VAT (7,65 + 1,61 = 9,26) and the shipping tariff (129,00): 138,26. VAT once per rate over
 * 114,26 net is 23,99, so the rows have to carry 1,60 + 22,39.
 */
it('OBJ-2026-0084: 3 × 2,55 Kč and PPL 129 Kč: the rows add up to the total, not 0,01 above it', () => {
  const line = { quantity: 3, unitPriceMinor: 255, vatRate: 21 };
  const order = { lines: [line], pricesIncludeVat: false, shipping: PPL };
  expect(orderAmountsOf(order)).toEqual({
    goodsGrossMinor: 926,
    netMinor: 11_426,
    totalMinor: 13_825,
    vatMinor: 2399,
    vatSummary: [{ netMinor: 11_426, vatMinor: 2399, vatRate: 21 }],
  });
  // The rows as they were exported: each at its own half-up VAT.
  expect(lineGrossMinor(line, 'NET_FIRST') + PPL.priceMinor).toBe(13_826);
  const rows = orderRowsOf(order);
  expect(rows.lines).toEqual([{ netMinor: 765, totalMinor: 925, vatMinor: 160 }]);
  expect(rows.shipping).toEqual({ netMinor: 10_661, totalMinor: 12_900, vatMinor: 2239 });
  expect(rows.payment).toBeUndefined();
  expect(orderLineGrossesMinor(order)).toEqual([925]);
});

interface GeneratedOrder {
  readonly lines: readonly {
    readonly quantity: number;
    readonly tiered?: boolean;
    readonly unitPriceMinor: number;
    readonly vatRate: number;
  }[];
  readonly payment?: { readonly priceMinor: number };
  readonly pricesIncludeVat: boolean;
  readonly shipping?: { readonly priceMinor: number; readonly vatRate: number };
}

it('a line’s quantity selects one tier for the whole line: 99 × 1,00, 100 × 0,50 and 500 × 0,20 Kč', () => {
  const tiers = [
    { minimumQuantity: 100, priceExcludingVatMinor: 50 },
    { minimumQuantity: 500, priceExcludingVatMinor: 20 },
  ];
  // ABRA's "N. prodejní cena" applies the break to the whole offered quantity from its first piece.
  expect(unitNetForQuantity(tiers, 100, 99)).toBe(100);
  expect(unitNetForQuantity(tiers, 100, 100)).toBe(50);
  expect(unitNetForQuantity(tiers, 100, 499)).toBe(50);
  expect(unitNetForQuantity(tiers, 100, 500)).toBe(20);
  expect(unitNetForQuantity(tiers, 100, 1)).toBe(100);
  expect(quantityTierForQuantity(tiers, 500)).toBe(tiers[1]);
  expect(lineNetMinor(99, unitNetForQuantity(tiers, 100, 99))).toBe(9900);
  expect(lineNetMinor(100, unitNetForQuantity(tiers, 100, 100))).toBe(5000);
  expect(lineNetMinor(500, unitNetForQuantity(tiers, 100, 500))).toBe(10_000);
});

const plainLine = (random: ReturnType<typeof generator>) => ({
  // Whole pieces and metre quantities; unit nets with two decimals from 0,01 Kč to 2 999,99 Kč.
  quantity: random.pick([random.between(1, 40), random.between(1, 5000) / 1000, random.between(1, 3000)]),
  unitPriceMinor: random.pick([random.between(1, 30), random.between(1, 299_999)]),
  vatRate: random.pick([12, 21]),
});
const tieredLine = (random: ReturnType<typeof generator>) => {
  const quantity = random.pick([random.between(1, 40), random.between(1, 5000) / 1000, random.between(1, 3000)]);
  const baseNetMinor = random.pick([random.between(2, 30), random.between(2, 299_999)]);
  const first = random.pick([random.between(1, 200), 100, 500]);
  const tiers = [
    { minimumQuantity: first, priceExcludingVatMinor: Math.max(1, Math.floor(baseNetMinor / 2)) },
    {
      minimumQuantity: random.pick([first + 1, first * 5, 500]),
      priceExcludingVatMinor: Math.max(1, Math.floor(baseNetMinor / 5)),
    },
  ];
  return {
    quantity,
    tiered: true,
    unitPriceMinor: unitNetForQuantity(tiers, baseNetMinor, quantity),
    vatRate: random.pick([12, 21]),
  };
};

const randomOrder = (random: ReturnType<typeof generator>): GeneratedOrder => ({
  lines: Array.from({ length: random.between(1, 4) }, () => random.pick([plainLine(random), tieredLine(random)])),
  payment: random.pick([{ priceMinor: 0 }, { priceMinor: random.between(1, 500) }]),
  pricesIncludeVat: false,
  shipping: random.pick([PPL, CESKA_POSTA, { priceMinor: random.between(1, 30_000), vatRate: random.pick([12, 21]) }]),
});

/** An order's rows, flat: lines, then the shipping row, then the fee. */
const allRows = (rows: ReturnType<typeof orderRowsOf>) => [
  ...rows.lines,
  ...(rows.shipping === undefined ? [] : [rows.shipping]),
  ...(rows.payment === undefined ? [] : [rows.payment]),
];

it('every surface’s rows add up to the order: Σ rows = total, Σ row VAT per rate = the VAT summary, 600 generated orders', () => {
  const random = generator(20_261_219);
  let apportioned = 0;
  let tiered = 0;
  for (let index = 0; index < 600; index += 1) {
    const generated = randomOrder(random);
    const { payment: _payment, ...withoutPayment } = generated;
    const { shipping: _shipping, ...withoutShipping } = generated;
    const order: GeneratedOrder = random.pick([generated, withoutShipping, withoutPayment]);
    tiered += order.lines.filter((line) => line.tiered === true).length;
    const at = `order ${index}: ${JSON.stringify(order)}`;
    const amounts = orderAmountsOf(order);
    const rows = orderRowsOf(order);
    const flat = allRows(rows);

    // The order: total = Σ row nets + Σ VAT summary, whatever the stored shape.
    const netOfRows = flat.reduce((total, row) => total + row.netMinor, 0);
    expect(amounts.netMinor, at).toBe(netOfRows);
    expect(amounts.totalMinor, at).toBe(netOfRows + amounts.vatSummary.reduce((total, row) => total + row.vatMinor, 0));
    expect(orderTotals(order), at).toEqual({ totalMinor: amounts.totalMinor, totalVatMinor: amounts.vatMinor });

    // The rows: each is its net plus its VAT; together they are the order, and per rate its VAT.
    for (const row of flat) {
      expect(row.totalMinor, at).toBe(row.netMinor + row.vatMinor);
    }
    expect(
      flat.reduce((total, row) => total + row.totalMinor, 0),
      at,
    ).toBe(amounts.totalMinor);
    expect(
      flat.reduce((total, row) => total + row.vatMinor, 0),
      at,
    ).toBe(amounts.vatMinor);
    for (const rate of amounts.vatSummary) {
      const goodsVat = order.lines.reduce(
        (total, line, position) => total + (line.vatRate === rate.vatRate ? (rows.lines[position]?.vatMinor ?? 0) : 0),
        0,
      );
      const shippingVat = order.shipping?.vatRate === rate.vatRate ? (rows.shipping?.vatMinor ?? 0) : 0;
      expect(goodsVat + shippingVat, `VAT of ${rate.vatRate} % in ${at}`).toBe(rate.vatMinor);
    }
    expect(orderLineGrossesMinor(order), at).toEqual(rows.lines.map((row) => row.totalMinor));

    // A line is never negative and never more than a rounding unit or two from its own VAT.
    for (const [position, line] of order.lines.entries()) {
      const own = vatHalfUp(rows.lines[position]?.netMinor ?? 0, line.vatRate);
      const carried = rows.lines[position]?.vatMinor ?? 0;
      expect(carried, at).toBeGreaterThanOrEqual(0);
      expect(Math.abs(carried - own), at).toBeLessThanOrEqual(2);
      apportioned += carried === own ? 0 : 1;
    }

    // The shipping row keeps its tariff, as long as some goods line at its rate can take the rounding unit.
    const sharing = order.lines.some(
      (line, position) => line.vatRate === order.shipping?.vatRate && (rows.lines[position]?.netMinor ?? 0) >= 500,
    );
    if (order.shipping !== undefined && sharing) {
      expect(rows.shipping?.totalMinor, at).toBe(order.shipping.priceMinor);
    }
  }
  // The generator reaches the cases the rows exist for, including tier-priced lines.
  expect(apportioned).toBeGreaterThan(20);
  expect(tiered).toBeGreaterThan(100);
});
