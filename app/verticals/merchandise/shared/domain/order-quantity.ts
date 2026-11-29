import type { OrderQuantityMode } from './merchandise-model.ts';

/** Quantities are stored and compared to six decimal places, independently of money rounding. */
export const QUANTITY_DECIMAL_PLACES = 6;
export const MAX_QUANTITY = 1_000_000;
const quantityScale = 10 ** QUANTITY_DECIMAL_PLACES;
export const MIN_STOCK_QUANTITY = 1 / quantityScale;

export const normalizeQuantity = (quantity: number): number => {
  const scaled = Math.round(quantity * quantityScale);
  return scaled === 0 ? 0 : scaled / quantityScale;
};
export const hasQuantityPrecision = (quantity: number): boolean =>
  Number.isFinite(quantity) &&
  Math.abs(quantity - normalizeQuantity(quantity)) <= Number.EPSILON * Math.max(1, Math.abs(quantity));
export const isStockQuantity = (quantity: number): boolean =>
  hasQuantityPrecision(quantity) && Math.abs(quantity) >= MIN_STOCK_QUANTITY && Math.abs(quantity) <= MAX_QUANTITY;
export const isQuantityMultipleOf = (quantity: number, step: number): boolean =>
  normalizeQuantity(quantity - Math.round(quantity / step) * step) === 0;

/** The same catalog minimum/package/stock rules apply to changed staff quantities and storefront purchases.
 * Existing snapshots remain editable even after stock or packaging rules have changed. No reservation is made.
 */
export interface OrderQuantityRules {
  readonly maximum: number;
  readonly minimum: number;
  readonly multipleRequired: boolean;
  readonly step: number;
}
export interface OrderQuantityUnit {
  readonly minimumQuantity?: number | undefined;
  readonly orderQuantityMode?: OrderQuantityMode | undefined;
  readonly packageQuantity?: number | undefined;
}

/** A physical box is an order multiple only under the retained legacy contract. */
export const orderQuantityStep = (unit: OrderQuantityUnit): number | undefined => {
  if (unit.orderQuantityMode === 'MINIMUM_MULTIPLE') {
    return unit.minimumQuantity ?? 1;
  }
  return unit.packageQuantity !== undefined && unit.packageQuantity > 0 ? unit.packageQuantity : undefined;
};

/** Only the edited order's matching, already-debited line can be added back to available stock. */
export const orderQuantityRules = (
  unit: OrderQuantityUnit & {
    readonly stockOnHand: number;
  },
  alreadyDebitedQuantity = 0,
): OrderQuantityRules => ({
  maximum: Math.min(MAX_QUANTITY, Math.max(0, normalizeQuantity(unit.stockOnHand + alreadyDebitedQuantity))),
  minimum: unit.minimumQuantity ?? 1,
  multipleRequired: orderQuantityStep(unit) !== undefined,
  step: orderQuantityStep(unit) ?? 1,
});
/**
 * The minimum (1 when not stated), rounded up to the applicable order multiple.
 * The storefront's variant summary rounds the same way.
 */
export const firstOrderableQuantity = (unit: OrderQuantityUnit): number => {
  const minimum = unit.minimumQuantity ?? 1;
  const step = orderQuantityStep(unit);
  return step === undefined || step <= 0 ? minimum : normalizeQuantity(Math.ceil(minimum / step - 1e-6) * step);
};
export const isOrderQuantityValid = (quantity: number, rules: OrderQuantityRules): boolean =>
  hasQuantityPrecision(quantity) &&
  normalizeQuantity(quantity) >= normalizeQuantity(rules.minimum) &&
  normalizeQuantity(quantity) <= normalizeQuantity(rules.maximum) &&
  (!rules.multipleRequired || (rules.step > 0 && isQuantityMultipleOf(quantity, rules.step)));
