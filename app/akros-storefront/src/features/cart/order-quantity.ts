import { QUANTITY_DECIMAL_PLACES } from "@app/merchandise-storefront-contracts/order-quantity";

/**
 * The one storefront rule for an orderable quantity, the same rule the cart quote enforces (`quote.ts`
 * `quantityIssues`, the contract's `isOrderQuantityValid`): at least the minimum, a whole multiple of the order
 * multiple when the item has one, and never more than the stock. Every quantity control, the cart and the
 * stored-cart reader use these functions, so a quantity is corrected the same way everywhere: upward to the next
 * quantity the shop accepts, or down to the highest one in stock.
 */
export interface QuantityRuleSource {
  /** First orderable quantity: the minimum already rounded up to the order multiple. */
  minimumQuantity: number;
  /** Physical pack size; offered as whole packs when they are orderable. */
  packageQuantity?: number;
  /** Order multiple; a line stored without one keeps its minimum as the multiple, as the catalog projects it. */
  quantityStep?: number;
  stockCount: number;
  unit: string;
}

export interface QuantityRule {
  /** Fraction digits a valid quantity can have (0 for pieces). */
  fractionDigits: number;
  /** Highest valid quantity in stock; 0 when not even the minimum is in stock. */
  maximum: number;
  minimum: number;
  /** Every valid quantity is a whole multiple of it; one plus or minus moves by it. */
  multiple: number;
  /** A pack size the shopper can add whole (always a valid quantity), when there is one. */
  pack?: number;
  stock: number;
  unit: string;
}

/** Why a quantity was changed to the nearest valid one. */
export type QuantityCorrectionReason = "minimum" | "multiple" | "stock";

export interface QuantityCorrection {
  quantity: number;
  reason: QuantityCorrectionReason | null;
}

const decimalsOf = (value: number) => {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const [, fraction = ""] = value.toFixed(QUANTITY_DECIMAL_PLACES).split(".");
  let digits = fraction.length;
  while (digits > 0 && fraction[digits - 1] === "0") {
    digits -= 1;
  }
  return digits;
};

const positive = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value > 0;

/** Integer arithmetic on quantities scaled to their fraction digits: no binary noise (0.29 × 100 is 29). */
const scaled = (digits: number) => {
  const factor = 10 ** digits;
  return {
    from: (units: number) => Number((units / factor).toFixed(digits)),
    to: (quantity: number) => Math.round(quantity * factor),
  };
};

export const quantityRule = (source: QuantityRuleSource): QuantityRule => {
  let multiple = 1;
  if (positive(source.quantityStep)) {
    multiple = source.quantityStep;
  } else if (positive(source.minimumQuantity)) {
    multiple = source.minimumQuantity;
  }
  const fractionDigits = Math.min(
    QUANTITY_DECIMAL_PLACES,
    Math.max(decimalsOf(multiple), decimalsOf(source.minimumQuantity)),
  );
  const { from, to } = scaled(fractionDigits);
  const multipleUnits = to(multiple);
  const minimumUnits = Math.max(
    multipleUnits,
    Math.ceil(to(Math.max(0, source.minimumQuantity)) / multipleUnits) * multipleUnits,
  );
  const stockUnits = Math.max(0, Math.floor(source.stockCount * 10 ** fractionDigits + 1e-6));
  const maximumUnits = Math.floor(stockUnits / multipleUnits) * multipleUnits;
  const rule: QuantityRule = {
    fractionDigits,
    maximum: maximumUnits < minimumUnits ? 0 : from(maximumUnits),
    minimum: from(minimumUnits),
    multiple,
    stock: Math.max(0, source.stockCount),
    unit: source.unit,
  };
  const pack = source.packageQuantity;
  // A pack is worth a shortcut only when it is more than one plus, and whole packs stay valid quantities.
  if (positive(pack) && pack > multiple && pack >= rule.minimum && to(pack) % multipleUnits === 0) {
    rule.pack = pack;
  }
  return rule;
};

