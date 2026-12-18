import {
  PriceNonNegativeDecimalSchema,
  PricePositiveDecimalSchema,
} from '@app/pricing-contracts/domain/price-definition';
import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import { Schema } from 'effect';

import type { SymmyOrdersReadQuerySchema } from './contract.ts';

const boundedText = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300));

const addressSchema = Schema.Struct({
  city: boundedText,
  company: Schema.optionalKey(boundedText),
  countryCode: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)),
  name: boundedText,
  postalCode: boundedText,
  street: boundedText,
});

const orderLineSchema = Schema.Struct({
  name: boundedText,
  quantity: PricePositiveDecimalSchema,
  /** The variant SKU, which is the ERP stock card code. */
  sku: boundedText,
  unitPrice: PriceNonNegativeDecimalSchema,
  vatRate: PriceNonNegativeDecimalSchema,
});

/** One order as Symmy imports it. `orderNumber` is Symmy's key; every value is plain, never an owner reference. */
export const SymmyOrderSchema = Schema.Struct({
  billingAddress: addressSchema,
  createdAt: Schema.DateTimeUtcFromString,
  currencyCode: PricingCurrencyCodeSchema,
  /** Present only for a buyer that came from the ERP. */
  customerId: Schema.optionalKey(boundedText.pipe(Schema.brand('SymmyOrderCustomerId'))),
  deliveryAddress: addressSchema,
  dic: Schema.optionalKey(boundedText.pipe(Schema.brand('SymmyOrderDic'))),
  email: boundedText,
  ico: Schema.optionalKey(boundedText.pipe(Schema.brand('SymmyOrderIco'))),
  lines: Schema.NonEmptyArray(orderLineSchema),
  note: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000))),
  orderNumber: boundedText,
  payment: Schema.Struct({ method: boundedText }),
  phone: Schema.optionalKey(boundedText),
  shipment: Schema.Struct({ carrier: boundedText }),
  updatedAt: Schema.DateTimeUtcFromString,
});

/** The public body of `GET /admin/orders`. `count` is the number of matching orders before paging. */
export const SymmyOrdersResponseSchema = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  limit: Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 })),
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  orders: Schema.Array(SymmyOrderSchema),
});

export const emptySymmyOrdersPage = (
  query: typeof SymmyOrdersReadQuerySchema.Type,
): typeof SymmyOrdersResponseSchema.Type => ({
  count: 0,
  limit: query.limit ?? 50,
  offset: query.offset ?? 0,
  orders: [],
});
