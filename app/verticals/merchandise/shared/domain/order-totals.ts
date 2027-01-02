// Order amounts are computed by the one net-first rule in `@app/shared-contracts/order-line-amounts`.
import type { Order } from '@app/merchandise-storefront-contracts/merchandise-model';
import { DateTime } from 'effect';

export {
  AmountRuleSchema,
  amountRuleOf,
  goodsGrossMinor,
  grossUnitPriceMinor,
  lineGrossMinor,
  lineNetMinor,
  netOfGrossMinor,
  orderAmounts,
  orderAmountsOf,
  orderLineGrossesMinor,
  orderLineNetMinor,
  orderRowsOf,
  orderTotals,
  vatOfNetMinor,
} from '@app/shared-contracts/order-line-amounts';
export type {
  AmountRule,
  NetAmount,
  OrderAmounts,
  OrderTotalsSummary,
  VatRateAmounts,
} from '@app/shared-contracts/order-line-amounts';

/** The series of the seeded demo orders, whatever the year: `OBJ-2026-0001`, `OBJ-2026-0002`, … */
export const ORDER_NUMBER_PREFIX = 'OBJ-2026-';

/** The series of an order placed at `at`: one per Prague calendar year, each counting from `OBJ-2027-0001`. */
export const orderNumberPrefix = (at: DateTime.Utc): string => {
  const { year } = at.pipe(DateTime.setZoneNamedUnsafe('Europe/Prague'), DateTime.toParts);
  return `OBJ-${String(year)}-`;
};

/** Next number of the series `prefix`, above every number already present so cancelled orders keep theirs. */
export const nextOrderNumber = (prefix: string, existing: readonly Pick<Order, 'number'>[]): string => {
  let highest = 0;
  for (const order of existing) {
    if (order.number.startsWith(prefix)) {
      const sequence = Number(order.number.slice(prefix.length));
      if (Number.isSafeInteger(sequence) && sequence > highest) {
        highest = sequence;
      }
    }
  }
  return `${prefix}${String(highest + 1).padStart(4, '0')}`;
};
