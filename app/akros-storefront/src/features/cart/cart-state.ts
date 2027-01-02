import {
  isStockQuantity,
  isWholeSalesUnit,
  MAX_QUANTITY,
} from "@app/merchandise-storefront-contracts/order-quantity";
import { Schema } from "effect";
import type { OrderCutSnapshotSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import {
  goodsGrossMinor,
  lineGrossMinor,
  orderLineNetMinor,
} from "@app/merchandise/domain/order-totals";

/** Requested cut, pending Catalog, Pricing and Inventory confirmation. */
export const CartCutRequestSchema = Schema.Struct({
  cutLengthMm: Schema.Int.check(Schema.isGreaterThan(0)),
  pieceCount: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const CartDealerDiscountSchema = Schema.Struct({
  baseNetMinor: Schema.Int.check(Schema.isGreaterThan(0)),
  bps: Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 1 })),
});

export const CartPriceGroupStampSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

export interface CartItemSnapshot {
  dealerDiscount?: typeof CartDealerDiscountSchema.Type;
  imageAlt: string;
  imageSrc: string;
  lengthMm?: number;
  minimumQuantity: number;
  name: string;
  /** Current Merchandise measurement only, not the legacy display weight index. */
  parcelWeightGrams?: number;
  priceExcludingVatMinor?: number;
  /** Prior quote comparison only; never a source of pricing or discount authority. */
  priceGroupStamp?: string;
  priceMinor: number;
  productId: string;
  /** The quantity break the server quote charges the line at, when it is cheaper than the base price. */
  quantityPriceFrom?: number;
  quantityStep?: number;
  sku: string;
  slug: string;
  stockCount: number;
  unit: string;
  /**
   * Kilograms per one sales unit (kg/ks or kg/m) from the projected OntOS variant (`sourceNetWeight` /
   * `netWeight`); refreshed by every server cart quote. Absent = unknown, never estimated.
   */
  unitWeightKg?: number;
  variantId?: string;
  variantLabel?: string;
  vatRate?: number;
  /** The price is the signed-in customer's own Price Group price („Vaše cena“), as the server quote set it. */
  yourPrice?: true;
}

export interface CartSelection extends CartItemSnapshot {
  cut?: typeof CartCutRequestSchema.Type;
  cutQuote?: typeof OrderCutSnapshotSchema.Type;
}

export interface CartLine extends CartSelection {
  quantity: number;
}

export interface CartState {
  lines: CartLine[];
  version: 3;
}

type CartLineTarget = { lineKey: string } | { productId: string; variantId?: string };

export type CartAction =
  | { cart: CartState; expectedCart?: CartState; type: "revalidate" }
  | { item: CartItemSnapshot; quantity: number; type: "add" }
  | { items: CartLine[]; type: "reorder" }
  | ({ quantity: number; type: "set-quantity" } & CartLineTarget)
  | ({ type: "remove" } & CartLineTarget)
  | { type: "clear" };

export const createEmptyCart = (): CartState => ({ lines: [], version: 3 });

const getDecimalPlaces = (value: number) => {
  const [, fraction = ""] = value.toString().split(".");
  return Math.min(fraction.length, 6);
};

const getQuantityScale = (item: CartItemSnapshot) =>
  10 **
  Math.max(
    getDecimalPlaces(item.minimumQuantity),
    getDecimalPlaces(item.quantityStep ?? item.minimumQuantity),
    getDecimalPlaces(item.stockCount),
  );

/** Physical stock is an availability split, not an order ceiling, for ERP-fulfilled goods. */
export const stockSplit = ({ quantity, stockCount }: Pick<CartLine, "quantity" | "stockCount">) => {
  const available = Math.min(quantity, Math.max(stockCount, 0));
  return { available, backordered: Math.round((quantity - available) * 1_000_000) / 1_000_000 };
};

