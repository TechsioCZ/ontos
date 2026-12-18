import { Schema } from "effect";
import type { OrderCutSnapshotSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import { goodsGrossMinor, lineGrossMinor } from "@app/merchandise/domain/order-totals";
import { correctQuantity, quantityRule } from "./order-quantity";

/** Requested cut, pending Catalog, Pricing and Inventory confirmation. */
export const CartCutRequestSchema = Schema.Struct({
  cutLengthMm: Schema.Int.check(Schema.isGreaterThan(0)),
  pieceCount: Schema.Int.check(Schema.isGreaterThan(0)),
});

export interface CartItemSnapshot {
  imageAlt: string;
  imageSrc: string;
  minimumQuantity: number;
  name: string;
  /** Physical pack size, offered as whole packs beside the quantity. */
  packageQuantity?: number;
  priceExcludingVatMinor?: number;
  priceMinor: number;
  productId: string;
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
  | { cart: CartState; type: "revalidate" }
  | { item: CartItemSnapshot; quantity: number; type: "add" }
  | { items: CartLine[]; type: "reorder" }
  | ({ quantity: number; type: "set-quantity" } & CartLineTarget)
  | ({ type: "remove" } & CartLineTarget)
  | { type: "clear" };

export const createEmptyCart = (): CartState => ({ lines: [], version: 3 });

/** The quantity the shop accepts for this item nearest to the requested one; 0 when none is in stock. */
export const normalizeOrderQuantity = (item: CartItemSnapshot, quantity: number): number => {
  const rule = quantityRule(item);
  return rule.maximum <= 0 ? 0 : correctQuantity(rule, quantity).quantity;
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
export const addCartItems = (state: CartState, items: CartLine[]) => {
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
    const quantity = Math.max(previous, normalizeOrderQuantity(item, target));
    const increment = Math.round((quantity - previous) * 1_000_000) / 1_000_000;
    if (increment > 0) {
      const next = { ...item, quantity };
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

export const cartReducer = (state: CartState, action: CartAction): CartState => {
  if (action.type === "revalidate") {
    return action.cart;
  }
  if (action.type === "clear") {
    return createEmptyCart();
  }
  if (action.type === "reorder") {
    return addCartItems(state, action.items).cart;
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
  if (!currentLine && action.type !== "add") {
    return state;
  }

  const item = action.type === "add" ? (currentLine ?? action.item) : currentLine;
  if (!item) {
    return state;
  }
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
        quantity: line.quantity,
        unitPriceMinor: line.priceExcludingVatMinor,
        vatRate: line.vatRate,
      };

/** A line's gross as shown: its net (quantity × net unit price) plus that net's VAT. Never gross unit × quantity. */
export const getLineTotal = (line: CartLine): number | null => {
  const priced = pricedLine(line);
  return priced === null ? null : lineGrossMinor(priced, "NET_FIRST");
};

/** The goods' gross: the lines' nets plus VAT once per rate, as the owner computes the order. */
export const getCartSubtotal = (cart: CartState): number | null => {
  const lines = cart.lines.map(pricedLine);
  return lines.some((line) => line === null)
    ? null
    : goodsGrossMinor({ lines: lines.filter((line) => line !== null), pricesIncludeVat: false });
};

export const formatQuantity = (quantity: number, locale: string): string =>
  quantity.toLocaleString(locale, { maximumFractionDigits: 6 });
