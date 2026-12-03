import { Schema } from "effect";
import { OrderCutSnapshotSchema } from "@app/merchandise/domain/merchandise-model";

/** Requested cut, pending Catalog, Pricing and Inventory confirmation. */
export const CartCutRequestSchema = Schema.Struct({
  cutLengthMm: Schema.Int.check(Schema.isGreaterThan(0)),
  pieceCount: Schema.Int.check(Schema.isGreaterThan(0)),
});

export interface CartItemSnapshot {
  vatRate?: number;
  /**
   * Kilograms per one sales unit (kg/ks or kg/m) from the projected OntOS variant (`sourceNetWeight` /
   * `netWeight`); refreshed by every server cart quote. Absent = unknown, never estimated.
   */
  unitWeightKg?: number;
  productId: string;
  variantId?: string;
  slug: string;
  name: string;
  sku: string;
  imageSrc: string;
  imageAlt: string;
  unit: string;
  minimumQuantity: number;
  quantityStep?: number;
  stockCount: number;
  priceMinor: number;
  priceExcludingVatMinor?: number;
  /** The price is the signed-in customer's own Price Group price („Vaše cena“), as the server quote set it. */
  yourPrice?: true;
  variantLabel?: string;
}

export interface CartSelection extends CartItemSnapshot {
  cut?: typeof CartCutRequestSchema.Type;
  cutQuote?: typeof OrderCutSnapshotSchema.Type;
}

export interface CartLine extends CartSelection {
  quantity: number;
}

export interface CartState {
  version: 3;
  lines: CartLine[];
}

export type CartAction =
  | { type: "revalidate"; cart: CartState }
  | { type: "add"; item: CartItemSnapshot; quantity: number }
  | { type: "reorder"; items: CartLine[] }
  | { type: "set-quantity"; lineKey: string; quantity: number }
  | { type: "remove"; lineKey: string }
  | { type: "clear" };

export const createEmptyCart = (): CartState => ({ version: 3, lines: [] });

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

export const getMaximumOrderQuantity = (item: CartItemSnapshot): number => {
  const scale = getQuantityScale(item);
  const step = Math.round((item.quantityStep ?? item.minimumQuantity) * scale);
  // Quantities have at most six decimal places. Remove binary multiplication noise
  // before counting complete steps (e.g. 0.29 * 100 is just below 29).
  const stock = Math.round(item.stockCount * scale);
  const minimum = Math.round(item.minimumQuantity * scale);

  if (step <= 0 || stock < minimum) return 0;
  return (Math.floor(stock / step) * step) / scale;
};

/** Match legacy purchase rounding without changing the recorded physical package. */
export const getPackagePurchaseQuantity = (item: CartItemSnapshot, packageQuantity: number) => {
  if (packageQuantity <= item.minimumQuantity) return packageQuantity;
  const scale = Math.max(getQuantityScale(item), 10 ** getDecimalPlaces(packageQuantity));
  const increment = Math.round((item.quantityStep ?? item.minimumQuantity) * scale);
  if (increment <= 0) return packageQuantity;
  return (Math.ceil(Math.round(packageQuantity * scale) / increment) * increment) / scale;
};

/** Whole boxes must also satisfy the sales-unit increment, including fractional units. */
export const getPackageQuantityConstraints = (item: CartItemSnapshot, packageQuantity: number) => {
  const scale = Math.max(getQuantityScale(item), 10 ** getDecimalPlaces(packageQuantity));
  const increment = Math.round((item.quantityStep ?? item.minimumQuantity) * scale);
  const pack = Math.round(packageQuantity * scale);
  if (increment <= 0 || pack <= 0) return { min: 1, max: 0, step: 1 };
  let divisor = increment;
  let remainder = pack;
  while (remainder !== 0) {
    [divisor, remainder] = [remainder, divisor % remainder];
  }
  const step = increment / divisor;
  const minimumUnits = Math.round(item.minimumQuantity * scale);
  const maximumUnits = Math.round(getMaximumOrderQuantity(item) * scale);
  return {
    min: Math.max(1, Math.ceil(minimumUnits / pack / step)) * step,
    max: Math.floor(maximumUnits / pack / step) * step,
    step,
  };
};