export const getMaximumOrderQuantity = (item: CartItemSnapshot, backorders = false): number => {
  const scale = getQuantityScale(item);
  const step = Math.round((item.quantityStep ?? item.minimumQuantity) * scale);
  // Quantities have at most six decimal places. Remove binary multiplication noise
  // before counting complete steps (e.g. 0.29 * 100 is just below 29).
  const stock = Math.round(
    (backorders ? MAX_QUANTITY : Math.min(MAX_QUANTITY, item.stockCount)) * scale,
  );
  const minimum = Math.round(item.minimumQuantity * scale);

  if (step <= 0 || stock < minimum) {
    return 0;
  }
  const maximum = Math.floor(stock / step) * step;
  return maximum < minimum ? 0 : maximum / scale;
};

const roundUpToStep = (item: CartItemSnapshot, quantity: number) => {
  const scale = Math.max(getQuantityScale(item), 10 ** getDecimalPlaces(quantity));
  const increment = Math.round((item.quantityStep ?? item.minimumQuantity) * scale);
  if (increment <= 0) {
    return quantity;
  }
  return (Math.ceil(Math.round(quantity * scale) / increment) * increment) / scale;
};

/** Only explicit loose-unit edits round up. Reorders must never add more than requested. */
export const typedOrderQuantity = (
  item: CartItemSnapshot,
  requested: number,
  backorders = false,
) => {
  const wholePieces =
    isWholeSalesUnit(item.unit) ||
    (item.unit.trim().toLowerCase() === "ks" &&
      Number.isInteger(item.quantityStep ?? item.minimumQuantity));
  const maximum = getMaximumOrderQuantity(item, backorders);
  const valid =
    isStockQuantity(requested) &&
    requested > 0 &&
    (!backorders || requested <= maximum) &&
    (!wholePieces || Number.isInteger(requested));
  return valid && maximum > 0
    ? Math.min(maximum, roundUpToStep(item, Math.max(item.minimumQuantity, requested)))
    : undefined;
};

/** Match legacy purchase rounding without changing the recorded physical package. */
export const getPackagePurchaseQuantity = (item: CartItemSnapshot, packageQuantity: number) =>
  packageQuantity <= item.minimumQuantity ? packageQuantity : roundUpToStep(item, packageQuantity);

/** Whole boxes must also satisfy the sales-unit increment, including fractional units. */
export const getPackageQuantityConstraints = (
  item: CartItemSnapshot,
  packageQuantity: number,
  backorders = false,
) => {
  const scale = Math.max(getQuantityScale(item), 10 ** getDecimalPlaces(packageQuantity));
  const increment = Math.round((item.quantityStep ?? item.minimumQuantity) * scale);
  const pack = Math.round(packageQuantity * scale);
  if (increment <= 0 || pack <= 0) {
    return { max: 0, min: 1, step: 1 };
  }
  let divisor = increment;
  let remainder = pack;
  while (remainder !== 0) {
    [divisor, remainder] = [remainder, divisor % remainder];
  }
  const step = increment / divisor;
  const minimumUnits = Math.round(item.minimumQuantity * scale);
  const maximumUnits = Math.round(getMaximumOrderQuantity(item, backorders) * scale);
  return {
    max: Math.floor(maximumUnits / pack / step) * step,
    min: Math.max(1, Math.ceil(minimumUnits / pack / step)) * step,
    step,
  };
};

export const normalizeOrderQuantity = (
  item: CartItemSnapshot,
  quantity: number,
  backorders = false,
): number => {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return 0;
  }

  const scale = getQuantityScale(item);
  const step = Math.round((item.quantityStep ?? item.minimumQuantity) * scale);
  const requested = Math.round(quantity * scale);
  const maximum = Math.round(getMaximumOrderQuantity(item, backorders) * scale);
  if (step <= 0 || maximum <= 0) {
    return 0;
  }

  const normalized = Math.max(
    Math.ceil(Math.round(item.minimumQuantity * scale) / step) * step,
    Math.floor(requested / step) * step,
  );
  return Math.min(normalized, maximum) / scale;
};

export const cartLineKey = ({
  cut,
  productId,
  variantId,
}: Pick<CartLine, "productId" | "variantId" | "cut">) =>
  JSON.stringify([productId, variantId, cut?.cutLengthMm, cut?.pieceCount]);

