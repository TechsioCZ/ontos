import { OrderSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { StorefrontOrderStatusSchema } from '@app/merchandise-storefront-contracts/storefront-records';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { storefrontStatusOf } from '../../src/services/storefront-catalog.ts';

const at = '2026-12-29T08:00:00.000Z';
const statusFor = (shipping: { fromMinor?: number; method: string; priceMinor: number }) => {
  const order = Schema.decodeUnknownSync(OrderSchema)({
    channel: 'STOREFRONT',
    clientRequestId: 'fixture-submission',
    createdAt: at,
    customerAccountId: 'fixture-account',
    id: 'fixture-order',
    lines: [{ productId: 'item', productName: 'Item', quantity: 500, sku: 'A', unitPriceMinor: 1000, vatRate: 21 }],
    note: 'not for status',
    number: 'OBJ-1',
    partyId: 'fixture-party',
    payment: { label: 'COD', method: 'CASH_ON_DELIVERY', priceMinor: 0, providerRef: 'not-for-status' },
    shipping: { ...shipping, label: 'private label', requiresReview: true, vatRate: 21 },
    status: 'NEW',
    totalMinor: 605_000 + shipping.priceMinor,
    totalVatMinor: 105_000 + Math.round((shipping.priceMinor * 21) / 121),
    updatedAt: at,
  });
  const status = storefrontStatusOf(order);
  const wire = Schema.encodeSync(StorefrontOrderStatusSchema)(status);
  expect(Schema.decodeSync(StorefrontOrderStatusSchema)(wire)).toEqual(status);
  return wire;
};

it('DOP-14/15: projects only the TOPTRANS minimum or confirmed freight, never order details or payment references', () => {
  const base = {
    id: 'fixture-order',
    number: 'OBJ-1',
    payment: { label: 'COD', method: 'CASH_ON_DELIVERY', status: 'UNPAID' },
    status: 'NEW',
    statusLabel: 'Nová',
    updatedAt: at,
  };
  expect(statusFor({ fromMinor: 24_000, method: 'TOPTRANS', priceMinor: 0 })).toEqual({
    ...base,
    toptrans: { amountMinor: 24_000, currency: 'CZK', pending: true },
  });
  expect(statusFor({ method: 'TOPTRANS', priceMinor: 36_000 })).toEqual({
    ...base,
    toptrans: { amountMinor: 36_000, currency: 'CZK', pending: false },
  });
  expect(statusFor({ method: 'PPL', priceMinor: 0 })).toEqual(base);
  expect(statusFor({ method: 'DPD', priceMinor: 15_000 })).toEqual(base);
});
