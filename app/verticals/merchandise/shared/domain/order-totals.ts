// Order amounts are computed by the one net-first rule in `@app/shared-contracts/order-line-amounts`.
import type { Order } from '@app/merchandise-storefront-contracts/merchandise-model';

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

/** Fixed demo order series; numbers are `OBJ-2026-0001`, `OBJ-2026-0002`, … (same convention as invoices). */
export const ORDER_NUMBER_PREFIX = 'OBJ-2026-';

/** Next number of the order series, above every number already present so cancelled orders keep theirs. */
export const nextOrderNumber = (existing: readonly Pick<Order, 'number'>[]): string => {
  let highest = 0;
  for (const order of existing) {
    if (order.number.startsWith(ORDER_NUMBER_PREFIX)) {
      const sequence = Number(order.number.slice(ORDER_NUMBER_PREFIX.length));
      if (Number.isSafeInteger(sequence) && sequence > highest) {
        highest = sequence;
      }
    }
  }
  return `${ORDER_NUMBER_PREFIX}${String(highest + 1).padStart(4, '0')}`;
};