export const formatCartCut = (cut: typeof CartCutRequestSchema.Type, locale: string) =>
  `${cut.pieceCount.toLocaleString(locale)} × ${cut.cutLengthMm.toLocaleString(locale)} mm`;

export const isCartLineTarget = (line: CartLine, target: CartLineTarget): boolean =>
  cartLineKey(line) === ("lineKey" in target ? target.lineKey : cartLineKey(target));

/** Why a batch addition (reorder) added less than requested; the caller words it from the dictionary. */
interface CartBatchNotice {
  added: number;
  kind: "unorderable" | "limited";
  requested: number;
  sku: string;
  unit: string;
}

// Batch additions use current catalog snapshots and never reduce existing contents.
export const addCartItems = (state: CartState, items: CartLine[], backorders = false) => {
  const lines = [...state.lines];
  const added = new Set<string>();
  const notices: CartBatchNotice[] = [];
  for (const item of items) {
    const index = lines.findIndex((line) => isCartLineTarget(line, item));
    const previous = index === -1 ? 0 : lines[index].quantity;
    if (
      item.cut !== undefined ||
      !Number.isFinite(item.quantity) ||
      item.quantity <= 0 ||
      item.priceMinor <= 0
    ) {
      notices.push({
        added: 0,
        kind: "unorderable",
        requested: item.quantity,
        sku: item.sku,
        unit: item.unit,
      });
      continue;
    }
    const target = Math.round((previous + item.quantity) * 1_000_000) / 1_000_000;
    const normalized = normalizeOrderQuantity(item, target, backorders);
    const quantity = normalized <= target ? Math.max(previous, normalized) : previous;
    const increment = Math.round((quantity - previous) * 1_000_000) / 1_000_000;
    if (increment > 0) {
      // A guest cart can carry a different quoted price group. Merge its quantity,
      // not its prices, into the recipient's line before quoting the combined tier.
      const existing = lines[index];
      const differentGroup =
        existing?.priceGroupStamp !== undefined &&
        item.priceGroupStamp !== undefined &&
        item.priceGroupStamp !== existing.priceGroupStamp;
      const next = { ...(differentGroup ? existing : item), quantity };
      if (index === -1) {
        lines.push(next);
      } else {
        lines[index] = next;
      }
      added.add(cartLineKey(item));
    }
    if (increment !== item.quantity) {
      notices.push({
        added: increment,
        kind: "limited",
        requested: item.quantity,
        sku: item.sku,
        unit: item.unit,
      });
    }
  }
  return { addedLines: added.size, cart: { ...state, lines }, notices };
};

const refreshedCart = (
  state: CartState,
  { cart, expectedCart }: Extract<CartAction, { type: "revalidate" }>,
) => (expectedCart === undefined || expectedCart === state ? cart : state);

export const cartReducer = (
  state: CartState,
  action: CartAction,
  backorders = false,
): CartState => {
  if (action.type === "revalidate") {
    return refreshedCart(state, action);
  }
  if (action.type === "clear") {
    return createEmptyCart();
  }
  if (action.type === "reorder") {
    return addCartItems(state, action.items, backorders).cart;
  }

  if (action.type === "remove") {
    return {
      ...state,
      lines: state.lines.filter((line) => !isCartLineTarget(line, action)),
    };
  }

  if (action.type === "add" && "cut" in action.item) {
    return state;
  }
  const matches = (line: CartLine) =>
    isCartLineTarget(line, action.type === "add" ? action.item : action);
  const currentLine = state.lines.find(matches);
  if (currentLine?.cut !== undefined) {
    return state;
  }
  const item = action.type === "add" ? (currentLine ?? action.item) : currentLine;
  if (!item) {
    return state;
  }
  const nextQuantity = normalizeOrderQuantity(
    item,
    action.type === "add" ? (currentLine?.quantity ?? 0) + action.quantity : action.quantity,
    backorders,
  );

  if (nextQuantity === 0) {
    return {
      ...state,
      lines: state.lines.filter((line) => !matches(line)),
    };
  }

  if (!currentLine) {
    if (action.type !== "add") {
      return state;
    }

    return {
      ...state,
      lines: [
        ...state.lines,
        {
          ...action.item,
          quantity: nextQuantity,
        },
      ],
    };
  }

  return {
    ...state,
    lines: state.lines.map((line) => (matches(line) ? { ...line, quantity: nextQuantity } : line)),
  };
};

