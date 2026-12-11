import { DateTime, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { OrderStaffRecordSchema } from '../../shared/domain/order-staff-record.ts';
import { orderStaffIndexEntry } from '../../src/services/order-staff-index.service.ts';

const tenantId = '10000000-0000-4000-8000-0000000000c1';
const legalEntityId = '10000000-0000-4000-8000-0000000000c2';
const record = Schema.decodeUnknownSync(OrderStaffRecordSchema)({
  committedAt: DateTime.formatIso(DateTime.makeUnsafe('2026-12-11T10:00:00Z')),
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: '10000000-0000-4000-8000-0000000000c3',
    resourceType: 'party.registry.party',
    tenantId,
  },
  deliveryAddress: { city: 'Brno', street: 'Křenová 12' },
  invoiceAddress: { city: 'Praha', company: 'Akros s.r.o.', street: ' ' },
  number: 'kvx2025-0001',
  orderRef: {
    moduleId: 'commerce.order',
    resourceId: 'order:kvx2025-0001',
    resourceType: 'commerce.order.order',
    tenantId,
  },
  status: 'COMMITTED',
  storefrontId: 'akros-b2b',
  totals: {
    subtotal: { amount: '1000', currency: 'CZK' },
    tax: { amount: '210', currency: 'CZK' },
    total: { amount: '1210', currency: 'CZK' },
  },
});

describe('Order staff entry', () => {
  it('finds the Order by number, buyer company, addresses, state and totals in its selling Legal Entity', () => {
    const entry = orderStaffIndexEntry({ legalEntityId, record, version: '1' });
    expect(entry.title).toBe('Objednávka kvx2025-0001');
    expect(entry.legalEntityId).toBe(legalEntityId);
    expect(entry.listAccess).toEqual({ recordKey: 'order:kvx2025-0001' });
    expect(entry.fields.orderId.map(({ value }) => value)).toEqual(['kvx2025-0001', 'order:kvx2025-0001']);
    expect(entry.fields.invoiceAddress?.value).toBe('Praha, Akros s.r.o.');
    expect(entry.fields.deliveryAddress?.value).toBe('Brno, Křenová 12');
    expect(entry.fields.total?.value).toBe('1210 CZK (DPH 210 CZK)');
    expect(entry.fields.status?.value).toContain('committed');
  });
});
