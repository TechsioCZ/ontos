/**
 * The order money rule, net first. The one statement of how OntOS turns prices into order amounts: storefront carts and
 * recaps, placed and staff-edited orders, the back office, e-mails and the ERP export all compute through it.
 *
 * 1. The net unit price is the source of truth.
 * 2. Line net = quantity × selected net unit price × (1 − dealer discount), rounded half-up once per line.
 *    A discounted line keeps the original base in dealerDiscount; unitPriceMinor is its rounded display price.
 * 3. Shipping is a gross tariff: it enters the order as the net contained in it ({@link netOfGrossMinor}) at its rate.
 *    A payment fee carries no VAT: it enters as a net at 0 %.
 * 4. VAT is computed once per VAT rate on the sum of every net at that rate (goods lines and shipping), rounded half-up
 *    once. This is what ABRA Gen computes for a document with net prices, so the order and the ERP document agree.
 * 5. Gross total = Σ nets + Σ VAT per rate; the VAT summary has one row per rate and adds up to it. The gross total can
 *    therefore differ from goods gross + shipping tariff + fee by a rounding unit.
 * 6. A gross unit price ({@link grossUnitPriceMinor}) is shown to shoppers for information only. It is never multiplied
 *    by a quantity to produce an amount.
 * 7. The rows (goods lines, shipping, fee) add up to the same total. A row's own half-up VAT is not the amount it
 *    carries: the VAT of a rate is rule 4's, the shipping row keeps its tariff gross (its VAT is the VAT contained in
 *    it) and the goods lines at its rate share the rest, largest fraction first ({@link orderRowsOf}). Every surface
 *    (shop, back office, e-mail, ERP export) shows these rows, so Σ rows = total.
 *
 * Example (customer acceptance T05): 2 003 × 1,00 Kč and 105 × 2,00 Kč at 21 % → goods net 2 213,00, VAT 464,73,
 * gross 2 677,73 Kč; with PPL 129 Kč (106,61 net) the order is 2 319,61 net + 487,12 VAT = 2 806,73 Kč.
 */
import { Schema } from 'effect';

/**
 * Which rule produced a stored order's amounts, read from its `pricesIncludeVat`: `false` net first (this module);
 * `true` gross first, stored before 2026-12-17; absent: a staff order stored before then with VAT rounded per line.
 * Stored totals are facts: only `NET_FIRST` orders are computed by this rule.
 */
export const AmountRuleSchema = Schema.Literals(['NET_FIRST', 'GROSS_FIRST_STORED', 'NET_PER_LINE_STORED']);
export type AmountRule = typeof AmountRuleSchema.Type;
export const amountRuleOf = (order: { readonly pricesIncludeVat?: boolean | undefined }): AmountRule => {
  if (order.pricesIncludeVat === undefined) {
    return 'NET_PER_LINE_STORED';
  }
  return order.pricesIncludeVat ? 'GROSS_FIRST_STORED' : 'NET_FIRST';
};

/** A net amount at one VAT rate: an order line's net, or a charge's net. */
export interface NetAmount {
  readonly netMinor: number;
  readonly vatRate: number;
}

/** The net and VAT of one VAT rate (a VAT recap row). */
export interface VatRateAmounts {
  readonly netMinor: number;
  readonly vatMinor: number;
  readonly vatRate: number;
}

export interface OrderAmounts {
  readonly netMinor: number;
  /** Gross total: net plus VAT. */
  readonly totalMinor: number;
  readonly vatMinor: number;
  /** One row per VAT rate, ascending by rate. */
  readonly vatRates: readonly VatRateAmounts[];
}

/** An order's amounts: VAT once per rate over the goods and shipping nets, summarised so the rows add up. */
export interface OrderTotalsSummary {
  /** The goods alone: their nets plus VAT once per rate ("Zboží s DPH"). Information only. */
  readonly goodsGrossMinor: number;
  readonly netMinor: number;
  readonly totalMinor: number;
  readonly vatMinor: number;
  /** One row per VAT rate over all the order's nets, ascending by rate: Σ (net + VAT) = total. */
  readonly vatSummary: readonly VatRateAmounts[];
}

