import { BigDecimal, Option } from 'effect';
import type { OrderQuantityMode } from './merchandise-model.ts';

/** Physical sales units that cannot be split even when a card supplies a smaller step. */
const wholeSalesUnits = new Set(['tab', 'rol', 'sada', 'pár', 'bal', 'Pal.']);
// A native product with no declared unit uses ks as a display default, not an ERP divisibility rule.
export const isWholeSalesUnit = (unit: string | undefined, declared = true): boolean =>
  unit === 'ks' ? declared : unit !== undefined && wholeSalesUnits.has(unit);

/** Quantities are stored and compared to six decimal places, independently of money rounding. */
export const QUANTITY_DECIMAL_PLACES = 6;
export const MAX_QUANTITY = 1_000_000;
/** One bounded cart, from an import of distinct SKUs through the saved draft and the order. */
export const MAX_STOREFRONT_CART_LINES = 200;
const quantityScale = 10 ** QUANTITY_DECIMAL_PLACES;
export const MIN_STOCK_QUANTITY = 1 / quantityScale;

const roundQuantity = (quantity: BigDecimal.BigDecimal) =>
  BigDecimal.round(quantity, { mode: 'half-ceil', scale: QUANTITY_DECIMAL_PLACES });

export const normalizeQuantity = (quantity: number): number => {
  if (!Number.isFinite(quantity)) {
    return quantity;
  }
  // Repeated native record materialization must not move a balance that already has six decimal places.
  return BigDecimal.fromNumberUnsafe(quantity).pipe(roundQuantity, BigDecimal.toNumberUnsafe);
};

const stockSum = (onHand: number, delta: number) =>
  BigDecimal.sum(BigDecimal.fromNumberUnsafe(onHand), BigDecimal.fromNumberUnsafe(delta));

/** Fold one posted movement into a native Merchandise ledger balance. */
export const applyStockDelta = (onHand: number, delta: number): number =>
  Number.isFinite(onHand) && Number.isFinite(delta)
    ? stockSum(onHand, delta).pipe(roundQuantity, BigDecimal.toNumberUnsafe)
    : onHand + delta;

/** The public native number must retain the exact six-place balance, not an adjacent representable number. */
export const exactQuantityNumber = (quantity: BigDecimal.BigDecimal): Option.Option<number> => {
  const rounded = roundQuantity(quantity);
  const result = BigDecimal.toNumberUnsafe(rounded);
  return Number.isFinite(result) && BigDecimal.equals(BigDecimal.fromNumberUnsafe(result), rounded)
    ? Option.some(result)
    : Option.none();
};

export const checkedStockDelta = (onHand: number, delta: number): Option.Option<number> =>
  Number.isFinite(onHand) && Number.isFinite(delta) ? exactQuantityNumber(stockSum(onHand, delta)) : Option.none();
export const hasQuantityPrecision = (quantity: number): boolean =>
  Number.isFinite(quantity) &&
  Math.abs(quantity - normalizeQuantity(quantity)) <= Number.EPSILON * Math.max(1, Math.abs(quantity));
export const isStockQuantity = (quantity: number): boolean =>
  hasQuantityPrecision(quantity) && Math.abs(quantity) >= MIN_STOCK_QUANTITY && Math.abs(quantity) <= MAX_QUANTITY;
/** Confirm that the ledger entries account for the entire change, without binary floating-point addition. */
export const exactStockDelta = (before: string, after: string, deltas: readonly number[]): boolean =>
  Option.all({
    changes: Option.all(deltas.map((delta) => BigDecimal.fromString(String(delta)))),
    initial: BigDecimal.fromString(before),
    target: BigDecimal.fromString(after),
  }).pipe(
    Option.exists(({ changes, initial, target }) =>
      BigDecimal.equals(BigDecimal.subtract(target, initial), BigDecimal.sumAll(changes)),
    ),
  );
const exactStockStep = (onHand: number, delta: number): Option.Option<number> => {
  const next = delta === 0 ? onHand : applyStockDelta(onHand, delta);
  return Number.isFinite(next) && next >= 0 && exactStockDelta(String(onHand), String(next), [delta])
    ? Option.some(next)
    : Option.none();
};

/** Find the single alignment entry, then verify every native selected and aggregate balance in posting order. */
export const stockAlignment = (onHand: number, target: number, staffDelta: number, aggregateOnHand: number) =>
  Option.all({
    after: BigDecimal.fromString(String(target)),
    before: BigDecimal.fromString(String(onHand)),
    staff: BigDecimal.fromString(String(staffDelta)),
  }).pipe(
    Option.flatMap(({ after, before, staff }) => {
      const exact = BigDecimal.subtract(BigDecimal.subtract(after, before), staff);
      const delta = BigDecimal.toNumberUnsafe(exact);
      if (
        (delta !== 0 && !isStockQuantity(delta)) ||
        (staffDelta !== 0 && !isStockQuantity(staffDelta)) ||
        !exactStockDelta(String(onHand), String(target), [delta, staffDelta])
      ) {
        return Option.none();
      }
      for (const staffFirst of [false, true]) {
        const first = staffFirst ? staffDelta : delta;
        const last = staffFirst ? delta : staffDelta;
        const selected = exactStockStep(onHand, first).pipe(Option.flatMap((balance) => exactStockStep(balance, last)));
        const aggregate = exactStockStep(aggregateOnHand, first).pipe(
          Option.flatMap((balance) => exactStockStep(balance, last)),
        );
        if (Option.exists(selected, (final) => final === target) && Option.isSome(aggregate)) {
          return Option.some({ delta, staffFirst });
        }
      }
      return Option.none();
    }),
  );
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
  readonly sourceOrderMultiple?: number | undefined;
}

/** A physical box is an order multiple only under the retained legacy contract. */
export const orderQuantityStep = (unit: OrderQuantityUnit): number | undefined => {
  if (unit.sourceOrderMultiple !== undefined && unit.sourceOrderMultiple > 0) {
    return unit.sourceOrderMultiple;
  }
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
  maximum: Math.min(MAX_QUANTITY, Math.max(0, applyStockDelta(unit.stockOnHand, alreadyDebitedQuantity))),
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
  if (step === undefined || step <= 0) {
    return minimum;
  }
  const increment = Math.round(step * quantityScale);
  return increment > 0
    ? (Math.ceil(Math.round(minimum * quantityScale) / increment) * increment) / quantityScale
    : minimum;
};
export const isOrderQuantityValid = (quantity: number, rules: OrderQuantityRules): boolean =>
  hasQuantityPrecision(quantity) &&
  normalizeQuantity(quantity) >= normalizeQuantity(rules.minimum) &&
  normalizeQuantity(quantity) <= normalizeQuantity(rules.maximum) &&
  (!rules.multipleRequired || (rules.step > 0 && isQuantityMultipleOf(quantity, rules.step)));
