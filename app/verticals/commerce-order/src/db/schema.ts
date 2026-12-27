import { orderCancellations } from './order-cancellations.ts';
import { tenantLegalEntityRlsPolicies } from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import {
  bigint,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { Schema } from 'effect';
import type { AnyPgColumn, PgTableExtraConfigValue } from 'drizzle-orm/pg-core';

import type { CommittedOrderSchema } from '../../shared/domain/order-commitment.ts';

export const COMMERCE_ORDER_SCHEMA_NAME = 'commerce_order';
export const commerceOrderSchema = pgSchema(COMMERCE_ORDER_SCHEMA_NAME);
/** Pre-authentication ingress replay identity; never stores credentials or trusted business scope. */
export const gatewayAssertionRedemptions = commerceOrderSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('order_gateway_assertion_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('order_gateway_assertion_redemptions_expiry_idx').on(table.expiresAt),
  ],
);

const scopeColumns = () => ({
  legalEntityId: uuid('legal_entity_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
});

/** One namespace for the public review ref and Cart's canonical submission ref.
 * Only the canonical row holds the frozen intent and serializes closure with first preparation. */
export const orderSubmissions = commerceOrderSchema.table.withRLS(
  'order_submissions',
  {
    ...scopeColumns(),
    cartId: text('cart_id'),
    intent: jsonb('intent').$type<Schema.Json>(),
    receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
    receivedBy: text('received_by').notNull(),
    reference: text('reference').notNull(),
    stoppedBy: text('stopped_by'),
    submissionId: text('submission_id').notNull(),
  },
  (table) => [
    unique('order_submission_reference_uk').on(table.tenantId, table.legalEntityId, table.reference),
    unique('order_submission_cart_uk').on(table.tenantId, table.legalEntityId, table.cartId),
    check(
      'order_submission_shape_ck',
      sql`case when ${table.reference} = ${table.submissionId}
      then ${table.cartId} is not null and ${table.intent} is not null
      else ${table.cartId} is null and ${table.intent} is null and ${table.stoppedBy} is null end`,
    ),
    ...tenantLegalEntityRlsPolicies('order_submission', table.tenantId, table.legalEntityId),
  ],
);

/** The exact accepted snapshot is append-only; mutable attempts never rewrite it. */
export const acceptanceBundles = commerceOrderSchema.table.withRLS(
  'acceptance_bundles',
  {
    ...scopeColumns(),
    approvalRequestId: text('approval_request_id'),
    bundleHash: text('bundle_hash').notNull(),
    bundleId: text('bundle_id').notNull(),
    buyerPrincipalId: uuid('buyer_principal_id'),
    snapshot: jsonb('snapshot').$type<Schema.Json>().notNull(),
  },
  (table) => [
    check(
      'order_bundle_path_ck',
      sql`case when ${table.snapshot}->>'bundleVersion' = 'order-acceptance-bundle.v2' then ${table.approvalRequestId} is null and ${table.snapshot}#>>'{purchase,submissionId}' is not null and ${table.snapshot}#>>'{purchase,buyer,principalId}' is not distinct from ${table.buyerPrincipalId}::text else ${table.approvalRequestId} is not null and ${table.buyerPrincipalId} is not null end`,
    ),
    unique('order_bundles_scope_id_uk').on(table.tenantId, table.legalEntityId, table.bundleId),
    unique('order_bundles_binding_uk').on(table.tenantId, table.legalEntityId, table.bundleId, table.bundleHash),
    check('order_bundles_hash_ck', sql`${table.bundleHash} ~ '^[a-f0-9]{64}$'`),
    ...tenantLegalEntityRlsPolicies('order_bundles', table.tenantId, table.legalEntityId),
  ],
);

// Drizzle evaluates these FK callbacks after both tables have been constructed.
// Keep the mutually referring definitions in one binding with an explicitly typed lookup.
const commitmentTables = {
  commitmentAttempts: commerceOrderSchema.table.withRLS(
    'commitment_attempts',
    {
      ...scopeColumns(),
      attemptId: text('attempt_id').notNull(),
      bundleHash: text('bundle_hash').notNull(),
      bundleId: text('bundle_id').notNull(),
      buyerPrincipalId: uuid('buyer_principal_id'),
      commitmentCorrelationId: text('commitment_correlation_id').notNull(),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
      orderId: text('order_id'),
      revision: integer('revision').notNull(),
      status: text('status').$type<'READY' | 'PRECOMMIT_FAILED' | 'CANCELLED' | 'COMMITTED'>().notNull(),
      submissionId: text('submission_id'),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    },
    (table): PgTableExtraConfigValue[] => [
      check(
        'order_attempt_path_ck',
        sql`case when ${table.submissionId} is null then ${table.buyerPrincipalId} is not null else ${table.submissionId} = ${table.commitmentCorrelationId} end`,
      ),
      uniqueIndex('order_attempt_submission_uk')
        .on(table.tenantId, table.legalEntityId, table.submissionId)
        .where(sql`${table.status} <> 'CANCELLED'`),
      unique('order_attempts_scope_id_uk').on(table.tenantId, table.legalEntityId, table.attemptId),
      uniqueIndex('order_attempts_correlation_uk')
        .on(table.tenantId, table.legalEntityId, table.buyerPrincipalId, table.commitmentCorrelationId)
        .where(sql`${table.submissionId} is null`),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId, table.bundleId, table.bundleHash],
        foreignColumns: [
          acceptanceBundles.tenantId,
          acceptanceBundles.legalEntityId,
          acceptanceBundles.bundleId,
          acceptanceBundles.bundleHash,
        ],
        name: 'order_attempts_bundle_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId, table.orderId],
        foreignColumns: commitmentTables.orderIdentityColumns(),
        name: 'order_attempts_order_fk',
      }).onDelete('restrict'),
      check('order_attempts_revision_ck', sql`${table.revision} > 0`),
      check('order_attempts_state_ck', sql`${table.status} in ('READY', 'PRECOMMIT_FAILED', 'CANCELLED', 'COMMITTED')`),
      check('order_attempts_order_ck', sql`(${table.status} = 'COMMITTED') = (${table.orderId} is not null)`),
      ...tenantLegalEntityRlsPolicies('order_attempts', table.tenantId, table.legalEntityId),
    ],
  ),
  /** One approval can create only one Order, including concurrent commits of different Attempts. */
  committedOrders: commerceOrderSchema.table.withRLS(
    'committed_orders',
    {
      ...scopeColumns(),
      approvalRequestId: text('approval_request_id'),
      attemptId: text('attempt_id').notNull(),
      submissionId: text('submission_id'),
      /** The snapshot's `committedAt`, as a column so that exports can filter and order on an index. */
      committedAt: timestamp('committed_at', { withTimezone: true }).notNull(),
      orderId: text('order_id').notNull(),
      orderNumber: text('order_number').notNull(),
      snapshot: jsonb('snapshot')
        .$type<
          Readonly<Record<string, Schema.Json>> & {
            readonly acceptedAt: typeof CommittedOrderSchema.fields.acceptedAt.Encoded;
          }
        >()
        .notNull(),
    },
    (table): PgTableExtraConfigValue[] => [
      check(
        'order_commit_path_ck',
        sql`case when ${table.submissionId} is null then ${table.approvalRequestId} is not null else ${table.approvalRequestId} is null and ${table.submissionId} is not distinct from ${table.snapshot}#>>'{binding,submissionId}' end`,
      ),
      unique('order_orders_submission_uk').on(table.tenantId, table.legalEntityId, table.submissionId),
      unique('order_orders_scope_id_uk').on(table.tenantId, table.legalEntityId, table.orderId),
      unique('order_orders_attempt_uk').on(table.tenantId, table.legalEntityId, table.attemptId),
      unique('order_orders_approval_request_uk').on(table.tenantId, table.legalEntityId, table.approvalRequestId),
      unique('order_orders_number_uk').on(table.tenantId, table.legalEntityId, table.orderNumber),
      index('order_orders_commit_time_idx').on(
        table.tenantId,
        table.legalEntityId,
        table.committedAt,
        table.orderNumber,
      ),
      check('order_orders_number_ck', sql`${table.orderNumber} ~ '^[0-9]{10}$'`),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId, table.attemptId],
        foreignColumns: [
          commitmentTables.commitmentAttempts.tenantId,
          commitmentTables.commitmentAttempts.legalEntityId,
          commitmentTables.commitmentAttempts.attemptId,
        ],
        name: 'order_orders_attempt_fk',
      }).onDelete('restrict'),
      ...tenantLegalEntityRlsPolicies('order_orders', table.tenantId, table.legalEntityId),
    ],
  ),
  orderIdentityColumns: (): [AnyPgColumn, AnyPgColumn, AnyPgColumn] => [
    commitmentTables.committedOrders.tenantId,
    commitmentTables.committedOrders.legalEntityId,
    commitmentTables.committedOrders.orderId,
  ],
};
export const { commitmentAttempts, committedOrders } = commitmentTables;

