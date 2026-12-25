import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import { OrderNumberSchema } from '@app/commerce-order-contracts/order-invoice';
import { Schema } from 'effect';
import { shippingPriceFields } from './accepted-commercial.ts';
import { OrderRefSchema } from '../resources/order.ts';
import { OrderCommitmentIdSchema, OrderCommitmentInstantSchema } from './order-commitment.ts';

const text = Schema.String.check(Schema.isMaxLength(2000));
const lineId = text.pipe(Schema.brand('LineId'));
const amount = Schema.Struct({ amount: text, currency: text });
const address = Schema.Struct({
  addressLine1: Schema.optionalKey(text),
  addressLine2: Schema.optionalKey(text),
  city: Schema.optionalKey(text),
  country: Schema.optionalKey(text),
  countryCode: Schema.optionalKey(text),
  postalCode: Schema.optionalKey(text),
  region: Schema.optionalKey(text),
  street: Schema.optionalKey(text),
});
const selection = Schema.Struct({ id: text, revision: Schema.Int });
const measure = { quantity: text, unit: text };
const balance = Schema.Struct({ cancelled: text, dispatchRevision: text, remaining: text, shipped: text });
export const DirectOrderLineSchema = Schema.Struct({
  cancellationBalance: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ cancelled: text, status: Schema.Literal('UNKNOWN') }),
      Schema.Struct({ status: Schema.Literal('KNOWN'), ...balance.fields }),
    ]),
  ),
  lineId,
  /** Historical evidence at the last change, independent of the current balance. */
  lastCancellation: Schema.optionalKey(balance),
  occurrenceId: text.pipe(Schema.brand('PurchaseDemandOccurrenceId')),
  selectionId: text.pipe(Schema.brand('SelectionId')),
  selectionRevision: Schema.Int,
  ...measure,
  configuration: Schema.Array(
    Schema.Struct({
      choiceKey: text.pipe(Schema.brand('CatalogConfigurationChoiceKey')),
      definition: selection,
      unit: Schema.optionalKey(text),
      value: text,
    }),
  ),
  language: text,
  name: text,
  normalization: Schema.optionalKey(Schema.Struct({ ...measure, rule: selection })),
  packageOption: Schema.optionalKey(Schema.Struct({ ...measure, content: selection, option: selection })),
  pricingLineRef: text,
  product: selection,
  productCode: Schema.optionalKey(text),
  publishedLineValue: amount,
  set: Schema.optionalKey(
    Schema.Struct({
      components: Schema.Array(Schema.Struct({ ...measure, product: selection, variant: selection })),
      composition: selection,
    }),
  ),
  taxUnits: Schema.NonEmptyArray(
    Schema.Struct({ ratePercent: Schema.optionalKey(text), unitId: text.pipe(Schema.brand('TaxableSupplyUnitId')) }),
  ),
  variant: selection,
});
export const LegacyOrderLineSchema = Schema.Struct({
  configuration: Schema.Struct({ variantRef: Schema.optionalKey(CoreSearchResourceRefSchema) }),
  lineId,
  lineTotal: amount,
  productRef: CoreSearchResourceRefSchema,
  quantity: Schema.Int,
  tax: amount,
  unitPrice: amount,
});

export const OrderStaffRecordSchema = Schema.Struct({
  acceptedAt: OrderCommitmentInstantSchema,
  bundleVersion: Schema.Literals(['order-acceptance-bundle.v1', 'order-acceptance-bundle.v2']),
  committedAt: OrderCommitmentInstantSchema,
  counterpartyRef: Schema.optionalKey(CoreSearchResourceRefSchema),
  delivery: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literals(['POSTAL', 'PICKUP', 'DELIVERY_NOT_REQUIRED']),
      method: Schema.optionalKey(text),
      pickup: Schema.optionalKey(selection),
      shippingCharge: Schema.optionalKey(Schema.Struct({ ...amount.fields, ...shippingPriceFields })),
    }),
  ),
  deliveryAddress: Schema.optionalKey(address),
  invoiceAddress: address,
  lines: Schema.NonEmptyArray(Schema.Union([DirectOrderLineSchema, LegacyOrderLineSchema])),
  number: OrderNumberSchema,
  orderRef: OrderRefSchema,
  payable: Schema.optionalKey(amount),
  paymentMethod: Schema.optionalKey(text),
  purchaseTaxTotal: Schema.optionalKey(amount),
  purchaseValue: amount,
  /** COMPLETED means only that the legacy approval was consumed. */
  status: Schema.Literals(['COMMITTED', 'COMPLETED']),
  storefrontId: OrderCommitmentIdSchema,
  totals: Schema.optionalKey(Schema.Struct({ subtotal: amount, tax: amount, total: amount })),
});
export type OrderStaffRecord = typeof OrderStaffRecordSchema.Type;
