import { createHash } from 'node:crypto';

import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyInvoiceRowsSchema } from '../../shared/domain/symmy-invoices.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { buildSymmyInvoicesPlan, orderInvoiceImportOperation } from '../../src/persistence/symmy-invoices-plan.ts';

const digest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
const routeScope = '22222222-2222-4222-8222-222222222222';
const template = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
  items: [
    {
      effects: [{ effectKey: 'invoices', operation: orderInvoiceImportOperation }],
      itemKey: 'invoice',
      source: { entityKind: 'INVOICE', issuerId: 'erp', sourceNamespace: 'erp', sourceRecordId: 'enrollment' },
    },
  ],
});
const invoice = {
  amount: '-12.50',
  currencyCode: 'CZK',
  invoiceNumber: 'INV-1',
  issuedAt: '2026-01-31',
  orderNumber: '0000000001',
};
const rows = Schema.decodeUnknownSync(SymmyInvoiceRowsSchema)([
  invoice,
  { ...invoice, invoiceNumber: 'x'.repeat(200) },
]);
const build = (idempotencyKey: string) =>
  buildSymmyInvoicesPlan({ digest, idempotencyKey, routeScope, rows, template });

describe('Symmy invoices plan', () => {
  it.effect('plans one Order import per row, under the route source and a record id of its two numbers', () =>
    Effect.gen(function* plansInvoices() {
      const plan = Option.getOrThrow(yield* build('run-1'));
      expect(plan.items.map(({ itemKey }) => itemKey)).toEqual(['invoice-0', 'invoice-1']);
      const [first, second] = plan.items;
      expect(first.source.sourceRecordId).toBe('invoice:10:0000000001INV-1');
      expect(second?.source.sourceRecordId).toMatch(/^symmy-invoice:[0-9a-f]{64}$/u);
      expect(first.effects).toEqual([
        {
          effectKey: 'order-invoice',
          intent: {
            _tag: 'OrderInvoiceImport',
            payload: {
              invoices: [
                {
                  ...invoice,
                  source: {
                    issuerId: 'erp',
                    recordId: first.source.sourceRecordId,
                    recordNamespace: 'erp',
                    routeScope,
                  },
                },
              ],
            },
          },
          operation: orderInvoiceImportOperation,
        },
      ]);
    }),
  );

  it.effect('keeps the record of an invoice and gives a new key another occurrence', () =>
    Effect.gen(function* replaysInvoices() {
      const first = Option.getOrThrow(yield* build('run-1'));
      expect(Option.getOrThrow(yield* build('run-1'))).toEqual(first);
      const second = Option.getOrThrow(yield* build('run-2'));
      expect(second.items[0].source).toEqual(first.items[0].source);
      expect(second.items[0].sourceOccurrenceId).not.toBe(first.items[0].sourceOccurrenceId);
    }),
  );

  it('refuses a batch that states one invoice twice', () => {
    expect(Result.isFailure(Schema.decodeUnknownResult(SymmyInvoiceRowsSchema)([invoice, invoice]))).toBe(true);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(SymmyInvoiceRowsSchema)([invoice, { ...invoice, orderNumber: '0000000002' }]),
      ),
    ).toBe(true);
  });
});