/** A quantity-break net price: the minimum quantity from which it applies and its net unit price in minor units. */
export interface UnitNetTier {
  readonly minimumQuantity: number;
  readonly priceExcludingVatMinor: number;
}

/**
 * The tier with the highest minimum quantity at most `quantity`: the whole line's quantity selects one unit price,
 * as ABRA's "N. prodejní cena" by quantity does. Undefined below the first tier.
 */
export const quantityTierForQuantity = <Tier extends { readonly minimumQuantity: number }>(
  tiers: readonly Tier[] | undefined,
  quantity: number,
): Tier | undefined =>
  tiers
    ?.filter((tier) => tier.minimumQuantity <= quantity)
    .toSorted((left, right) => right.minimumQuantity - left.minimumQuantity)[0];

/**
 * The net unit price a line's whole quantity is charged at: the tier of the highest minimum quantity it reaches,
 * otherwise the unit's base net price.
 */
export const unitNetForQuantity = (
  tiers: readonly UnitNetTier[] | undefined,
  baseNetMinor: number,
  quantity: number,
): number => quantityTierForQuantity(tiers, quantity)?.priceExcludingVatMinor ?? baseNetMinor;

const QUANTITY_SCALE = 1_000_000n;

/** ABRA discounts the extended net, not the rounded display unit. Apply once before VAT, never to cutting. */
export const discountedNetMinor = (baseNetMinor: number, bps: number, quantity = 1): number => {
  const numerator = BigInt(Math.round(quantity * Number(QUANTITY_SCALE))) * BigInt(baseNetMinor) * BigInt(10_000 - bps);
  const denominator = QUANTITY_SCALE * 10_000n;
  return Number((numerator + denominator / 2n) / denominator);
};

export const DealerDiscountSchema = Schema.Struct({
  baseNetMinor: Schema.Int.check(Schema.isGreaterThan(0)),
  bps: Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 1 })),
});

/**
 * Line net: quantity × net unit price, rounded half-up once. Exact for quantities with up to six decimals (metres).
 * lineNetMinor(1003, 114) === 114_342 (1 003 × 1,14 Kč = 1 143,42 Kč)
 */
export const lineNetMinor = (quantity: number, netUnitMinor: number): number => {
  const scaled = BigInt(Math.round(quantity * Number(QUANTITY_SCALE))) * BigInt(netUnitMinor);
  const half = QUANTITY_SCALE / 2n;
  return Number(scaled >= 0n ? (scaled + half) / QUANTITY_SCALE : -((-scaled + half) / QUANTITY_SCALE));
};

/** Half-up rounding of an exact fraction `numerator / denominator` (denominator > 0), away from zero on ties. */
const roundHalfUp = (numerator: number, denominator: number): number =>
  Math.sign(numerator) * Math.floor((Math.abs(numerator) * 2 + denominator) / (2 * denominator));

/** VAT of a net amount at `vatRate` percent, rounded half-up once. vatOfNetMinor(221_300, 21) === 46_473 */
export const vatOfNetMinor = (netMinor: number, vatRate: number): number => roundHalfUp(netMinor * vatRate, 100);

/**
 * The gross unit price shown to a shopper next to the net one: net + its VAT, rounded half-up. Information only, never
 * multiplied by a quantity. grossUnitPriceMinor(114, 21) === 138
 */
export const grossUnitPriceMinor = (netMinor: number, vatRate: number): number =>
  netMinor + vatOfNetMinor(netMinor, vatRate);

/**
 * The net contained in a gross price (a gross shipping tariff), rounded half-up: gross / (1 + rate). It inverts
 * {@link grossUnitPriceMinor} exactly. netOfGrossMinor(12_900, 21) === 10_661 (PPL 129 Kč = 106,61 Kč + VAT)
 */
