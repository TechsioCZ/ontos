import { VariantCodesResponseSchema } from '@app/catalog/api/variant-codes';
import { AcceptedOrdersResponseSchema } from '@app/commerce-order/api/accepted-orders';
import { CustomerProfileSourceFactsResponseSchema } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { mapSymmyOrders, SymmyOrdersResponseSchema } from '../../api/symmy/orders-public-contract.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const ref = (moduleId: string, resourceType: string, suffix: string) => ({
  moduleId,
  resourceId: `20000000-0000-4000-8000-0000000000${suffix}`,
  resourceType,
  tenantId,
});
const variantRef = (suffix: string) => ref('commerce.catalog', 'commerce.catalog.variant', suffix);
const productRef = ref('commerce.catalog', 'commerce.catalog.product', '01');
const profileRef = (suffix: string) =>
  ref('commerce.customer-context', 'commerce.customer-context.retail-customer-profile', suffix);
const money = (amount: string) => ({ amount, currency: 'CZK' });
const line = (
  lineId: string,
  extra: { readonly variantRef?: ReturnType<typeof variantRef>; readonly vatRatePercent?: string } = {},
) => ({
  discount: money('0'),
  fees: [money('5')],
  lineId,
  lineTotal: money('21'),
  productRef,
  quantity: 2,
  tax: money('4.41'),
  unitPrice: money('10.50'),
  ...extra,
});
const order = (orderNumber: string, profile: string, address: Record<string, string>) => ({
  acceptedAt: '2026-01-01T09:59:00.000Z',
  buyer: { buyerPrincipalId: 'buyer', profileRef: profileRef(profile) },
  committedAt: '2026-01-01T10:00:00.000Z',
  currency: 'CZK',
  deliveryDestination: { address: { city: 'Brno' }, kind: 'DELIVERY', method: 'PPL' },
  invoiceRecipient: { address, kind: 'INVOICE', method: 'BILLING_ADDRESS' },
  lines: [
    line('l1', { variantRef: variantRef('11'), vatRatePercent: '21' }),
    line('l2', { variantRef: variantRef('12') }),
    line('l3', { variantRef: variantRef('13') }),
    line('l4'),
  ],
  orderNumber,
  orderRef: ref('commerce.order', 'commerce.order.order', orderNumber.slice(-2)),
  payment: 'NONE',
  paymentTermCode: 'BANK_14',
  storefrontId: 'storefront',
  totals: {
    discount: money('1'),
    fees: [money('5')],
    shipping: money('99'),
    subtotal: money('42'),
    tax: money('8.82'),
    total: money('155'),
  },
});

const page = Schema.decodeUnknownSync(AcceptedOrdersResponseSchema)({
  count: 7,
  limit: 2,
  offset: 2,
  orders: [
    {
      ...order('0000000001', '21', {
        addressLine1: 'Ulice 1',
        addressLine2: 'Dvůr',
        city: 'Praha',
        companyName: 'Firma s.r.o.',
        countryCode: 'CZ',
        dic: 'CZ00000019',
        email: 'office@example.test',
        phone: '+420123456789',
        postalCode: '11000',
        recipientName: 'Jana Nováková',
      }),
      orderInstructions: { completeDeliveryOnly: true, customerOrderNumber: 'PO-7', note: 'Ring twice' },
    },
    order('0000000002', '22', { country: 'CZ' }),
  ],
});

const { variants } = Schema.decodeUnknownSync(VariantCodesResponseSchema)({
  variants: [
    {
      localizedNames: [],
      productName: 'Item',
      productRef,
      sourceRecordId: 'variant:sku:CARD-1',
      variantRef: variantRef('11'),
    },
    {
      localizedNames: [],
      productRef,
      sku: 'HAND-SKU',
      sourceRecordId: 'symmy-variant:abc',
      variantRef: variantRef('12'),
    },
    { localizedNames: [], productRef, sourceRecordId: 'symmy-variant:abc', variantRef: variantRef('13') },
  ],
});
const { items: customers } = Schema.decodeUnknownSync(CustomerProfileSourceFactsResponseSchema)({
  items: [
    {
      ico: '00000019',
      partyRef: ref('party.registry', 'party.registry.party', '31'),
      profileRef: { ...profileRef('21'), kind: 'RETAIL' },
      recordId: 'ABRA-42',
    },
    {
      partyRef: ref('party.registry', 'party.registry.party', '32'),
      profileRef: { ...profileRef('22'), kind: 'RETAIL' },
      recordId: `symmy-customer:${'a'.repeat(64)}`,
    },
  ],
});
const facts = {
  customers: new Map(customers.map((item) => [item.profileRef.resourceId, item])),
  variants: new Map(variants.map((item) => [item.variantRef.resourceId, item])),
};

