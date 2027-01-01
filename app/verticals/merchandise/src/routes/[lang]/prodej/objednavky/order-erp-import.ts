import { paymentAllowsErpExport } from '../../../../../shared/domain/erp-export-payment.ts';
import { ERP_IMPORT_OVERDUE_AFTER } from '../../../../../shared/domain/erp-import-overdue.ts';
import { DateTime, Duration, Schema } from 'effect';
import {
  OrderErpImportedSchema,
  OrderErpRejectedSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import type { ErpImportRejectedLine } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { Order, OrderTotals, RecordsView, StaffOrder } from '../../../../../shared/apis/records.ts';

/** The list's ERP filter: what the integrator reported, as the records view reads it. */
export type OrderErpImportFilter = NonNullable<RecordsView['orderErpImport']>;

/** The ERP filter values in the order the list offers them. */
export const orderErpImportFilters: readonly OrderErpImportFilter[] = ['WAITING', 'OVERDUE', 'REJECTED', 'IMPORTED'];

/** The company's ERP integrator reports order imports: only then does an unreported order wait for the ERP. */
export const erpReportingOf = (records: Pick<OrderTotals, 'erpReportedOrderCount'> | undefined): boolean =>
  (records?.erpReportedOrderCount ?? 0) > 0;

/** Never sent to the ERP: an allowlist is configured and does not name the order's company (guests included). */
export const orderNotApprovedForErp = (order: Pick<StaffOrder, 'erpExportBlocked' | 'erpImport' | 'status'>): boolean =>
  order.erpExportBlocked === true &&
  order.status !== 'CANCELLED' &&
  !Schema.is(OrderErpImportedSchema)(order.erpImport);

/**
 * Before the integrator reports at all, OntOS knows nothing either way. A cancelled order is never exported. The
 * server's WAITING filter reads the same rule.
 */
export const orderWaitsForErp = (
  order: Pick<StaffOrder, 'erpExportBlocked' | 'erpImport' | 'payment' | 'shipping' | 'status'>,
  erpReporting: boolean,
): boolean =>
  erpReporting &&
  order.erpExportBlocked !== true &&
  order.erpImport === undefined &&
  order.status !== 'CANCELLED' &&
  order.shipping?.fromMinor === undefined &&
  paymentAllowsErpExport(order.payment);

/** The lines the ERP refused in its last report; none unless that report was a refusal that named lines. */
export const refusedLinesOf = (order: Pick<Order, 'erpImport'>): readonly ErpImportRejectedLine[] =>
  Schema.is(OrderErpRejectedSchema)(order.erpImport) ? (order.erpImport.lines ?? []) : [];

/** The refusal of the order line with this sku, when the ERP refused that line. */
export const refusalOfSku = (
  refused: readonly ErpImportRejectedLine[],
  sku: string | undefined,
): ErpImportRejectedLine | undefined => (sku === undefined ? undefined : refused.find((line) => line.sku === sku));

type ErpWaitClock = Pick<Order, 'createdAt' | 'payment'>;

export const erpWaitSince = (order: ErpWaitClock): DateTime.Utc =>
  order.payment?.method === 'ONLINE_GATEWAY' ? (order.payment.updatedAt ?? order.createdAt) : order.createdAt;

/** A card order starts waiting only at payment confirmation. */
export const erpWaitAge = (order: ErpWaitClock, now: DateTime.Utc): Duration.Duration =>
  Duration.millis(Math.max(0, DateTime.toEpochMillis(now) - DateTime.toEpochMillis(erpWaitSince(order))));

/** A waiting order is overdue once it has waited longer than the integrator's pulls should take. */
export const orderErpOverdue = (
  order: Pick<StaffOrder, 'createdAt' | 'erpExportBlocked' | 'erpImport' | 'payment' | 'shipping' | 'status'>,
  erpReporting: boolean,
  now: DateTime.Utc,
): boolean =>
  orderWaitsForErp(order, erpReporting) && Duration.isGreaterThan(erpWaitAge(order, now), ERP_IMPORT_OVERDUE_AFTER);

/** A wait as staff read it: "45 min", "2 h 15 min", "3 d 4 h". */
export const erpWaitAgeText = (age: Duration.Duration): string => {
  const minutes = Math.floor(Duration.toMillis(age) / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days > 0) {
    return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  }
  if (hours > 0) {
    return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
  }
  return `${rest} min`;
};