export const normalizeOrderQuantity = (item: CartItemSnapshot, quantity: number): number => {
  if (!Number.isFinite(quantity) || quantity <= 0) return 0;

  const scale = getQuantityScale(item);
  const step = Math.round((item.quantityStep ?? item.minimumQuantity) * scale);
  const requested = Math.round(quantity * scale);
  const maximum = Math.round(getMaximumOrderQuantity(item) * scale);
  if (step <= 0 || maximum <= 0) return 0;

  const normalized = Math.max(
    Math.ceil(Math.round(item.minimumQuantity * scale) / step) * step,
    Math.floor(requested / step) * step,
  );
  return Math.min(normalized, maximum) / scale;
};

export const cartLineKey = ({
  productId,
  variantId,
  cut,
}: Pick<CartLine, "productId" | "variantId" | "cut">) =>
  JSON.stringify([productId, variantId, cut?.cutLengthMm, cut?.pieceCount]);

export const formatCartCut = (cut: typeof CartCutRequestSchema.Type, locale: string) =>
  `${cut.pieceCount.toLocaleString(locale)} × ${cut.cutLengthMm.toLocaleString(locale)} mm`;

/** Why a batch addition (reorder) added less than requested; the caller words it from the dictionary. */
interface CartBatchNotice {
  sku: string;
  kind: "unorderable" | "limited";
  added: number;
  requested: number;
  unit: string;
}

// Batch additions use current catalog snapshots and never reduce existing contents.
export function addCartItems(state: CartState, items: CartLine[]) {
  const lines = [...state.lines];
  const added = new Set<string>();
  const notices: CartBatchNotice[] = [];
  for (const item of items) {
    if (item.cut || !Number.isFinite(item.quantity) || item.quantity <= 0 || item.priceMinor <= 0) {
      notices.push({
        sku: item.sku,
        kind: "unorderable",
        added: 0,
        requested: item.quantity,
        unit: item.unit,
      });
      continue;
    }
    const key = cartLineKey(item);
    const index = lines.findIndex((line) => cartLineKey(line) === key);
    const previous = index < 0 ? 0 : lines[index].quantity;
    const target = Math.round((previous + item.quantity) * 1_000_000) / 1_000_000;
    const normalized = normalizeOrderQuantity(item, target);
    const quantity = normalized <= target ? Math.max(previous, normalized) : previous;
    const increment = Math.round((quantity - previous) * 1_000_000) / 1_000_000;
    if (increment > 0) {
      const next = { ...item, quantity };
      if (index < 0) lines.push(next);
      else lines[index] = next;
      added.add(key);
    }
    if (increment !== item.quantity)
      notices.push({
        sku: item.sku,
        kind: "limited",
        added: increment,
        requested: item.quantity,
        unit: item.unit,
      });
  }
  return { cart: { ...state, lines }, addedLines: added.size, notices };
}

export const cartReducer = (state: CartState, action: CartAction): CartState => {
  if (action.type === "revalidate") return action.cart;
  if (action.type === "clear") return createEmptyCart();
  if (action.type === "reorder") return addCartItems(state, action.items).cart;
  if (action.type === "add" && "cut" in action.item) return state;

  const key = action.type === "add" ? cartLineKey(action.item) : action.lineKey;
  const matches = (line: CartLine) => cartLineKey(line) === key;
  if (action.type === "remove")
    return { ...state, lines: state.lines.filter((line) => !matches(line)) };
  const currentLine = state.lines.find(matches);
  // Changing the number of pieces requires a new configuration quote; a metre edit cannot do that.
  if (currentLine?.cut) return state;
  if (!currentLine && action.type !== "add") return state;

  const item = action.type === "add" ? (currentLine ?? action.item) : currentLine;
  if (!item) return state;
  const nextQuantity = normalizeOrderQuantity(
    item,
    action.type === "add" ? (currentLine?.quantity ?? 0) + action.quantity : action.quantity,
  );

  if (nextQuantity === 0) {
    return {
      ...state,
      lines: state.lines.filter((line) => !matches(line)),
    };
  }

  if (!currentLine) {
    if (action.type !== "add") return state;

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

export const getCartSubtotal = (cart: CartState): number =>
  cart.lines.reduce((total, line) => total + getLineTotal(line), 0);

export const getLineTotal = (line: CartLine): number =>
  (line.cutQuote?.materialGrossMinor ?? Math.round(line.priceMinor * line.quantity)) +
  (line.cutQuote?.cuttingGrossMinor ?? 0);

export const formatQuantity = (quantity: number): string =>
  quantity.toLocaleString("cs-CZ", { maximumFractionDigits: 6 });
