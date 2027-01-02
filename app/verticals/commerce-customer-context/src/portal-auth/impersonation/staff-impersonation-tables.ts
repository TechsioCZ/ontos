import { sql } from 'drizzle-orm';
import { boolean, check, index, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/** Why a staff session is over: ended by the staff member, its time, or something its right rested on is gone. */
export const STAFF_IMPERSONATION_END_REASONS = [
  'ENDED',
  'EXPIRED',
  'REVOKED',
  'STAFF_SESSION_ENDED',
  'STAFF_CREDENTIAL_CHANGED',
  'STAFF_DISABLED',
  'SWITCHED_OFF',
] as const;
export type StaffImpersonationEndReason = (typeof STAFF_IMPERSONATION_END_REASONS)[number];

const endReasonList = sql.raw(STAFF_IMPERSONATION_END_REASONS.map((reason) => `'${reason}'`).join(', '));

const staffImpersonationSchema = pgSchema('commerce_auth');

/**
 * One row per started impersonation: which staff member acts as which customer account, why, and how it ended. The
 * portal session it opens is named by `sessionId`; the row outlives that session, so it stays the audit record.
 */
export const staffImpersonation = staffImpersonationSchema.table(
  'staff_impersonation',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    /** Set once the start is on record with Core; a code that is not armed opens nothing. */
    armedAt: timestamp('armed_at', { withTimezone: true }),
    customerName: text('customer_name').notNull(),
    customerPrincipalId: uuid('customer_principal_id').notNull(),
    /** Digest of the staff browser's device cookie, as Core's own evidence holds it. */
    deviceId: text('device_id'),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    handoffDigest: text('handoff_digest').notNull(),
    handoffExpiresAt: timestamp('handoff_expires_at', { withTimezone: true }).notNull(),
    impersonationId: uuid('impersonation_id').primaryKey(),
    ip: text('ip'),
    legalEntityId: uuid('legal_entity_id').notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    providerSubjectId: text('provider_subject_id').notNull(),
    reason: text('reason').notNull(),
    /** The portal session this impersonation opens; no session exists under it before the code is redeemed. */
    sessionId: text('session_id').notNull(),
    staffName: text('staff_name').notNull(),
    staffPrincipalId: uuid('staff_principal_id').notNull(),
    /** The staff sign-in the code was made in (`better-auth-session:<id>`); the session lives only as long as it. */
    staffSessionRef: text('staff_session_ref'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    /** The one shop the code and the session work in. A row without it, or without the staff session, opens nothing. */
    storefrontAppId: text('storefront_app_id'),
    tenantId: uuid('tenant_id').notNull(),
    testOrders: boolean('test_orders').notNull(),
    userAgent: text('user_agent'),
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
      sql`(${table.endedAt} is null) = (${table.endReason} is null) and (${table.endReason} is null or ${table.endReason} in (${endReasonList}))`,
    ),
  ],
);
