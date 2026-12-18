import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  answerSymmyInvoicesBatch,
  SymmyInvoicesBatchResponseSchema,
} from '../../api/symmy/invoices-batch-public-contract.ts';
import { SymmyInvoicesBatchRequestSchema } from '../../api/symmy/invoices-batch-request-contract.ts';

const row = {
  amount: '1210.50',
  currencyCode: 'CZK',
  invoiceNumber: 'INV-1',
  issuedAt: '2026-01-31',
  orderNumber: 'ORDER-1',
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
    expect(accepts({ invoices: [row, { ...row, orderNumber: 'ORDER-2' }] })).toBe(true);
    expect(accepts({ invoices: [row, { ...row, invoiceNumber: 'INV-2' }] })).toBe(true);
  });

  it('takes a credit note as a negative total', () => {
    expect(accepts({ invoices: [{ ...row, amount: '-1210.50' }] })).toBe(true);
  });

  it('rejects a row without any required field, an unknown field and unchecked values', () => {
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
      { currencyCode: 'ZZZ' },
      { issuedAt: '2026-02-30' },
      { issuedAt: '2026-01-31T00:00:00Z' },
      { invoiceNumber: ' INV-1' },
      { orderNumber: '' },
    ]) {
      expect(accepts({ invoices: [{ ...row, ...change }] }), Object.values(change)[0]?.toString()).toBe(false);
    }
  });
});

describe('Symmy invoices batch answer', () => {
  const request = Schema.decodeUnknownSync(SymmyInvoicesBatchRequestSchema)({
    invoices: [{ ...row, invoiceNumber: 'INV-2' }, row],
  });

  it('accepts nothing and keys every result by its row in request order', () => {
    const body = answerSymmyInvoicesBatch(request);
    expect(body.items.map(({ invoiceNumber }) => invoiceNumber)).toEqual(['INV-2', 'INV-1']);
    for (const item of body.items) {
      expect(item.outcome).toBe('not_accepted');
      expect(item.effects).toEqual([{ owner: 'commerce.order', reason: 'owner_not_activated', status: 'unsupported' }]);
    }
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(SymmyInvoicesBatchResponseSchema, { onExcessProperty: 'error' })(body),
      ),
    ).toBe(true);
  });

  it('gives the same row the same item id and another row another one', () => {
    const [second, first] = answerSymmyInvoicesBatch(request).items;
    expect(answerSymmyInvoicesBatch(request).items[0]?.itemId).toBe(second?.itemId);
    expect(first?.itemId).not.toBe(second?.itemId);
  });
});
