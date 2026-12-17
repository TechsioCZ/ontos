import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { OrderLineSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { Order } from '@app/merchandise-storefront-contracts/merchandise-model';
import { goodsGrossMinor, orderTotals } from '../../shared/domain/order-totals.ts';

it('calculates identical totals from encoded seed lines and decoded owner lines', () => {
  const line: typeof OrderLineSchema.Encoded = {
    productId: 'seed-product',
    productName: 'Seed product',
    quantity: 2,
    sku: 'SEED',
    unitPriceMinor: 10_000,
    vatRate: 21,
  };
  const shipping = {
    label: 'PPL',
    method: 'PPL',
    priceMinor: 1210,
    vatRate: 21,
  } satisfies NonNullable<Order['shipping']>;
  const expected = { totalMinor: 25_410, totalVatMinor: 4410 };

  expect(orderTotals({ lines: [line], shipping })).toEqual(expected);
  expect(orderTotals({ lines: [Schema.decodeUnknownSync(OrderLineSchema)(line)], shipping })).toEqual(expected);
});

it('adds the payment fee to the gross total without changing output VAT', () => {
  const payment = {
    label: 'Platba kartou (demo)',
    method: 'ONLINE_GATEWAY',
    priceMinor: 250,
    status: 'PENDING',
  } as const;
  const shipping = { label: 'PPL', method: 'PPL', priceMinor: 1210, vatRate: 21 } as const;
  const netLine = { productId: 'p', productName: 'P', quantity: 2, sku: 'S', unitPriceMinor: 1000, vatRate: 21 };
  const grossLine = { ...netLine, unitPriceMinor: 1210 };

  expect(orderTotals({ lines: [netLine], payment, shipping })).toEqual({ totalMinor: 3880, totalVatMinor: 630 });
  // A line stored gross first keeps its stored gross; it is never computed net first again.
  expect(goodsGrossMinor({ lines: [grossLine], pricesIncludeVat: true })).toBe(2420);
  expect(goodsGrossMinor({ lines: [netLine] })).toBe(2420);
});