export const getCartItemCount = (cart: CartState): number => cart.lines.length;

/**
 * A cart line as the order rule reads it (net first, `@app/shared-contracts/order-line-amounts`): its net unit price
 * and VAT rate. A line not verified since it was stored without them has no amount yet.
 */
const pricedLine = (line: CartLine) =>
  line.priceExcludingVatMinor === undefined || line.vatRate === undefined
    ? null
    : {
        cut: line.cutQuote,
        dealerDiscount: line.dealerDiscount,
        quantity: line.quantity,
        unitPriceMinor: line.priceExcludingVatMinor,
        vatRate: line.vatRate,
      };

/** A line's gross as shown: its net (quantity × net unit price) plus that net's VAT. Never gross unit × quantity. */
export const getLineTotal = (line: CartLine): number | null => {
  const priced = pricedLine(line);
  return priced === null ? null : lineGrossMinor(priced, "NET_FIRST");
};

/** Same net (including quantity-level discount rounding) as the owner's order. */
export const getLineNet = (line: CartLine): number | null => {
  const priced = pricedLine(line);
  return priced === null ? null : orderLineNetMinor(priced);
};

/**
 * What the same quantity of the line cost before and costs now, when the shop raised it; null otherwise. Compared in
 * the amounts an order charges, net for a business. A line its customer took below the quantity break it was priced at
 * costs more by that choice, not by the shop. Told per unit where the line shows its net unit price ("Vaše cena") and
 * that rose; otherwise for the whole quantity, as the line total.
 */
export const getPriceRise = (previous: CartLine, line: CartLine, business: boolean) => {
  if (previous.quantity !== line.quantity || (previous.quantityPriceFrom ?? 0) > line.quantity) {
    return null;
  }
  const amount = business ? getLineNet : getLineTotal;
  const from = amount(previous);
  const to = amount(line);
  if (from === null || to === null || to <= from) {
    return null;
  }
  const unitFrom = previous.priceExcludingVatMinor;
  const unitTo = line.priceExcludingVatMinor;
  return line.cut === undefined &&
    line.yourPrice === true &&
    unitFrom !== undefined &&
    unitTo !== undefined &&
    unitTo > unitFrom
    ? { excludingVat: true, from: unitFrom, quantity: 1, to: unitTo }
    : { excludingVat: business, from, quantity: line.quantity, to };
};

/** The goods' gross: the lines' nets plus VAT once per rate, as the owner computes the order. */
export const getCartSubtotal = (cart: CartState): number | null => {
  const lines = cart.lines.map(pricedLine);
  return lines.some((line) => line === null)
    ? null
    : goodsGrossMinor({ lines: lines.filter((line) => line !== null), pricesIncludeVat: false });
};

export const formatQuantity = (quantity: number): string =>
  quantity.toLocaleString("cs-CZ", { maximumFractionDigits: 6 });

const salesUnitForms = new Map<string, readonly [string, string, string]>([
  ["tab", ["tabule", "tabule", "tabulí"]],
  ["rol", ["role", "role", "rolí"]],
  ["sada", ["sada", "sady", "sad"]],
  ["pár", ["pár", "páry", "párů"]],
  ["Pal.", ["paleta", "palety", "palet"]],
  ["m2", ["m²", "m²", "m²"]],
  ["m3", ["m³", "m³", "m³"]],
  ["gr", ["g", "g", "g"]],
]);
/** Display only: order snapshots retain the ERP code. */
export const salesUnitLabel = (unit: string, quantity = 1): string => {
  const plural = quantity >= 2 && quantity <= 4 ? 1 : 2;
  return salesUnitForms.get(unit)?.[quantity === 1 ? 0 : plural] ?? unit;
};
