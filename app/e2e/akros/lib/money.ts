/**
 * Money rules for expected values. Pure functions, minor units (haléře), CZK only (the AKROS-CZ market).
 *
 * NET_FIRST (source: app/packages/shared-contracts/src/order-line-amounts.ts):
 *   1. the net unit price is the truth; line net = quantity × net unit price;
 *   2. shipping is a fixed GROSS tariff that enters the order as the net contained in it, net = gross / (1 + rate) half-up;
 *      a payment fee carries no VAT (a net at 0 %);
 *   3. VAT is computed once per VAT rate on the sum of every net at that rate (goods lines and shipping together),
 *      rounded half-up once; gross total = Σ nets + Σ VAT per rate, so it can differ from goods gross + shipping
 *      tariff by a rounding unit;
 *   4. a gross unit price shown on a page is display only and is never multiplied by a quantity.
 */

export interface LineInput {
  /** Net unit price in minor units, as the product page shows it ("bez DPH"). */
  netUnitMinor: number;
  /** Percent, e.g. 21. */
  vatRate: number;
  quantity: number;
}

export interface ShippingInput {
  /** Shipping prices are gross tariffs in minor units. */
  grossMinor: number;
  vatRate: number;
}

export interface Totals {
  goodsNetMinor: number;
  goodsVatMinor: number;
  goodsGrossMinor: number;
  shippingNetMinor: number;
  paymentFeeMinor: number;
  totalNetMinor: number;
  totalVatMinor: number;
  totalGrossMinor: number;
}

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

/** Half-up rounding of numerator / denominator (denominator > 0), ties away from zero, exact on integers. */
const divHalfUp = (numerator: number, denominator: number): number =>
  Math.sign(numerator) * Math.floor((Math.abs(numerator) * 2 + denominator) / (2 * denominator));

/** Line net: whole pieces × net unit price (both integers, so nothing to round). lineNetMinor(3, 255) === 765 */
export const lineNetMinor = (quantity: number, netUnitMinor: number): number => quantity * netUnitMinor;

/** VAT of a net amount, half-up once. vatOfNetMinor(221300, 21) === 46473 */
export const vatOfNetMinor = (netMinor: number, vatRate: number): number => divHalfUp(netMinor * vatRate, 100);

/** Net contained in a gross tariff, half-up. netOfGrossMinor(13000, 21) === 10744 (PPL 130 Kč = 107,44 + 22,56 VAT) */
export const netOfGrossMinor = (grossMinor: number, vatRate: number): number =>
  divHalfUp(grossMinor * 100, 100 + vatRate);

/**
 * The order amounts of the lines, the shipping tariff and the payment fee, by the rule above (VAT once per rate over
 * every net at that rate, goods and shipping together). The goods alone ("Zboží s DPH", the cart summary before a
 * shipping method is chosen) are the same rule over the lines only.
 *
 * AKROS E2E-01: netFirstTotals([{ netUnitMinor: 150, vatRate: 21, quantity: 450 }], { grossMinor: 13000, vatRate: 21 })
 *   → goodsNet 67500, goodsVat 14175, goodsGross 81675; shipping net 10744; net 78244, VAT 16431, total 94675
 */
export function netFirstTotals(lines: LineInput[], shipping?: ShippingInput, paymentFeeMinor = 0): Totals {
  const goods = new Map<number, number>();
  for (const line of lines) {
    goods.set(line.vatRate, (goods.get(line.vatRate) ?? 0) + lineNetMinor(line.quantity, line.netUnitMinor));
  }
  const goodsNet = sum([...goods.values()]);
  const goodsVat = sum([...goods].map(([vatRate, net]) => vatOfNetMinor(net, vatRate)));
  const shippingGross = shipping?.grossMinor ?? 0;
  const shippingNet = shipping === undefined ? 0 : netOfGrossMinor(shippingGross, shipping.vatRate);
  const fee = Math.max(paymentFeeMinor, 0);
  const all = new Map(goods);
  if (shipping !== undefined) all.set(shipping.vatRate, (all.get(shipping.vatRate) ?? 0) + shippingNet);
  if (fee > 0) all.set(0, (all.get(0) ?? 0) + fee);
  const totalNet = sum([...all.values()]);
  const totalVat = sum([...all].map(([vatRate, net]) => vatOfNetMinor(net, vatRate)));
  return {
    goodsNetMinor: goodsNet,
    goodsVatMinor: goodsVat,
    goodsGrossMinor: goodsNet + goodsVat,
    shippingNetMinor: shippingNet,
    paymentFeeMinor: fee,
    totalNetMinor: totalNet,
    totalVatMinor: totalVat,
    totalGrossMinor: totalNet + totalVat,
  };
}

/**
 * Minor units of the first Czech amount in a text: "1 234,56 Kč" → 123456, "130 Kč" → 13000,
 * "Celkem s DPH 1 861,32 Kč" → 186132. Throws on "—" or text without digits (the revalidation placeholder is never a price).
 */
export function parseCzk(text: string): number {
  const normalized = text.replaceAll(/[  ]/gu, ' ');
  const match = normalized.match(/(\d[\d ]*)(?:,(\d{1,2}))?/u);
  if (match === null) throw new Error(`no amount in "${text}"`);
  const whole = Number((match[1] ?? '').replaceAll(' ', ''));
  const fraction = Number((match[2] ?? '').padEnd(2, '0') || '0');
  return whole * 100 + fraction;
}