export const netOfGrossMinor = (grossMinor: number, vatRate: number): number =>
  roundHalfUp(grossMinor * 100, 100 + vatRate);

/** The order amounts of line and charge nets: VAT once per rate on the summed nets, gross = net + VAT. */
export const orderAmounts = (amounts: readonly NetAmount[]): OrderAmounts => {
  const byRate = new Map<number, number>();
  for (const amount of amounts) {
    byRate.set(amount.vatRate, (byRate.get(amount.vatRate) ?? 0) + amount.netMinor);
  }
  const vatRates = [...byRate]
    .toSorted(([left], [right]) => left - right)
    .map(([vatRate, netMinor]) => ({ netMinor, vatMinor: vatOfNetMinor(netMinor, vatRate), vatRate }));
  let netMinor = 0;
  let vatMinor = 0;
  for (const rate of vatRates) {
    netMinor += rate.netMinor;
    vatMinor += rate.vatMinor;
  }
  return { netMinor, totalMinor: netMinor + vatMinor, vatMinor, vatRates };
};

/**
 * One line's gross for display (a line "Celkem" column): its net plus that net's own VAT. Information only: the order's
 * VAT is {@link orderAmounts}, so the shown line grosses may differ from the gross total by a rounding unit.
 */
export const lineGrossForDisplayMinor = (amount: NetAmount): number =>
  amount.netMinor + vatOfNetMinor(amount.netMinor, amount.vatRate);

/** A stored order line as the rule reads it: a unit price, a quantity and, for a cut profile, its priced parts. */
export interface PricedOrderLine {
  /** A cut profile: material priced by length (its net) and the cutting service (its gross and the VAT in it). */
  readonly cut?:
    | {
        readonly cuttingGrossMinor: number;
        readonly cuttingVatMinor: number;
        readonly materialNetMinor?: number | undefined;
      }
    | undefined;
  readonly dealerDiscount?: typeof DealerDiscountSchema.Type | undefined;
  readonly quantity: number;
  readonly unitPriceMinor: number;
  readonly vatRate: number;
}

/**
 * One line's net: quantity × net unit price (or a cut's material net, priced by length) plus its cutting service net.
 */
export const orderLineNetMinor = (line: PricedOrderLine): number =>
  (line.cut?.materialNetMinor ??
    (line.dealerDiscount === undefined
      ? lineNetMinor(line.quantity, line.unitPriceMinor)
      : discountedNetMinor(line.dealerDiscount.baseNetMinor, line.dealerDiscount.bps, line.quantity))) +
  (line.cut === undefined ? 0 : line.cut.cuttingGrossMinor - line.cut.cuttingVatMinor);

/**
 * A line's gross as shown in a line "Celkem" column, by the rule its order was stored with ({@link amountRuleOf}).
 * Net first: the line's net plus that net's VAT (information only: the order's VAT is per rate). An order stored gross
 * first shows the gross it was sold at: quantity × its stored gross unit price. A staff order stored with VAT per line
 * shows quantity × net unit price plus that line's VAT. A cut adds its material and cutting grosses.
 */
export const lineGrossMinor = (line: PricedOrderLine, rule: AmountRule): number => {
  if (rule === 'NET_FIRST') {
    return lineGrossForDisplayMinor({ netMinor: orderLineNetMinor(line), vatRate: line.vatRate });
  }
  const sold = line.quantity * line.unitPriceMinor;
  const storedMaterial =
    rule === 'GROSS_FIRST_STORED' ? Math.round(sold) : Math.round(sold) + roundHalfUp(sold * line.vatRate, 100);
  const material =
    line.cut?.materialNetMinor === undefined
      ? storedMaterial
      : grossUnitPriceMinor(line.cut.materialNetMinor, line.vatRate);
  return material + (line.cut?.cuttingGrossMinor ?? 0);
};