describe('Symmy orders public contract', () => {
  it.effect('states an order by ERP keys, with only what Order and the key reads hold', () =>
    Effect.gen(function* mapsOrders() {
      const body = yield* mapSymmyOrders(page, facts);
      const encoded = yield* Schema.encodeEffect(SymmyOrdersResponseSchema)(body);
      expect(encoded.count).toBe(7);
      const [first, second] = encoded.orders;
      expect(first).toEqual({
        billingAddress: {
          city: 'Praha',
          company: 'Firma s.r.o.',
          countryCode: 'CZ',
          dic: 'CZ00000019',
          email: 'office@example.test',
          name: 'Jana Nováková',
          phone: '+420123456789',
          postalCode: '11000',
          street: 'Ulice 1, Dvůr',
        },
        completeDeliveryOnly: true,
        createdAt: '2026-01-01T10:00:00.000Z',
        currencyCode: 'CZK',
        customerId: 'ABRA-42',
        customerOrderNumber: 'PO-7',
        deliveryAddress: { city: 'Brno' },
        dic: 'CZ00000019',
        email: 'office@example.test',
        ico: '00000019',
        lines: [
          {
            discount: '0',
            fees: ['5'],
            lineTotal: '21',
            name: 'Item',
            quantity: '2',
            sku: 'CARD-1',
            taxAmount: '4.41',
            unitPrice: '10.50',
            vatRate: '21',
          },
          {
            discount: '0',
            fees: ['5'],
            lineTotal: '21',
            quantity: '2',
            sku: 'HAND-SKU',
            taxAmount: '4.41',
            unitPrice: '10.50',
          },
          {
            discount: '0',
            fees: ['5'],
            lineTotal: '21',
            quantity: '2',
            skuUnresolved: true,
            taxAmount: '4.41',
            unitPrice: '10.50',
          },
          {
            discount: '0',
            fees: ['5'],
            lineTotal: '21',
            quantity: '2',
            skuUnresolved: true,
            taxAmount: '4.41',
            unitPrice: '10.50',
          },
        ],
        note: 'Ring twice',
        orderNumber: '0000000001',
        payment: { method: 'BANK_14' },
        phone: '+420123456789',
        shipment: { carrier: 'PPL' },
        totals: { discount: '1', fees: ['5'], shipping: '99', subtotal: '42', tax: '8.82', total: '155' },
        updatedAt: '2026-01-01T10:00:00.000Z',
      });
      // A record id the intake had to digest names no ERP customer, and an absent address part stays absent.
      expect(second).toMatchObject({ billingAddress: { countryCode: 'CZ' }, deliveryAddress: { city: 'Brno' } });
      expect(second).not.toHaveProperty('customerId');
      expect(second).not.toHaveProperty('ico');
      expect(second).not.toHaveProperty('email');
      expect(second?.billingAddress).toEqual({ countryCode: 'CZ' });
    }),
  );

  it.effect('names no customer and no SKU when the route reads neither', () =>
    Effect.gen(function* mapsWithoutKeys() {
      const body = yield* mapSymmyOrders(page, { customers: new Map(), variants: new Map() });
      const [first] = body.orders;
      expect(first?.customerId).toBeUndefined();
      expect(first?.lines.every((item) => item.sku === undefined && item.skuUnresolved === true)).toBe(true);
      // No owner reference reaches the body.
      expect(JSON.stringify(body)).not.toContain(tenantId);
    }),
  );
});
