import { expect, it } from 'effect-rstest';
import type { Order } from '../../shared/apis/records.ts';
import { shippingOptionsFor } from '../../src/routes/[lang]/prodej/objednavky/order-eshop.ts';

type OrderPaymentShipping = Pick<Order, 'payment' | 'shipping'>;

const payment = (method: NonNullable<Order['payment']>['method']): NonNullable<Order['payment']> => ({
  label: 'test',
  method,
  priceMinor: 0,
});

const methodsFor = (order: OrderPaymentShipping, brand: string | undefined) =>
  shippingOptionsFor(order, brand).map((option) => option.method);

it('a staff edit offers only the shipping that goes with the order payment', () => {
  expect(methodsFor({ payment: payment('CASH_AT_STORE') }, 'AKROS')).toEqual(['OSOBNI_ODBER']);
  expect(methodsFor({ payment: payment('CASH_ON_DELIVERY') }, 'AKROS')).toEqual(['PPL', 'DPD', 'TOPTRANS']);
  expect(methodsFor({ payment: payment('BANK_TRANSFER_ADVANCE') }, 'AKROS')).toEqual([
    'PPL',
    'DPD',
    'TOPTRANS',
    'OSOBNI_ODBER',
  ]);
  expect(methodsFor({ payment: payment('ONLINE_GATEWAY') }, 'AKROS')).toEqual(['PPL', 'DPD', 'OSOBNI_ODBER']);
});

it('a staff edit offers no Česká pošta or Zásilkovna, but keeps an order that already carries one readable', () => {
  expect(methodsFor({}, 'AKROS')).toEqual(['PPL', 'DPD', 'TOPTRANS', 'OSOBNI_ODBER']);
  const old: OrderPaymentShipping = {
    payment: payment('BANK_TRANSFER_ADVANCE'),
    shipping: { label: 'Česká pošta – doručení na adresu', method: 'CESKA_POSTA', priceMinor: 11_900, vatRate: 21 },
  };
  expect(methodsFor(old, 'AKROS')).toEqual(['PPL', 'DPD', 'TOPTRANS', 'OSOBNI_ODBER', 'CESKA_POSTA']);
});
