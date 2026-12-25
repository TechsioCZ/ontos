import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect } from 'effect';

import { OrderCommitmentRejected } from '../../shared/domain/order-commitment.ts';

import {
  backfillOrderStaffIndexEntry,
  orderStaffIndexUnit,
  upsertOrderStaffIndexEntry,
} from '../search/order.staff-index.ts';
import type { OrderStaffIndexContradictoryGrants, OrderStaffIndexEntry } from '../search/order.staff-index.ts';
import { orderStaffRecordsOf } from './order-staff-records.ts';
import type { OrderStaffRow } from './order-staff-records.ts';

// Search exposes only the identity, storefront and approval state. Money and postal data stay in detail.
const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });

const STATUS_TEXT = {
  COMMITTED: 'Přijatá objednávka (committed)',
  COMPLETED: 'Přijatá objednávka (schválení spotřebováno)',
};

/** The staff entry of one committed Order. */
export const orderStaffIndexEntry = ({ legalEntityId, record, version }: OrderStaffRow): OrderStaffIndexEntry => ({
  fields: {
    number: shown(record.number),
    orderId: [shown(record.number), shown(record.orderRef.resourceId)],
    status: shown(STATUS_TEXT[record.status]),
    storefront: shown(record.storefrontId),
  },
  legalEntityId,
  listAccess: { recordKey: record.orderRef.resourceId },
  // The buyer's Counterparty names its Party in Party Registry's own staff entry, under that entry's own rules.
  related: { buyer: record.counterpartyRef?.resourceId },
  resourceId: record.orderRef.resourceId,
  title: `Objednávka ${record.number}`,
  version,
});

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new OrderCommitmentRejected({
      code: 'order_commitment_unavailable',
      reason: 'The Order could not be written to staff search',
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** A refused staff write fails the Order change: the Order and its entry commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | OrderStaffIndexContradictoryGrants) =>
  Effect.logWarning('An Order staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(failure.pipe(unavailable, Effect.fail)),
  );

/**
 * Writes the staff entry of the Order `orderId` in the business transaction `transaction`, from the Order as that
 * transaction left it, so the entry changes in the commit that changes the Order.
 */
export const writeOrderStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  orderId: string,
): Effect.Effect<void, OrderCommitmentRejected, CoreSearchStaffWriters> =>
  orderStaffRecordsOf(transaction)
    .byId(orderId)
    .pipe(
      Effect.mapError(unavailable),
      Effect.flatMap((rows) =>
        rows.length === 1
          ? Effect.forEach(
              rows,
              (row) =>
                withStaffWriterOf(transaction, upsertOrderStaffIndexEntry(orderStaffIndexEntry(row), scope)).pipe(
                  Effect.catchTags({
                    CoreSearchProjectionInvalid: refused,
                    CoreSearchProjectionUnavailable: refused,
                    CoreSearchStaffNotProvisioned: refused,
                    OrderStaffIndexContradictoryGrants: refused,
                  }),
                ),
              { concurrency: 1, discard: true },
            )
          : Effect.fail(unavailable()),
      ),
    );

/** Orders backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** The first build of the Order staff unit: every company's committed Orders, read in that company's session. */
export const OrderStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: OrderStaffRow, rebuildEpoch, scope) =>
    backfillOrderStaffIndexEntry(orderStaffIndexEntry(row), rebuildEpoch, scope),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: (transaction, afterId, limit) => orderStaffRecordsOf(transaction).page(afterId, limit),
  resourceId: (row) => row.record.orderRef.resourceId,
  unit: orderStaffIndexUnit,
});
