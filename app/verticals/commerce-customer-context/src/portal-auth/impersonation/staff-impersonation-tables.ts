import { sql } from 'drizzle-orm';
import { boolean, check, index, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

const staffImpersonationSchema = pgSchema('commerce_auth');

/**
 * One row per started impersonation: which staff member acts as which customer account, why, and how it ended. The
 * portal session it opens is named by `sessionId`; the row outlives that session, so it stays the audit record.
 */
export const staffImpersonation = staffImpersonationSchema.table(
  'staff_impersonation',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    customerName: text('customer_name').notNull(),
    customerPrincipalId: uuid('customer_principal_id').notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    handoffDigest: text('handoff_digest').notNull(),
    handoffExpiresAt: timestamp('handoff_expires_at', { withTimezone: true }).notNull(),
    impersonationId: uuid('impersonation_id').primaryKey(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    providerSubjectId: text('provider_subject_id').notNull(),
    reason: text('reason').notNull(),
    /** The portal session this impersonation opens; no session exists under it before the code is redeemed. */
    sessionId: text('session_id').notNull(),
    staffName: text('staff_name').notNull(),
    staffPrincipalId: uuid('staff_principal_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    tenantId: uuid('tenant_id').notNull(),
    testOrders: boolean('test_orders').notNull(),
  },
  (table) => [
    uniqueIndex('commerce_auth_staff_impersonation_handoff_uk').on(table.handoffDigest),
    uniqueIndex('commerce_auth_staff_impersonation_session_uk').on(table.sessionId),
    index('commerce_auth_staff_impersonation_company_started_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.startedAt,
    ),
    check(
      'commerce_auth_staff_impersonation_end_ck',
      sql`(${table.endedAt} is null) = (${table.endReason} is null) and (${table.endReason} is null or ${table.endReason} in ('ENDED', 'EXPIRED'))`,
    ),
  ],
);