/** A rule shows a hint only when it constrains the shopper: a minimum above one, or an order multiple. */
export const hasQuantityRule = (rule: QuantityRule): boolean =>
  rule.minimum > rule.multiple || rule.multiple !== 1;

export const isValidQuantity = (rule: QuantityRule, quantity: number): boolean => {
  if (!Number.isFinite(quantity) || rule.maximum <= 0) {
    return false;
  }
  const { to } = scaled(rule.fractionDigits);
  const units = to(quantity);
  return (
    Math.abs(units - quantity * 10 ** rule.fractionDigits) < 1e-6 &&
    units >= to(rule.minimum) &&
    units <= to(rule.maximum) &&
    units % to(rule.multiple) === 0
  );
};

/**
 * The valid quantity nearest to what the shopper asked for, upward: an empty, zero or too small quantity becomes the
 * minimum, an off-multiple one the next multiple; above the stock, the highest valid quantity in stock.
 */
export const correctQuantity = (rule: QuantityRule, requested: number): QuantityCorrection => {
  const { from, to } = scaled(rule.fractionDigits);
  const multiple = to(rule.multiple);
  let units: number;
  let reason: QuantityCorrectionReason | null = null;
  if (!Number.isFinite(requested) || to(requested) < to(rule.minimum) || requested <= 0) {
    units = to(rule.minimum);
    reason = "minimum";
  } else {
    const exact = requested * 10 ** rule.fractionDigits;
    units = Math.ceil(exact / multiple - 1e-9) * multiple;
    if (Math.abs(units - exact) > 1e-6) {
      reason = "multiple";
    }
  }
  if (rule.maximum > 0 && units > to(rule.maximum)) {
    units = to(rule.maximum);
    reason = "stock";
  }
  return { quantity: from(units), reason };
};

/** One plus or minus from any quantity, even an invalid one, lands on a valid quantity. */
export const stepQuantity = (rule: QuantityRule, quantity: number, direction: 1 | -1): number => {
  const { from, to } = scaled(rule.fractionDigits);
  const increment = to(rule.multiple);
  const base = Number.isFinite(quantity) ? quantity * 10 ** rule.fractionDigits : to(rule.minimum);
  const next =
    direction === 1
      ? Math.floor(base / increment + 1e-9) * increment + increment
      : Math.ceil(base / increment - 1e-9) * increment - increment;
  const bounded = Math.max(to(rule.minimum), Math.min(next, to(rule.maximum)));
  return correctQuantity(rule, from(bounded)).quantity;
};

/**
 * One more whole pack. `fromMinimum`: the quantity is still the untouched default, so the first pack replaces it
 * (a shopper asking for a pack of 500 wants 500, not 510). Absent when no pack fits into the stock.
 */
export const addPack = (
  rule: QuantityRule,
  quantity: number,
  fromMinimum: boolean,
): number | undefined => {
  if (rule.pack === undefined) {
    return undefined;
  }
  const { from, to } = scaled(rule.fractionDigits);
  const base =
    fromMinimum && quantity < rule.pack ? 0 : to(correctQuantity(rule, quantity).quantity);
  const next = base + to(rule.pack);
  return next <= to(rule.maximum) ? from(next) : undefined;
};

/** Whole packs and the loose rest of a quantity, once it holds at least one pack. */
export const packBreakdown = (
  rule: QuantityRule,
  quantity: number,
): { loose: number; packs: number } | undefined => {
  if (rule.pack === undefined || !Number.isFinite(quantity) || quantity < rule.pack) {
    return undefined;
  }
  const { from, to } = scaled(rule.fractionDigits);
  const packs = Math.floor(to(quantity) / to(rule.pack));
  return { loose: from(to(quantity) - packs * to(rule.pack)), packs };
};

export const formatOrderQuantity = (quantity: number, locale: string, rule?: QuantityRule) =>
  quantity.toLocaleString(locale, {
    maximumFractionDigits: rule?.fractionDigits ?? QUANTITY_DECIMAL_PLACES,
  });
