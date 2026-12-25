import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, asc, eq, gt } from 'drizzle-orm';
import { orderCancellations as changes } from '../db/order-cancellations.ts';
import { OrderCommitmentRejected } from '../../shared/domain/order-commitment.ts';
import { BigDecimal as Decimal, Effect, Schema } from 'effect';

import { LegacyOrderLineSchema, OrderStaffRecordSchema } from '../../shared/domain/order-staff-record.ts';
import type { OrderStaffRecord } from '../../shared/domain/order-staff-record.ts';
import { directOrderFacts } from './accepted-order-facts.ts';
import { acceptedRows, acceptedOrderOf } from './accepted-order-read.ts';
import type { StoredAcceptedOrder } from './accepted-order-read.ts';
import { CancelUnshippedPayloadSchema } from '../../shared/actions/cancel-unshipped.ts';
import type { ReadDispatch } from './order-cancellation.service.ts';
import { matchesDispatch, quantityText } from './order-cancellation.service.ts';
import { committedOrders } from '../db/schema.ts';

/** One committed Order of a Legal Entity, as staff read and search it. */
export interface OrderStaffRow {
  readonly legalEntityId: string;
  readonly record: OrderStaffRecord;
  /** Grows with every change of the Order's staff facts: committed 3, approval consumed 4 (versions 1 and 2 indexed the id as number). */
  readonly version: string;
}

const { fields } = OrderStaffRecordSchema;
const destination = Schema.Struct({ address: fields.invoiceAddress });
const LegacyFactsSchema = Schema.Struct({
  proposal: Schema.Struct({
    deliveryDestination: destination,
    identity: Schema.Struct({ counterpartyRef: Schema.requiredKey(fields.counterpartyRef) }),
    invoiceRecipient: destination,
    lines: Schema.NonEmptyArray(LegacyOrderLineSchema),
    purchaseValue: Schema.Struct({ monetaryAmount: fields.purchaseValue }),
    totals: Schema.Struct({ subtotal: fields.purchaseValue, tax: fields.purchaseValue, total: fields.purchaseValue }),
  }),
  storefrontId: fields.storefrontId,
});
const legacyFacts = ({ bundle }: StoredAcceptedOrder) =>
  Schema.decodeUnknownEffect(LegacyFactsSchema)(bundle).pipe(
    Effect.map(({ proposal, storefrontId }) => ({
      ...proposal.identity,
      deliveryAddress: proposal.deliveryDestination.address,
      invoiceAddress: proposal.invoiceRecipient.address,
      lines: proposal.lines,
      purchaseValue: proposal.purchaseValue.monetaryAmount,
      storefrontId,
      totals: proposal.totals,
    })),
  );

interface StoredOrder extends StoredAcceptedOrder {
  readonly completedAt: Date | null;
}

export const staffRow = Effect.fn('OrderStaffRecords.row')(function* staffRow(stored: StoredOrder) {
  const accepted = yield* acceptedOrderOf(stored);
  const legacy = accepted.bundleVersion === 'order-acceptance-bundle.v1';
  const completed = legacy && stored.completedAt !== null;
  const facts = legacy ? yield* legacyFacts(stored) : yield* directOrderFacts(accepted.bundle);
  const record = yield* Schema.decodeUnknownEffect(Schema.toType(OrderStaffRecordSchema))({
    ...facts,
    acceptedAt: accepted.acceptedAt,
    bundleVersion: accepted.bundleVersion,
    committedAt: accepted.committedAt,
    number: accepted.orderNumber,
    orderRef: accepted.orderRef,
    status: completed ? 'COMPLETED' : 'COMMITTED',
  });
  return { legalEntityId: stored.legalEntityId, record, version: completed ? '4' : '3' } satisfies OrderStaffRow;
});

const rows = (stored: readonly StoredOrder[]) => Effect.forEach(stored, (row) => staffRow(row), { concurrency: 1 });

/**
 * The staff view of the session company's committed Orders over one owner transaction: construction is private to a
 * Core-owned transaction, callers receive only these closed reads.
 */
export const orderStaffRecordsOf = (transaction: ScopedTransactionExecutor) => ({
  /** The committed Order `orderId` of the session's company, if it has one. */
  byId: (orderId: string) =>
    acceptedRows(transaction).where(eq(committedOrders.orderId, orderId)).limit(1).pipe(Effect.flatMap(rows)),
  /** One page of the session company's committed Orders after `afterOrderId`, in Order id order. */
  page: (afterOrderId: string | undefined, limit: number) =>
    acceptedRows(transaction)
      .where(afterOrderId === undefined ? undefined : gt(committedOrders.orderId, afterOrderId))
      .orderBy(asc(committedOrders.orderId))
      .limit(limit)
      .pipe(Effect.flatMap(rows)),
});

const invalid = () =>
  new OrderCommitmentRejected({
    code: 'order_commitment_unavailable',
    reason: 'Order line balance is unavailable',
  });
