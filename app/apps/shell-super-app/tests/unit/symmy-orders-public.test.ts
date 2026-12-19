import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyOrdersReadQuerySchema } from '../../api/symmy/contract.ts';
import {
  emptySymmyOrdersPage,
  SymmyOrderSchema,
  SymmyOrdersResponseSchema,
} from '../../api/symmy/orders-public-contract.ts';

const address = { city: 'Praha', countryCode: 'CZ', name: 'Jana Nováková', postalCode: '11000', street: 'Ulice 1' };
const order = {
  billingAddress: { ...address, company: 'Firma s.r.o.' },
  createdAt: '2026-01-01T10:00:00.000Z',
  currencyCode: 'CZK',
  customerId: 'ABRA-42',
  deliveryAddress: address,
  dic: 'CZ00000019',
  email: 'office@example.test',
  ico: '00000019',
  lines: [{ name: 'Item', quantity: '2', sku: 'SKU-1', unitPrice: '10.50', vatRate: '21' }],
  note: 'Ring twice',
  orderNumber: 'ORDER-1',
  payment: { method: 'BANK_TRANSFER' },
  phone: '+420123456789',
  shipment: { carrier: 'PPL' },
  updatedAt: '2026-01-02T10:00:00.000Z',
};
type Body = typeof Schema.Json.Type;
const accepts = (body: Body) =>
  Result.isSuccess(Schema.decodeUnknownResult(SymmyOrderSchema, { onExcessProperty: 'error' })(body));

describe('Symmy orders public contract', () => {
  it('holds a full order and an order with only the required fields', () => {
    expect(accepts(order)).toBe(true);
    const { customerId: _customerId, dic: _dic, ico: _ico, note: _note, phone: _phone, ...required } = order;
    expect(accepts(required)).toBe(true);
  });

  it('rejects unknown fields, a tracking number, an empty line list and non-decimal amounts', () => {
    const [line] = order.lines;
    for (const change of [
      { tenantId: '11111111-1111-4111-8111-111111111111' },
      { shipment: { carrier: 'PPL', trackingNumber: 'x' } },
      { lines: [] },
      { lines: [{ ...line, unitPrice: 10 }] },
      { lines: [{ ...line, quantity: '0' }] },
      { deliveryAddress: { ...address, countryCode: 'cz' } },
    ]) {
      expect(accepts({ ...order, ...change }), Object.keys(change)[0]).toBe(false);
    }
  });

  it('answers an empty page that echoes the paging and defaults to fifty', () => {
    const decode = Schema.decodeUnknownSync(SymmyOrdersReadQuerySchema);
    expect(emptySymmyOrdersPage(decode({}))).toEqual({ count: 0, limit: 50, offset: 0, orders: [] });
    const page = emptySymmyOrdersPage(decode({ limit: '5', offset: '10', updatedFrom: '2026-01-01T00:00:00Z' }));
    expect(page).toEqual({ count: 0, limit: 5, offset: 10, orders: [] });
    expect(Schema.is(Schema.toType(SymmyOrdersResponseSchema))(page)).toBe(true);
  });
});
