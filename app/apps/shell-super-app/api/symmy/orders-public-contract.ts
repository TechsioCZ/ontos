import type { VariantCodesResponse } from '@app/catalog/api/variant-codes';
import type { AcceptedOrder, AcceptedOrderLine, AcceptedOrdersResponse } from '@app/commerce-order/api/accepted-orders';
import type { CustomerProfileSourceFacts } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import { Option, Schema } from 'effect';

const text = Schema.String.check(Schema.isMinLength(1));
/** A monetary or numeric value as Order holds it: a plain decimal, in the order's currency. */
const decimal = text;

/**
 * An address as the order carries it: the address map is free-form, so every part is stated only when the map has it.
 */
const addressSchema = Schema.Struct({
  city: Schema.optionalKey(text),
  company: Schema.optionalKey(text),
  countryCode: Schema.optionalKey(text),
  dic: Schema.optionalKey(text.pipe(Schema.brand('SymmyOrderAddressDic'))),
  email: Schema.optionalKey(text),
  name: Schema.optionalKey(text),
  phone: Schema.optionalKey(text),
  postalCode: Schema.optionalKey(text),
  region: Schema.optionalKey(text),
  street: Schema.optionalKey(text),
});

const orderLineSchema = Schema.Struct({
  discount: decimal,
  fees: Schema.Array(decimal),
  lineTotal: decimal,
  /** The product name Catalog holds. */
  name: Schema.optionalKey(text),
  quantity: decimal,
  /** The variant SKU, which is the ERP stock card code. */
  sku: Schema.optionalKey(text),
  /** The line has no ERP stock card code, so it carries no `sku`. */
  skuUnresolved: Schema.optionalKey(Schema.Literal(true)),
  taxAmount: decimal,
  unitPrice: decimal,
  /** The VAT rate in percent, when the accepted tax decision states one for the line. */
  vatRate: Schema.optionalKey(decimal),
});

/** One order as Symmy imports it. `orderNumber` is Symmy's key; every value is plain, never an owner reference. */
export const SymmyOrderSchema = Schema.Struct({
  billingAddress: addressSchema,
  /** The buyer wants the order delivered only whole. */
  completeDeliveryOnly: Schema.optionalKey(Schema.Boolean),
  /** When the order was committed. */
  createdAt: Schema.DateTimeUtcFromString,
  currencyCode: PricingCurrencyCodeSchema,
  /** The number the customer keeps the order under. */
  customerOrderNumber: Schema.optionalKey(text),
  /** Present only for a buyer that came from the ERP. */
  customerId: Schema.optionalKey(text.pipe(Schema.brand('SymmyOrderCustomerId'))),
  deliveryAddress: addressSchema,
  dic: Schema.optionalKey(text.pipe(Schema.brand('SymmyOrderDic'))),
  email: Schema.optionalKey(text),
  ico: Schema.optionalKey(text.pipe(Schema.brand('SymmyOrderIco'))),
  lines: Schema.Array(orderLineSchema),
  note: Schema.optionalKey(text),
  orderNumber: text,
  payment: Schema.Struct({ method: text }),
  phone: Schema.optionalKey(text),
  shipment: Schema.Struct({ carrier: text }),
  totals: Schema.Struct({
    discount: decimal,
    fees: Schema.Array(decimal),
    shipping: decimal,
    subtotal: decimal,
    tax: decimal,
    total: decimal,
  }),
  /** An exported order is never changed, so this is its commit instant again. */
  updatedAt: Schema.DateTimeUtcFromString,
});

/** The public body of `GET /admin/orders`. `count` is the number of matching orders before paging. */
export const SymmyOrdersResponseSchema = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  limit: Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 })),
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  orders: Schema.Array(SymmyOrderSchema),
});

/** What the other owners hold about the orders of one page: the line variants and the buyers the ERP knows. */
export interface SymmyOrderOwnerFacts {
  /** The ERP customer of a buyer profile, keyed by the profile's resource id. */
  readonly customers: ReadonlyMap<string, CustomerProfileSourceFacts>;
  /** The Catalog answer of a variant, keyed by the variant's resource id. */
  readonly variants: ReadonlyMap<string, VariantCodesResponse['variants'][number]>;
}

/** A record id the customer intake could not keep as the ERP's own id; it cannot be turned back into one. */
const derivedCustomerRecord = /^symmy-customer:[0-9a-f]{64}$/u;
const skuRecordPrefix = 'variant:sku:';