// Keep mutable dispatch evidence out of the accepted snapshot and the search index.
export const orderDetailRows = Effect.fn('OrderStaffRecords.detail')(function* detail(
  transaction: ScopedTransactionExecutor,
  orderId: string,
  lineId?: string,
  readDispatch?: ReadDispatch,
) {
  const [row] = yield* orderStaffRecordsOf(transaction).byId(orderId);
  if (row === undefined) {
    return [];
  }
  const selected = row.record.lines.filter((line) => lineId === undefined || line.lineId === lineId);
  if (selected.length === 0) {
    return [];
  }
  const history =
    row.record.bundleVersion === 'order-acceptance-bundle.v2'
      ? yield* transaction
          .select({
            dispatchRevision: changes.dispatchRevision,
            lineId: changes.lineId,
            previouslyCancelled: changes.previouslyCancelled,
            quantity: changes.quantity,
            shipped: changes.shipped,
            unit: changes.unit,
          })
          .from(changes)
          .where(
            and(
              eq(changes.orderId, orderId),
              eq(changes.tenantId, row.record.orderRef.tenantId),
              eq(changes.legalEntityId, row.legalEntityId),
              lineId === undefined ? undefined : eq(changes.lineId, lineId),
            ),
          )
          .orderBy(asc(changes.lineId), asc(changes.previouslyCancelled))
      : [];
  const latest = new Map(history.map((change) => [change.lineId, change]));
  const lines = yield* Effect.forEach(
    selected,
    Effect.fn('OrderStaffRecords.balance')(function* balance(line: OrderStaffRecord['lines'][number]) {
      if (!('unit' in line)) {
        return line;
      }
      const change = latest.get(line.lineId);
      if (change !== undefined && change.unit !== line.unit) {
        return yield* invalid();
      }
      const total =
        change === undefined
          ? Decimal.make(0n, 0)
          : Decimal.sum(
              Decimal.fromStringUnsafe(change.previouslyCancelled),
              Decimal.fromStringUnsafe(change.quantity),
            );
      const cancelled = quantityText(total);
      const uncancelled = Decimal.subtract(Decimal.fromStringUnsafe(line.quantity), total);
      const quantities = ({ dispatchRevision, shipped }: { dispatchRevision: string; shipped: string }) => {
        const remaining = Decimal.subtract(uncancelled, Decimal.fromStringUnsafe(shipped));
        return Decimal.isNegative(remaining)
          ? undefined
          : { cancelled, dispatchRevision, remaining: quantityText(remaining), shipped };
      };
      const lastCancellation = change === undefined ? undefined : quantities(change);
      if (change !== undefined && lastCancellation === undefined) {
        return yield* invalid();
      }
      const target = {
        legalEntityId: row.legalEntityId,
        lineId: line.lineId,
        orderId: yield* Schema.decodeUnknownEffect(CancelUnshippedPayloadSchema.fields.orderId)(orderId),
        tenantId: row.record.orderRef.tenantId,
      };
      const dispatch =
        readDispatch === undefined ? null : yield* readDispatch(target).pipe(Effect.orElseSucceed(() => null));
      const current =
        dispatch !== null && matchesDispatch(dispatch, target, line.unit) ? quantities(dispatch) : undefined;
      return {
        ...line,
        ...(lastCancellation && { lastCancellation }),
        cancellationBalance: current === undefined ? { cancelled, status: 'UNKNOWN' } : { status: 'KNOWN', ...current },
      };
    }),
    { concurrency: 1 },
  );
  const record = yield* Schema.decodeUnknownEffect(Schema.toType(OrderStaffRecordSchema))({ ...row.record, lines });
  return [{ ...row, record }];
});

/** A current owner decision for this exact historical line, supplied by the
 * downstream authorization boundary, never by the request or the Order detail API. */
interface LineGrant {
  readonly allowed: boolean;
  readonly legalEntityId: string;
  readonly lineId: string;
  readonly orderId: string;
  readonly principalId: string;
  readonly tenantId: string;
}

export const readGrantedOrderLine = Effect.fn('Order.readGrantedLine')(function* readGrantedLine(
  transaction: ScopedTransactionExecutor,
  caller: OperationalScope,
  orderId: string,
  lineId: string | undefined,
  grant: LineGrant | undefined,
  readDispatch?: ReadDispatch,
) {
  const { scope } = transaction;
  if (
    lineId === undefined ||
    lineId.length === 0 ||
    caller.tenantId !== scope.tenantId ||
    caller.legalEntityId !== scope.legalEntityId ||
    grant?.allowed !== true ||
    grant.tenantId !== scope.tenantId ||
    grant.legalEntityId !== scope.legalEntityId ||
    grant.principalId !== caller.principalId ||
    grant.orderId !== orderId ||
    grant.lineId !== lineId
  ) {
    return null;
  }
  const [row] = yield* orderDetailRows(transaction, orderId, lineId, readDispatch);
  const lines = row?.record.lines;
  return lines?.length === 1 && lines[0].lineId === lineId ? lines[0] : null;
});