/** What an order's amounts are computed from: its lines, its shipping tariff and its payment fee. */
export interface PricedOrder {
  readonly lines: readonly PricedOrderLine[];
  /** The payment fee: an amount without VAT. */
  readonly payment?: { readonly priceMinor: number } | undefined;
  /** The shipping: a gross tariff; the order carries the net contained in it at its rate. */
  readonly shipping?: { readonly priceMinor: number; readonly vatRate: number } | undefined;
}

/** The net contained in a shipping tariff: the amount an ERP document's shipping row carries net of VAT. */
export const shippingNetMinor = (shipping: { readonly priceMinor: number; readonly vatRate: number }): number =>
  netOfGrossMinor(shipping.priceMinor, shipping.vatRate);

/**
 * An order's amounts, net first: the goods line nets, the shipping net and the payment fee (0 %) go through
 * {@link orderAmounts}, so VAT is computed once per rate over all of them, as ABRA Gen computes a net document.
 */
export const orderAmountsOf = (order: PricedOrder): OrderTotalsSummary => {
  const goodsNets = order.lines.map((line) => ({ netMinor: orderLineNetMinor(line), vatRate: line.vatRate }));
  const chargeNets: NetAmount[] = [];
  if (order.shipping !== undefined) {
    chargeNets.push({ netMinor: shippingNetMinor(order.shipping), vatRate: order.shipping.vatRate });
  }
  if (order.payment !== undefined && order.payment.priceMinor !== 0) {
    chargeNets.push({ netMinor: order.payment.priceMinor, vatRate: 0 });
  }
  const amounts = orderAmounts([...goodsNets, ...chargeNets]);
  return {
    goodsGrossMinor: orderAmounts(goodsNets).totalMinor,
    netMinor: amounts.netMinor,
    totalMinor: amounts.totalMinor,
    vatMinor: amounts.vatMinor,
    vatSummary: amounts.vatRates,
  };
};

/** One document row's amounts: its net, its share of the VAT of its rate, and their sum. */
export interface RowAmounts {
  readonly netMinor: number;
  readonly totalMinor: number;
  readonly vatMinor: number;
}

/** The rows of a net-first order, in the order of `lines`; Σ `totalMinor` of every row = the order's gross total. */
export interface OrderRows {
  readonly lines: readonly RowAmounts[];
  /** Present when the order has a payment; a fee carries no VAT. */
  readonly payment?: RowAmounts | undefined;
  readonly shipping?: RowAmounts | undefined;
}

const rowOf = (netMinor: number, vatMinor: number): RowAmounts => ({
  netMinor,
  totalMinor: netMinor + vatMinor,
  vatMinor,
});

/**
 * Apportions one rate's VAT over the goods lines at that rate, largest remainder first. Each line starts at the VAT of
 * its net rounded down; the difference to the rate's VAT goes one minor unit at a time to the lines with the largest
 * fractions (or is taken from those with the smallest, never below 0). `left` is what no line could take.
 */
const apportionVat = (targetMinor: number, nets: readonly number[], vatRate: number) => {
  const exact = nets.map((net) => net * vatRate);
  const vat = exact.map((value) => Math.floor(value / 100));
  const fraction = exact.map((value, index) => value - (vat[index] ?? 0) * 100);
  const byFraction = nets.map((_, index) => index).toSorted((a, b) => (fraction[b] ?? 0) - (fraction[a] ?? 0) || a - b);
  let left = targetMinor - vat.reduce((total, value) => total + value, 0);
  while (left > 0 && byFraction.length > 0) {
    for (const index of byFraction) {
      if (left > 0) {
        vat[index] = (vat[index] ?? 0) + 1;
        left -= 1;
      }
    }
  }
  for (const index of byFraction.toReversed()) {
    if (left < 0 && (vat[index] ?? 0) > 0) {
      vat[index] = (vat[index] ?? 0) - 1;
      left += 1;
    }
  }
  return { left, vat };
};

