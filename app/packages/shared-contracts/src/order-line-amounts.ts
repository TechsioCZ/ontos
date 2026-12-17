/**
 * The order money rule, net first. The one statement of how OntOS turns prices into order amounts: storefront carts and
 * recaps, placed and staff-edited orders, the back office, e-mails and the ERP export all compute through it.
 *
 * 1. The net unit price is the source of truth.
 * 2. Line net = quantity × net unit price, rounded half-up to the minor unit once per line.
 * 3. VAT is computed once per VAT rate on the sum of the nets at that rate (goods lines plus charges such as shipping),
 *    rounded half-up once.
 * 4. Gross total = net total + VAT.
 * 5. A gross unit price ({@link grossUnitPriceMinor}) is shown to shoppers for information only. It is never multiplied
 *    by a quantity to produce an amount.
 * 6. A charge whose tariff is a gross price (shipping) enters with the net contained in it ({@link netOfGrossMinor}).
 *
 * Example (customer acceptance T05): 2 003 × 1,00 Kč and 105 × 2,00 Kč at 21 % → net 2 213,00, VAT 464,73,
 * gross 2 677,73 Kč.
 */

/** A net amount at one VAT rate: an order line's net, or a charge's net. */
export interface NetAmount {
  readonly netMinor: number;
  readonly vatRate: number;
}

/** The net and VAT of one VAT rate of an order (a VAT recap row). */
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

/** VAT of a net amount at `vatRate` percent, rounded half-up once. vatOfNetMinor(221_300, 21) === 46_473 */
export const vatOfNetMinor = (netMinor: number, vatRate: number): number => Math.floor((netMinor * vatRate + 50) / 100);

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
  Math.floor((grossMinor * 100 + (100 + vatRate) / 2) / (100 + vatRate));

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
 * A line's gross as shown in a line "Celkem" column. A net-first line shows {@link lineGrossForDisplayMinor} of its
 * net. A line of a gross-first order stored before 2026-12-17 (`pricesIncludeVat`) shows the gross it was sold at, as
 * stored: quantity × its stored gross unit price (a cut: its material and cutting grosses). Nothing of such an order
 * is computed again by this rule.
 */
export const lineGrossMinor = (line: PricedOrderLine, pricesIncludeVat = false): number => {
  if (!pricesIncludeVat) {
    return lineGrossForDisplayMinor({ netMinor: orderLineNetMinor(line), vatRate: line.vatRate });
  }
  const material =
    line.cut?.materialNetMinor === undefined
      ? Math.round(line.quantity * line.unitPriceMinor)
      : grossUnitPriceMinor(line.cut.materialNetMinor, line.vatRate);
  return material + (line.cut?.cuttingGrossMinor ?? 0);
};

/** What an order's amounts are computed from: its lines and its charges. */
export interface PricedOrder {
  readonly lines: readonly PricedOrderLine[];
  /** The payment fee: charged without VAT. */
  readonly payment?: { readonly priceMinor: number } | undefined;
  /** The shipping: its tariff is a gross price; the net contained in it ({@link netOfGrossMinor}) enters at its rate. */
  readonly shipping?: { readonly priceMinor: number; readonly vatRate: number } | undefined;
}

/** An order's net, VAT once per rate and gross total: its line nets plus its shipping and payment fee nets. */
export const orderAmountsOf = (order: PricedOrder): OrderAmounts => {
  const nets: NetAmount[] = order.lines.map((line) => ({ netMinor: orderLineNetMinor(line), vatRate: line.vatRate }));
  if (order.shipping !== undefined) {
    nets.push({
      netMinor: netOfGrossMinor(order.shipping.priceMinor, order.shipping.vatRate),
      vatRate: order.shipping.vatRate,
    });
  }
  if (order.payment !== undefined && order.payment.priceMinor !== 0) {
    nets.push({ netMinor: order.payment.priceMinor, vatRate: 0 });
  }
  return orderAmounts(nets);
};

/** Order totals as an order stores them: `totalMinor` is the gross total, `totalVatMinor` its VAT. */
export const orderTotals = (order: PricedOrder) => {
  const amounts = orderAmountsOf(order);
  return { totalMinor: amounts.totalMinor, totalVatMinor: amounts.vatMinor };
};

/**
 * The goods' gross ("Zboží s DPH"): the goods lines' nets plus VAT once per rate. A gross-first order stored before
 * 2026-12-17 (`pricesIncludeVat`) sums its stored line grosses ({@link lineGrossMinor}).
 */
export const goodsGrossMinor = (order: {
  readonly lines: readonly PricedOrderLine[];
  readonly pricesIncludeVat?: boolean | undefined;
}): number =>
  order.pricesIncludeVat === true
    ? order.lines.reduce((total, line) => total + lineGrossMinor(line, true), 0)
    : orderAmountsOf({ lines: order.lines }).totalMinor;
