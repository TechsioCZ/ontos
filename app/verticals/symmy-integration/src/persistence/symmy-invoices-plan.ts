import { Effect, Schema } from 'effect';
import type { Option } from 'effect';

import { symmyInvoiceRowKey } from '../../shared/domain/symmy-invoices.ts';
import type { SymmyInvoiceRows } from '../../shared/domain/symmy-invoices.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { uuidFromDigest } from './derived-identity.ts';

export const orderInvoiceImportOperation = {
  entrypointKey: 'commerce.order.import-order-invoices',
  moduleId: 'commerce.order',
  schemaVersion: '1',
} as const;

/** The longest record id Commerce Order stores. */
const MAX_INVOICE_RECORD_LENGTH = 200;

export interface SymmyInvoicesPlanInput<Failure> {
  /** A stable hex digest. Replays of one Idempotency-Key must reproduce every derived identity. */
  readonly digest: (value: string) => Effect.Effect<string, Failure>;
  readonly idempotencyKey: string;
  /** The logical source route the invoices are recorded under. */
  readonly routeScope: string;
  readonly rows: SymmyInvoiceRows;
  readonly template: SymmyFixtureExecutionPlan;
}

const invoiceRecordId = <Failure>(
  row: SymmyInvoiceRows[number],
  digest: SymmyInvoicesPlanInput<Failure>['digest'],
): Effect.Effect<string, Failure> => {
  const named = `invoice:${symmyInvoiceRowKey(row)}`;
  return named.length <= MAX_INVOICE_RECORD_LENGTH && named === named.trim()
    ? Effect.succeed(named)
    : digest(named).pipe(Effect.map((hash) => `symmy-invoice:${hash}`));
};

/**
 * One item per submitted invoice, in request order, each with its own import. Order answers a row of an order number
 * no committed Order has by itself, so nothing is read before the admission.
 */
export const buildSymmyInvoicesPlan = Effect.fn('SymmyInvoicesPlan.build')(function* buildSymmyInvoicesPlan<Failure>(
  input: SymmyInvoicesPlanInput<Failure>,
): Effect.fn.Return<Option.Option<SymmyFixtureExecutionPlan>, Failure> {
  const { digest, idempotencyKey, routeScope, rows, template } = input;
  const [{ source }] = template.items;
  const items = yield* Effect.forEach(
    rows,
    Effect.fn('SymmyInvoicesPlan.row')(function* planRow(row, index) {
      const [sourceRecordId, occurrence] = yield* Effect.all(
        [invoiceRecordId(row, digest), digest(`invoice\u0000${idempotencyKey}\u0000${index}`)],
        { concurrency: 2 },
      );
      return {
        effects: [
          {
            effectKey: 'order-invoice',
            intent: {
              _tag: 'OrderInvoiceImport',
              payload: {
                invoices: [
                  {
                    ...row,
                    source: {
                      issuerId: source.issuerId,
                      recordId: sourceRecordId,
                      recordNamespace: source.sourceNamespace,
                      routeScope,
                    },
                  },
                ],
              },
            },
            operation: orderInvoiceImportOperation,
          },
        ],
        itemKey: `invoice-${index}`,
        source: {
          entityKind: source.entityKind,
          issuerId: source.issuerId,
          sourceNamespace: source.sourceNamespace,
          sourceRecordId,
        },
        sourceOccurrenceId: uuidFromDigest(occurrence),
      };
    }),
    { concurrency: 1 },
  );
  return Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items });
});
