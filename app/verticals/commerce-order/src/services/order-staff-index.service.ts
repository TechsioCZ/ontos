import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect } from 'effect';

import { OrderCommitmentRejected } from '../../shared/domain/order-commitment.ts';
import type { OrderStaffRecord } from '../../shared/domain/order-staff-record.ts';
import {
  backfillOrderStaffIndexEntry,
  orderStaffIndexUnit,
  upsertOrderStaffIndexEntry,
} from '../search/order.staff-index.ts';
import type { OrderStaffIndexContradictoryGrants, OrderStaffIndexEntry } from '../search/order.staff-index.ts';
import { orderStaffRecordsOf } from './order-staff-records.ts';
import type { OrderStaffRow } from './order-staff-records.ts';

/*
 * The Order unit (`commerce.order.order`) of the OntOS Search staff corpus. An Order is decided under its staff detail
 * read `commerce.order.order.read` in its selling Legal Entity, so an entry carries that Legal Entity and the Order id
 * as its record key. It shows what that read opens: the Order number (title and exact code, with the full Order id),
 * its state, total and storefront (secondary) and the postal invoice and delivery addresses the buyer accepted (body).
 * The Order is related to its buyer's Counterparty, which Party Registry names as an alias of its Party: staff who may
 * see the Party and its name find the Order by that name, renamed in the Party's own commit, and nothing else does.
 * The tax of the Order is part of its totals: Tax finalization has no text of its own and is found through its Order.
 * The commit writes the entry in its transaction, the approval consumption updates its state in its own; a first
 * build fills every company's committed Orders.
 */

/** Every indexed fact is shown by the Order read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });

const STATUS_TEXT = { COMMITTED: 'Přijatá objednávka (committed)', COMPLETED: 'Dokončená objednávka (completed)' };

const addressText = (address: Readonly<Record<string, string>>) =>
  Object.values(address)
    .flatMap((value) => (value.trim() === '' ? [] : [value.trim()]))
    .join(', ');

const money = ({ amount, currency }: OrderStaffRecord['totals']['total']) => `${amount} ${currency}`;

/** The staff entry of one committed Order. */
export const orderStaffIndexEntry = ({ legalEntityId, record, version }: OrderStaffRow): OrderStaffIndexEntry => ({
  fields: {
    deliveryAddress: shown(addressText(record.deliveryAddress)),
    invoiceAddress: shown(addressText(record.invoiceAddress)),
    number: shown(record.number),
    orderId: [shown(record.number), shown(record.orderRef.resourceId)],
    status: shown(STATUS_TEXT[record.status]),
    storefront: shown(record.storefrontId),
    total: shown(`${money(record.totals.total)} (DPH ${money(record.totals.tax)})`),
  },
  legalEntityId,
  listAccess: { recordKey: record.orderRef.resourceId },
  // The buyer's Counterparty names its Party in Party Registry's own staff entry, under that entry's own rules.
  related: { buyer: record.counterpartyRef.resourceId },
  resourceId: record.orderRef.resourceId,
  title: `Objednávka ${record.number}`,
  version,
});

const unavailable = (cause: unknown) =>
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
        Effect.forEach(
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
        ),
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