/** The last order number each selling Legal Entity gave out. Gaps are allowed; numbers never repeat. */
export const orderNumberSequences = commerceOrderSchema.table.withRLS(
  'order_number_sequences',
  {
    ...scopeColumns(),
    lastValue: bigint('last_value', { mode: 'number' }).notNull(),
  },
  (table) => [
    unique('order_number_sequences_scope_uk').on(table.tenantId, table.legalEntityId),
    check('order_number_sequences_value_ck', sql`${table.lastValue} > 0`),
    ...tenantLegalEntityRlsPolicies('order_number_sequences', table.tenantId, table.legalEntityId),
  ],
);

/**
 * Invoices the ERP issued for a committed Order, stored as the ERP states them. The ERP stays the issuer: these are
 * not Billing Documents and have no lifecycle, so a later import of the same key overwrites the row.
 */
export const orderInvoices = commerceOrderSchema.table.withRLS(
  'order_invoices',
  {
    ...scopeColumns(),
    amount: numeric('amount').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    currencyCode: text('currency_code').notNull(),
    invoiceNumber: text('invoice_number').notNull(),
    issuedAt: date('issued_at', { mode: 'string' }).notNull(),
    orderNumber: text('order_number').notNull(),
    sourceIssuerId: text('source_issuer_id').notNull(),
    sourceRecordId: text('source_record_id').notNull(),
    sourceRecordNamespace: text('source_record_namespace').notNull(),
    sourceRouteScope: text('source_route_scope').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    unique('order_invoices_identity_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.orderNumber,
      table.invoiceNumber,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.orderNumber],
      foreignColumns: [committedOrders.tenantId, committedOrders.legalEntityId, committedOrders.orderNumber],
      name: 'order_invoices_order_fk',
    }).onDelete('restrict'),
    check('order_invoices_currency_ck', sql`${table.currencyCode} ~ '^[A-Z]{3}$'`),
    ...tenantLegalEntityRlsPolicies('order_invoices', table.tenantId, table.legalEntityId),
  ],
);