/** The stock card code the variant was imported under, or the SKU Catalog holds for it. */
const skuOf = (variant: VariantCodesResponse['variants'][number] | undefined): Option.Option<string> => {
  const record: string | undefined = variant?.sourceRecordId;
  return record?.startsWith(skuRecordPrefix) === true && record.length > skuRecordPrefix.length
    ? Option.some(record.slice(skuRecordPrefix.length))
    : Option.fromNullishOr(variant?.sku);
};

/** The first of the named keys the map states something under. */
const stated = (map: Readonly<Record<string, string>>, ...keys: readonly string[]): Option.Option<string> =>
  Option.fromNullishOr(keys.map((key) => map[key]?.trim()).find((value) => value !== undefined && value !== ''));

const addressOf = (map: Readonly<Record<string, string>>) => {
  const street = [
    ...Option.toArray(stated(map, 'addressLine1', 'street')),
    ...Option.toArray(stated(map, 'addressLine2')),
  ];
  return Object.fromEntries(
    (
      [
        ['city', stated(map, 'city')],
        ['company', stated(map, 'companyName', 'company')],
        ['countryCode', stated(map, 'countryCode', 'country')],
        ['dic', stated(map, 'dic')],
        ['email', stated(map, 'email')],
        ['name', stated(map, 'recipientName', 'name')],
        ['phone', stated(map, 'phone')],
        ['postalCode', stated(map, 'postalCode')],
        ['region', stated(map, 'region')],
        ['street', street.length === 0 ? Option.none() : Option.some(street.join(', '))],
      ] as const
    ).flatMap(([key, value]) => (Option.isSome(value) ? [[key, value.value]] : [])),
  );
};

const lineOf = (line: AcceptedOrderLine, facts: SymmyOrderOwnerFacts) => {
  const variant = line.variantRef === undefined ? undefined : facts.variants.get(line.variantRef.resourceId);
  const sku = skuOf(variant);
  const view = {
    discount: line.discount.amount,
    fees: line.fees.map(({ amount }) => amount),
    lineTotal: line.lineTotal.amount,
    quantity: String(line.quantity),
    taxAmount: line.tax.amount,
    unitPrice: line.unitPrice.amount,
    ...(Option.isSome(sku) ? { sku: sku.value } : { skuUnresolved: true as const }),
  };
  const named = variant?.productName === undefined ? view : { ...view, name: variant.productName };
  return line.vatRatePercent === undefined ? named : { ...named, vatRate: line.vatRatePercent };
};

const orderOf = (order: AcceptedOrder, facts: SymmyOrderOwnerFacts) => {
  const billingAddress = addressOf(order.invoiceRecipient.address);
  const customer = facts.customers.get(order.buyer.profileRef.resourceId);
  const { committedAt } = order;
  const view = {
    billingAddress,
    createdAt: committedAt,
    currencyCode: order.currency,
    deliveryAddress: addressOf(order.deliveryDestination.address),
    lines: order.lines.map((line) => lineOf(line, facts)),
    orderNumber: order.orderNumber,
    payment: { method: order.paymentTermCode },
    shipment: { carrier: order.deliveryDestination.method },
    totals: {
      discount: order.totals.discount.amount,
      fees: order.totals.fees.map(({ amount }) => amount),
      shipping: order.totals.shipping.amount,
      subtotal: order.totals.subtotal.amount,
      tax: order.totals.tax.amount,
      total: order.totals.total.amount,
    },
    updatedAt: committedAt,
    ...order.orderInstructions,
  };
  // The contact of the order is the one its invoice goes to.
  for (const key of ['dic', 'email', 'phone'] as const) {
    const value = billingAddress[key];
    if (value !== undefined) {
      Object.assign(view, { [key]: value });
    }
  }
  if (customer !== undefined && !derivedCustomerRecord.test(customer.recordId)) {
    Object.assign(view, { customerId: customer.recordId });
  }
  if (customer?.ico !== undefined) {
    Object.assign(view, { ico: customer.ico });
  }
  return view;
};

/** The public page of one accepted orders answer. An answer the public body cannot state is refused. */
export const mapSymmyOrders = (page: AcceptedOrdersResponse, facts: SymmyOrderOwnerFacts) =>
  Schema.decodeUnknownEffect(Schema.toType(SymmyOrdersResponseSchema))({
    count: page.count,
    limit: page.limit,
    offset: page.offset,
    orders: page.orders.map((order) => orderOf(order, facts)),
  });
