import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, asc, eq, gt } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { OrderStaffRecordSchema } from '../../shared/domain/order-staff-record.ts';
import type { OrderStaffRecord } from '../../shared/domain/order-staff-record.ts';
import { OrderRefSchema } from '../../shared/resources/order.ts';
import { acceptanceBundles, commitmentAttempts, committedOrders, consumptionObligations } from '../db/schema.ts';

/*
 * The staff view of committed Orders: one Order with the facts its acceptance bundle froze (the buyer's counterparty,
 * the delivery and invoice addresses, the totals) and its state (committed, or completed once the purchase approval was
 * consumed). Every query runs in the caller's company session: the Order tables admit only the selected Legal Entity's
 * rows, so a staff member never reads another company's Order.
 */

/** One committed Order of a Legal Entity, as staff read and search it. */
export interface OrderStaffRow {
  readonly legalEntityId: string;
  readonly record: OrderStaffRecord;
  /** Grows with every change of the Order's staff facts: committed 1, completed 2. */
  readonly version: string;
}

const { fields } = OrderStaffRecordSchema;
const DestinationSchema = Schema.Struct({ address: fields.deliveryAddress });
/** The facts of one stored Order a staff member is shown: from its acceptance bundle and its commit. */
const StoredFactsSchema = Schema.Struct({
  bundle: Schema.Struct({
    proposal: Schema.Struct({
      deliveryDestination: DestinationSchema,
      identity: Schema.Struct({ counterpartyRef: fields.counterpartyRef }),
      invoiceRecipient: DestinationSchema,
      totals: fields.totals,
    }),
    storefrontId: fields.storefrontId,
  }),
  order: Schema.Struct({ committedAt: fields.committedAt }),
});

const ORDER_PREFIX = 'order:';

const columns = {
  bundle: acceptanceBundles.snapshot,
  completedAt: consumptionObligations.completedAt,
  legalEntityId: committedOrders.legalEntityId,
  order: committedOrders.snapshot,
  orderId: committedOrders.orderId,
  tenantId: committedOrders.tenantId,
};

interface StoredOrder {
  readonly bundle: unknown;
  readonly completedAt: Date | null;
  readonly legalEntityId: string;
  readonly order: unknown;
  readonly orderId: string;
  readonly tenantId: string;
}

const staffRow = Effect.fn('OrderStaffRecords.row')(function* staffRow(stored: StoredOrder) {
  const { bundle, order } = yield* Schema.decodeUnknownEffect(StoredFactsSchema)(stored);
  const orderRef = yield* Schema.decodeUnknownEffect(OrderRefSchema)({
    moduleId: 'commerce.order',
    resourceId: stored.orderId,
    resourceType: 'commerce.order.order',
    tenantId: stored.tenantId,
  });
  const completed = stored.completedAt !== null;
  const record: OrderStaffRecord = {
    committedAt: order.committedAt,
    counterpartyRef: bundle.proposal.identity.counterpartyRef,
    deliveryAddress: bundle.proposal.deliveryDestination.address,
    invoiceAddress: bundle.proposal.invoiceRecipient.address,
    number: stored.orderId.startsWith(ORDER_PREFIX) ? stored.orderId.slice(ORDER_PREFIX.length) : stored.orderId,
    orderRef,
    status: completed ? 'COMPLETED' : 'COMMITTED',
    storefrontId: bundle.storefrontId,
    totals: bundle.proposal.totals,
  };
  return { legalEntityId: stored.legalEntityId, record, version: completed ? '2' : '1' } satisfies OrderStaffRow;
});

const rows = (stored: readonly StoredOrder[]) => Effect.forEach(stored, (row) => staffRow(row), { concurrency: 1 });

/**
 * The staff view of the session company's committed Orders over one owner transaction: construction is private to a
 * Core-owned transaction, callers receive only these closed reads.
 */
export const orderStaffRecordsOf = (transaction: ScopedTransactionExecutor) => {
  const ordersWith = () =>
    transaction
      .select(columns)
      .from(committedOrders)
      .innerJoin(
        commitmentAttempts,
        and(
          eq(commitmentAttempts.tenantId, committedOrders.tenantId),
          eq(commitmentAttempts.legalEntityId, committedOrders.legalEntityId),
          eq(commitmentAttempts.attemptId, committedOrders.attemptId),
        ),
      )
      .innerJoin(
        acceptanceBundles,
        and(
          eq(acceptanceBundles.tenantId, commitmentAttempts.tenantId),
          eq(acceptanceBundles.legalEntityId, commitmentAttempts.legalEntityId),
          eq(acceptanceBundles.bundleId, commitmentAttempts.bundleId),
        ),
      )
      .leftJoin(
        consumptionObligations,
        and(
          eq(consumptionObligations.tenantId, committedOrders.tenantId),
          eq(consumptionObligations.legalEntityId, committedOrders.legalEntityId),
          eq(consumptionObligations.orderId, committedOrders.orderId),
        ),
      );
  return {
    /** The committed Order `orderId` of the session's company, if it has one. */
    byId: (orderId: string) =>
      ordersWith().where(eq(committedOrders.orderId, orderId)).limit(1).pipe(Effect.flatMap(rows)),
    /** One page of the session company's committed Orders after `afterOrderId`, in Order id order. */
    page: (afterOrderId: string | undefined, limit: number) =>
      ordersWith()
        .where(afterOrderId === undefined ? undefined : gt(committedOrders.orderId, afterOrderId))
        .orderBy(asc(committedOrders.orderId))
        .limit(limit)
        .pipe(Effect.flatMap(rows)),
  };
};
