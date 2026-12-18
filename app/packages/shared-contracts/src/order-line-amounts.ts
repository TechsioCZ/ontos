/**
 * The order money rule, net first. The one statement of how OntOS turns prices into order amounts: storefront carts and
 * recaps, placed and staff-edited orders, the back office, e-mails and the ERP export all compute through it.
 *
 * 1. The net unit price is the source of truth.
 * 2. Line net = quantity × net unit price, rounded half-up to the minor unit once per line.
 * 3. Shipping is a gross tariff: it enters the order as the net contained in it ({@link netOfGrossMinor}) at its rate.
 *    A payment fee carries no VAT: it enters as a net at 0 %.
 * 4. VAT is computed once per VAT rate on the sum of every net at that rate (goods lines and shipping), rounded half-up
 *    once. This is what ABRA Gen computes for a document with net prices, so the order and the ERP document agree.
 * 5. Gross total = Σ nets + Σ VAT per rate; the VAT summary has one row per rate and adds up to it. The gross total can
 *    therefore differ from goods gross + shipping tariff + fee by a rounding unit.
 * 6. A gross unit price ({@link grossUnitPriceMinor}) is shown to shoppers for information only. It is never multiplied
 *    by a quantity to produce an amount.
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

const QUANTITY_SCALE = 1_000_000n;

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
  readonly quantity: number;
  readonly unitPriceMinor: number;
  readonly vatRate: number;
}

/**
 * One line's net: quantity × net unit price (or a cut's material net, priced by length) plus its cutting service net.
 */
export const orderLineNetMinor = (line: PricedOrderLine): number =>
  (line.cut?.materialNetMinor ?? lineNetMinor(line.quantity, line.unitPriceMinor)) +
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
