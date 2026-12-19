import { INVOICE_NUMBER_PREFIX } from '../../verticals/finance-billing/shared/domain/invoice-totals.ts';
import { ORDER_NUMBER_PREFIX } from '../../verticals/merchandise/shared/domain/order-totals.ts';
import { invoices as plannedInvoices, orders as plannedOrders } from './sales-plan.mts';

/**
 * The document numbers the sales-demo seeds give the planned invoices and orders, so a record that only names an
 * invoice or an order (a task about it) can print the number people will see. The finance-billing seed numbers invoices
 * oldest issue first, the merchandise seed numbers orders in plan order; both read the same plan.
 */
export const plannedInvoiceNumber = new Map(
  plannedInvoices
    .toSorted((left, right) => right.issueDaysAgo - left.issueDaysAgo || left.key.localeCompare(right.key))
    .map((invoice, index) => [invoice.key, `${INVOICE_NUMBER_PREFIX}${String(index + 1).padStart(4, '0')}`] as const),
);

export const plannedOrderNumber = new Map(
  plannedOrders.map(
    (order, index) => [order.key, `${ORDER_NUMBER_PREFIX}${String(index + 1).padStart(4, '0')}`] as const,
  ),
);