/**
 * The rows of a net-first order, so that the rows add up to the order exactly (rule 7 in the module header). The VAT of
 * each rate is {@link orderAmounts}'s; the shipping row keeps its tariff gross, so its VAT is the VAT contained in the
 * tariff, and the goods lines at its rate share the rest ({@link apportionVat}). Only when a rate has no goods line that
 * can give or take the difference does the shipping row carry it, and its gross then differs from the tariff by 0,01.
 *
 * Example (the AKROS e2e order OBJ-2026-0084): 3 × 2,55 Kč net and PPL 129 Kč. VAT once per rate over 114,26 is 23,99.
 * The shipping row is 106,61 + 22,39 = 129,00, the line 7,65 + 1,60 = 9,25: together 138,25 Kč, the total. The line's own
 * half-up VAT (1,61) would make the rows 138,26 Kč.
 */
export const orderRowsOf = (order: PricedOrder): OrderRows => {
  const nets = order.lines.map(orderLineNetMinor);
  const shippingNet = order.shipping === undefined ? undefined : shippingNetMinor(order.shipping);
  const lineVat = nets.map(() => 0);
  let shippingVat = order.shipping === undefined ? 0 : order.shipping.priceMinor - (shippingNet ?? 0);
  for (const rate of orderAmountsOf(order).vatSummary) {
    const members = order.lines.flatMap((line, index) => (line.vatRate === rate.vatRate ? [index] : []));
    const shippingHere = order.shipping !== undefined && order.shipping.vatRate === rate.vatRate;
    const { left, vat } = apportionVat(
      rate.vatMinor - (shippingHere ? shippingVat : 0),
      members.map((index) => nets[index] ?? 0),
      rate.vatRate,
    );
    for (const [member, index] of members.entries()) {
      lineVat[index] = vat[member] ?? 0;
    }
    shippingVat += shippingHere ? left : 0;
  }
  return {
    lines: nets.map((net, index) => rowOf(net, lineVat[index] ?? 0)),
    payment: order.payment === undefined ? undefined : rowOf(order.payment.priceMinor, 0),
    shipping: shippingNet === undefined ? undefined : rowOf(shippingNet, shippingVat),
  };
};

/**
 * Each line's gross as every surface shows it: net first, the line's net plus its row VAT from {@link orderRowsOf}, so
 * the line grosses, the shipping row and the fee add up to the order's total; an order stored by an earlier rule shows
 * its stored line grosses ({@link lineGrossMinor}).
 */
export const orderLineGrossesMinor = (order: PricedOrder & { readonly pricesIncludeVat?: boolean | undefined }) => {
  const rule = amountRuleOf(order);
  return rule === 'NET_FIRST'
    ? orderRowsOf(order).lines.map((row) => row.totalMinor)
    : order.lines.map((line) => lineGrossMinor(line, rule));
};

/** Order totals as an order stores them: `totalMinor` is the gross total, `totalVatMinor` its VAT. */
export const orderTotals = (order: PricedOrder) => {
  const amounts = orderAmountsOf(order);
  return { totalMinor: amounts.totalMinor, totalVatMinor: amounts.vatMinor };
};

/**
 * The goods' gross ("Zboží s DPH"). Net first: the goods lines' nets plus VAT once per rate. An order stored by an
 * earlier rule sums its stored line grosses ({@link lineGrossMinor}): stored amounts are never recomputed.
 */
export const goodsGrossMinor = (order: {
  readonly lines: readonly PricedOrderLine[];
  readonly pricesIncludeVat?: boolean | undefined;
}): number =>
  amountRuleOf(order) === 'NET_FIRST'
    ? orderAmountsOf({ lines: order.lines }).goodsGrossMinor
    : order.lines.reduce((total, line) => total + lineGrossMinor(line, amountRuleOf(order)), 0);
