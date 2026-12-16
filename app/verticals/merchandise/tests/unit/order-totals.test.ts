import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { OrderLineSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { Order } from '@app/merchandise-storefront-contracts/merchandise-model';
import { fullOrderTotals } from '../../shared/domain/order-totals.ts';

it('calculates identical totals from encoded seed lines and decoded owner lines', () => {
  const line: typeof OrderLineSchema.Encoded = {
    productId: 'seed-product',
    productName: 'Seed product',
    quantity: 2,
    sku: 'SEED',
    unitPriceMinor: 12_100,
    vatRate: 21,
  };
  const shipping = {
    label: 'PPL',
    method: 'PPL',
    priceMinor: 1210,
    vatRate: 21,
  } satisfies NonNullable<Order['shipping']>;
  const expected = { totalMinor: 25_410, totalVatMinor: 4410 };

  expect(fullOrderTotals({ lines: [line], pricesIncludeVat: true, shipping })).toEqual(expected);
  expect(
    fullOrderTotals({
      lines: [Schema.decodeUnknownSync(OrderLineSchema)(line)],
      pricesIncludeVat: true,
      shipping,
    }),
  ).toEqual(expected);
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
  const expected = { totalMinor: 3880, totalVatMinor: 630 };

  expect(fullOrderTotals({ lines: [grossLine], payment, pricesIncludeVat: true, shipping })).toEqual(expected);
  expect(fullOrderTotals({ lines: [netLine], payment, pricesIncludeVat: false, shipping })).toEqual(expected);
});
