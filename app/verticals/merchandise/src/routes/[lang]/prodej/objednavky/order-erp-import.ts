import type { Order, RecordsResponse } from '../../../../../shared/apis/records.ts';

/** The company's ERP integrator reports order imports: only then does an unreported order wait for the ERP. */
export const erpReportingOf = (records: Pick<RecordsResponse, 'erpReportedOrderCount'> | undefined): boolean =>
  (records?.erpReportedOrderCount ?? 0) > 0;

/** Before the integrator reports at all, OntOS knows nothing either way. A cancelled order is never exported. */
export const orderWaitsForErp = (order: Pick<Order, 'erpImport' | 'status'>, erpReporting: boolean): boolean =>
  erpReporting && order.erpImport === undefined && order.status !== 'CANCELLED';