/** Created atomically with the Order. Recovery retries this exact CCC consumption intent. */
export const consumptionObligations = commerceOrderSchema.table.withRLS(
  'consumption_obligations',
  {
    ...scopeColumns(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    consumptionIntent: text('consumption_intent').notNull(),
    orderId: text('order_id').notNull(),
  },
  (table) => [
    unique('order_consumption_order_uk').on(table.tenantId, table.legalEntityId, table.orderId),
    unique('order_consumption_intent_uk').on(table.tenantId, table.legalEntityId, table.consumptionIntent),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.orderId],
      foreignColumns: [committedOrders.tenantId, committedOrders.legalEntityId, committedOrders.orderId],
      name: 'order_consumption_order_fk',
    }).onDelete('restrict'),
    ...tenantLegalEntityRlsPolicies('order_consumption', table.tenantId, table.legalEntityId),
  ],
);

export const commitmentHistory = commerceOrderSchema.table.withRLS(
  'commitment_history',
  {
    ...scopeColumns(),
    at: timestamp('at', { withTimezone: true }).notNull(),
    attemptId: text('attempt_id').notNull(),
    kind: text('kind')
      .$type<'PREPARED' | 'PRECOMMIT_FAILED' | 'CANCELLED' | 'COMMITTED' | 'APPROVAL_CONSUMED'>()
      .notNull(),
    operationId: text('operation_id').notNull(),
    proofResourceId: text('proof_resource_id'),
    revision: integer('revision').notNull(),
  },
  (table) => [
    unique('order_history_revision_uk').on(table.tenantId, table.legalEntityId, table.attemptId, table.revision),
    unique('order_history_operation_uk').on(table.tenantId, table.legalEntityId, table.attemptId, table.operationId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.attemptId],
      foreignColumns: [commitmentAttempts.tenantId, commitmentAttempts.legalEntityId, commitmentAttempts.attemptId],
      name: 'order_history_attempt_fk',
    }).onDelete('restrict'),
    check('order_history_revision_ck', sql`${table.revision} > 0`),
    check(
      'order_history_kind_ck',
      sql`${table.kind} in ('PREPARED','PRECOMMIT_FAILED','CANCELLED','COMMITTED','APPROVAL_CONSUMED')`,
    ),
    ...tenantLegalEntityRlsPolicies('order_history', table.tenantId, table.legalEntityId),
  ],
);

