import { tenantLegalEntityRlsPolicies } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { check, numeric, pgSchema, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

export const orderCancellations = pgSchema('commerce_order').table.withRLS(
  'order_cancellations',
  {
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }).defaultNow().notNull(),
    dispatchRevision: text('dispatch_revision').notNull(),
    invocationId: text('invocation_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    lineId: text('line_id').notNull(),
    orderId: text('order_id').notNull(),
    previouslyCancelled: numeric('previously_cancelled').notNull(),
    principalId: uuid('principal_id').notNull(),
    quantity: numeric('quantity').notNull(),
    reason: text('reason').notNull(),
    shipped: numeric('shipped').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    unit: text('unit').notNull(),
  },
  (table) => [
    unique('order_cancellations_invocation_uk').on(table.tenantId, table.legalEntityId, table.invocationId),
    unique('order_cancellations_balance_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.orderId,
      table.lineId,
      table.previouslyCancelled,
    ),
    check(
      'order_cancellations_quantity_ck',
      sql`${table.quantity} > 0 and ${table.shipped} >= 0 and ${table.previouslyCancelled} >= 0`,
    ),
    ...tenantLegalEntityRlsPolicies('order_cancellations', table.tenantId, table.legalEntityId),
  ],
);
