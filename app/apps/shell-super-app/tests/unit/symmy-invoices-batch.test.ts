import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyInvoicesBatchRequestSchema } from '../../api/symmy/invoices-batch-request-contract.ts';

const row = {
  amount: '1210.50',
  currencyCode: 'CZK',
  invoiceNumber: 'INV-1',
  issuedAt: '2026-01-31',
  orderNumber: '0000000001',
};
const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ ...row, invoiceNumber: `INV-${index}` }));
// The HTTP layer decodes with excess properties rejected; the schema must hold under the same options.
type Body = typeof Schema.Json.Type;
const decode = (body: Body) =>
  Schema.decodeUnknownResult(SymmyInvoicesBatchRequestSchema, { onExcessProperty: 'error' })(body);
const accepts = (body: Body) => Result.isSuccess(decode(body));

describe('Symmy invoices batch request', () => {
  it('accepts one row up to the shared batch limit', () => {
    expect(accepts({ invoices: [row] })).toBe(true);
    expect(accepts({ invoices: rows(SYMMY_BATCH_MAX_PLAN_ITEMS) })).toBe(true);
    expect(accepts({ invoices: rows(SYMMY_BATCH_MAX_PLAN_ITEMS + 1) })).toBe(false);
    expect(accepts({ invoices: [] })).toBe(false);
    expect(accepts({})).toBe(false);
  });

  it('keys a row by its order number and invoice number together', () => {
    expect(accepts({ invoices: [row, row] })).toBe(false);
    expect(accepts({ invoices: [row, { ...row, orderNumber: '0000000002' }] })).toBe(true);
    expect(accepts({ invoices: [row, { ...row, invoiceNumber: 'INV-2' }] })).toBe(true);
  });

  it('takes a credit note as a negative total', () => {
    expect(accepts({ invoices: [{ ...row, amount: '-1210.50' }] })).toBe(true);
  });

  it('rejects a row without any required field, an unknown field and what Order cannot store', () => {
    for (const key of Object.keys(row)) {
      const rest = Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));
      expect(accepts({ invoices: [rest] }), key).toBe(false);
    }
    for (const change of [
      { pdf: 'x' },
      { amount: 1 },
      { amount: '1,5' },
      { amount: '+1' },
      { amount: '01' },
      { amount: '1.1234567' },
      { currencyCode: 'ZZZ' },
      { issuedAt: '2026-02-30' },
      { issuedAt: '2026-01-31T00:00:00Z' },
      { invoiceNumber: ' INV-1' },
      { invoiceNumber: 'x'.repeat(201) },
      { orderNumber: '' },
      { orderNumber: 'a\nb' },
    ]) {
      expect(accepts({ invoices: [{ ...row, ...change }] }), Object.values(change)[0]?.toString()).toBe(false);
    }
  });
});