/** Durable pending handoff; immutable input and single-assignment completion are enforced natively. */
export const finalizationIntents = commerceOrderSchema.table.withRLS(
  'finalization_intents',
  {
    ...scopeColumns(),
    attemptId: text('attempt_id'),
    businessKey: text('business_key').notNull(),
    buyerPrincipalId: uuid('buyer_principal_id'),
    data: jsonb('data').$type<Schema.Json>().notNull(),
    inputHash: text('input_hash').notNull(),
    intentId: text('intent_id').notNull(),
    proofRef: text('proof_ref'),
    result: jsonb('result').$type<Schema.Json>(),
    stage: text('stage').$type<'PREPARE' | 'PROOF'>().notNull(),
    status: text('status').$type<'PENDING' | 'COMPLETE' | 'FAILED'>().notNull(),
  },
  (table) => [
    check(
      'order_finalization_subject_ck',
      sql`${table.buyerPrincipalId} is not null or (${table.stage} = 'PROOF' and ${table.data}->>'version' is not distinct from 'order-commitment-proof-set.v2')`,
    ),
    uniqueIndex('order_direct_proof_revision_uk')
      .on(table.tenantId, table.legalEntityId, table.attemptId, sql`(${table.data}->>'expectedRevision')`)
      .where(sql`${table.data}->>'version' = 'order-commitment-proof-set.v2'`),
    unique('order_finalization_scope_id_uk').on(table.tenantId, table.legalEntityId, table.intentId),
    unique('order_finalization_business_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.buyerPrincipalId,
      table.stage,
      table.businessKey,
    ),
    unique('order_finalization_proof_uk').on(table.tenantId, table.legalEntityId, table.proofRef),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.attemptId],
      foreignColumns: [commitmentAttempts.tenantId, commitmentAttempts.legalEntityId, commitmentAttempts.attemptId],
      name: 'order_finalization_attempt_fk',
    }).onDelete('restrict'),
    check(
      'order_finalization_stage_ck',
      sql`${table.stage} in ('PREPARE','PROOF') and (${table.stage} = 'PROOF') = (${table.attemptId} is not null)`,
    ),
    check(
      'order_finalization_result_ck',
      sql`${table.status} in ('PENDING','COMPLETE','FAILED') and (${table.status} <> 'PENDING') = (${table.result} is not null) and (${table.proofRef} is not null) = (${table.stage} = 'PROOF' and ${table.status} = 'COMPLETE')`,
    ),
    check('order_finalization_hash_ck', sql`${table.inputHash} ~ '^[a-f0-9]{64}$'`),
    ...tenantLegalEntityRlsPolicies('order_finalization', table.tenantId, table.legalEntityId),
  ],
);

export const COMMERCE_ORDER_TABLES = [
  gatewayAssertionRedemptions,
  finalizationIntents,
  acceptanceBundles,
  commitmentAttempts,
  committedOrders,
  consumptionObligations,
  commitmentHistory,
  orderNumberSequences,
  orderCancellations,
  orderInvoices,
  orderSubmissions,
] as const;
export const COMMERCE_ORDER_TABLE_INVENTORY = [
  'gateway_assertion_redemptions',
  'finalization_intents',
  'acceptance_bundles',
  'commitment_attempts',
  'committed_orders',
  'consumption_obligations',
  'commitment_history',
  'order_number_sequences',
  'order_cancellations',
  'order_invoices',
  'order_submissions',
] as const;
export const commerceOrderRelations = defineRelations({
  acceptanceBundles,
  commitmentAttempts,
  commitmentHistory,
  committedOrders,
  consumptionObligations,
  finalizationIntents,
  gatewayAssertionRedemptions,
  orderCancellations,
  orderInvoices,
  orderNumberSequences,
  orderSubmissions,
});
export { orderCancellations } from './order-cancellations.ts';
