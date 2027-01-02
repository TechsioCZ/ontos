import { index, pgSchema, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * The audit trail lives in the Commerce realm's own schema. The handle is declared here rather than
 * imported from the Better Auth table module so the dependency runs one way: the provider table
 * module owns the adapter inventory and names this table in it, and this module names no other.
 */
const commercePortalAuthAuditSchema = pgSchema('commerce_auth');

/**
 * Commerce-owned authentication audit evidence. It lives beside the realm it describes, not in
 * Core: these are provider/session facts, and a refused sign-in has no tenant to attribute.
 * The column list is the containment boundary — there is no column a secret could occupy.
 */
export const portalAuthAuditEvent = commercePortalAuthAuditSchema.table(
  'portal_auth_audit_event',
  {
    /**
     * The staff member behind a staff impersonation session, read from the realm's own impersonation record by the
     * insert itself: every row such a session writes names both the customer (`providerSubjectId`) and the staff member.
     */
    actingStaffPrincipalId: uuid('acting_staff_principal_id'),
    /*
     * What only a row of a staff member acting as a customer states, a refusal included: for whom, in which shop and
     * company, from which staff sign-in, why, and the client as the request described it.
     */
    /**
     * The correlation of the request a staff member's operation came in. Core keeps the same one with the owner's change
     * (`core.action_invocations.correlation_id`), so the two records are of one act and name both people between them.
     */
    correlationId: text('correlation_id'),
    customerPrincipalId: uuid('customer_principal_id'),
    deviceId: text('device_id'),
    ip: text('ip'),
    legalEntityId: uuid('legal_entity_id'),
    reason: text('reason'),
    refusalCode: text('refusal_code'),
    staffSessionRef: text('staff_session_ref'),
    storefrontAppId: text('storefront_app_id'),
    tenantId: uuid('tenant_id'),
    userAgent: text('user_agent'),
    /** The Core Action invocation a storefront write's rows follow (its authorization row in Core's audit). */
    actionInvocationId: uuid('action_invocation_id'),
    auditEventId: uuid('audit_event_id').defaultRandom().primaryKey(),
    /**
     * Ties a pre-mutation intent row to the completion row for the same attempt — a recovery
     * ledger token digest, or the keyed digest of a sign-in attempt's client key. A digest only:
     * no token, address or credential can occupy this column.
     */
    correlationDigest: text('correlation_digest'),
    eventType: text('event_type').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    operation: text('operation'),
    outcome: text('outcome').notNull(),
    /** The provider's opaque subject id; never an address, a display name or a token. */
    providerSubjectId: text('provider_subject_id'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
    schemaVersion: smallint('schema_version').notNull(),
    /** The published opaque session reference, which is already the caller-visible identifier. */
    sessionRef: text('session_ref'),
    /** HMAC digest of the attempted address under the deployment secret; never the address. */
    subjectDigest: text('subject_digest'),
  },
  (table) => [
    index('commerce_auth_audit_event_occurred_at_idx').on(table.occurredAt),
    index('commerce_auth_audit_event_type_occurred_at_idx').on(table.eventType, table.occurredAt),
    index('commerce_auth_audit_event_subject_digest_idx').on(table.subjectDigest),
    index('commerce_auth_audit_event_provider_subject_id_idx').on(table.providerSubjectId),
    index('commerce_auth_audit_event_correlation_id_idx').on(table.correlationId),
    index('commerce_auth_audit_event_correlation_digest_idx').on(table.correlationDigest),
    index('commerce_auth_audit_event_action_invocation_id_idx').on(table.actionInvocationId),
    index('commerce_auth_audit_event_session_ref_idx').on(table.sessionRef),
  ],
);
