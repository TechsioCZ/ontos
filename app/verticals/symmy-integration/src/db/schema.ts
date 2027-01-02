import { tenantRlsPolicies } from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  SymmyExecutionOutcome,
  SymmyFixtureExecutionPlan,
  SymmyPinnedEffect,
  SymmyPinnedJobPlan,
  SymmyOwnerCall,
  SymmyOwnerReceipt,
} from '../../shared/domain/symmy-job-execution.ts';
import { Schema } from 'effect';
import type { SymmyPartRefusal } from '@app/shared-contracts/symmy';
import type { SymmyKeptVariantSalesTerms } from '../../shared/domain/symmy-product-batch.ts';
import { SymmyJobLifecyclePolicyRefSchema } from '../../shared/domain/symmy-job-notification.ts';
import { symmyJobPrivacyExecutions } from './symmy-job-privacy-schema.ts';

import { defineSymmyJobLifecycleTables } from './symmy-job-lifecycle-schema.ts';

export { symmyJobPrivacyExecutions } from './symmy-job-privacy-schema.ts';
const SyncRetentionReceiptSchema = Schema.Struct({
  authorityReceiptRef: Schema.String,
  authorityRevision: Schema.String,
  policyId: SymmyJobLifecyclePolicyRefSchema.fields.policyId,
  purgedAt: Schema.DateTimeUtcFromString,
  revision: Schema.String,
});
export const SYMMY_INTEGRATION_SCHEMA_NAME = 'symmy_integration';
export const SYMMY_INTEGRATION_TABLES = [
  'executor_workload_grants',
  'gateway_assertion_redemptions',
  'import_jobs',
  'job_effects',
  'job_notifications',
  'job_retention_tombstones',
  'job_routes',
  'media_assets',
  'membership_source_orders',
  'privacy_measure_executions',
  'route_enrollment_records',
  'route_price_read_sources',
  'route_retention_policies',
  'shop_copies',
  'sync_admission_attempts',
  'sync_admissions',
  'variant_company_terms',
  'variant_sales_terms',
] as const;

export const symmyIntegrationSchema = pgSchema(SYMMY_INTEGRATION_SCHEMA_NAME);

/**
 * The change tokens of every route row (`advance_route_change_token`). It never cycles and only the migration's role
 * may use it, so no token is handed out twice: not to two states of one route, nor to a route deleted and enrolled
 * again. Its largest value is the largest the integer column holds.
 */
export const symmyRouteChangeTokens = symmyIntegrationSchema.sequence('job_route_change_tokens', {
  maxValue: '2147483647',
});

// Assertion redemption happens before a Tenant scope can be trusted.
export const gatewayAssertionRedemptions = symmyIntegrationSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('symmy_gateway_assertion_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('symmy_gateway_assertion_redemptions_expiry_idx').on(table.expiresAt),
    check('symmy_gateway_assertion_redemptions_audience_ck', sql`${table.audience} = 'symmy-integration'`),
  ],
);

const durableRoutes = [
  'adminCustomerExport',
  'adminCustomers',
  'adminOrders',
  'adminProducts',
  'adminRegions',
  'categoriesBatch',
  'customerGroupsBatch',
  'inventoryStockBatch',
  'invoicesBatch',
  'priceListCustomersBatch',
  'priceLists',
  'customerGroupCustomersBatch',
  'customersBatch',
  'priceListPricesBatch',
  'priceListsBatchUpsert',
  'productsBatch',
  'assortmentRulesFixtureBatch',
  'sellerVatDeclarationsFixtureBatch',
] as const;
export type SymmyDurableRouteKey = (typeof durableRoutes)[number];

/**
 * The enrolled routes. A tenant administrator enrolls, replaces and deactivates them through
 * `integration.symmy.manage-symmy-routes` under the runtime role, which writes only its own Tenant's rows (RLS); the
 * change-token and execution-gate triggers run for every writer.
 */
export const symmyJobRoutes = symmyIntegrationSchema.table.withRLS(
  'job_routes',
  {
    active: boolean('active').notNull(),
    /**
     * Replaced with every change of the row by a token of `symmyRouteChangeTokens`, which never hands one out twice
     * (`advance_route_change_token`): an operator replaces or deactivates the route at the token it read.
     */
    changeToken: integer('change_token').default(0).notNull(),
    fixtureIds: text('fixture_ids').array().notNull(),
    fixturePlan: jsonb('fixture_plan').$type<SymmyFixtureExecutionPlan>(),
    legalEntityId: uuid('legal_entity_id'),
    lifecyclePolicy: jsonb('lifecycle_policy').$type<{
      readonly notificationRequested?: boolean;
      readonly policyId: string;
      readonly revision: string;
    }>(),
    mappingVersion: text('mapping_version').notNull(),
    principalId: uuid('principal_id').notNull(),
    routeCode: text('route_code'),
    routeId: uuid('route_id').defaultRandom().primaryKey(),
    routeKey: text('route_key', { enum: durableRoutes }).notNull(),
    routeRevision: text('route_revision').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('symmy_job_routes_tenant_route_uq').on(table.tenantId, table.routeId),
    uniqueIndex('symmy_job_routes_active_tenant_uq')
      .on(table.tenantId, table.principalId, table.routeKey)
      .where(sql`${table.active} and ${table.legalEntityId} is null and ${table.routeCode} is null`),
    uniqueIndex('symmy_job_routes_active_company_uq')
      .on(table.tenantId, table.principalId, table.legalEntityId, table.routeKey)
      .where(sql`${table.active} and ${table.legalEntityId} is not null and ${table.routeCode} is null`),
    uniqueIndex('symmy_job_routes_active_tenant_code_uq')
      .on(table.tenantId, table.principalId, table.routeKey, table.routeCode)
      .where(sql`${table.active} and ${table.legalEntityId} is null and ${table.routeCode} is not null`),
    uniqueIndex('symmy_job_routes_active_company_code_uq')
      .on(table.tenantId, table.principalId, table.legalEntityId, table.routeKey, table.routeCode)
      .where(sql`${table.active} and ${table.legalEntityId} is not null and ${table.routeCode} is not null`),
    check(
      'symmy_job_routes_selector_ck',
      sql`(
        ${table.routeKey} = 'customerGroupCustomersBatch'
        and ${table.routeCode} is not null and char_length(${table.routeCode}) between 1 and 300
      ) or (
        ${table.routeKey} in ('categoriesBatch', 'customersBatch', 'priceListsBatchUpsert', 'productsBatch', 'customerGroupsBatch', 'inventoryStockBatch', 'priceListCustomersBatch', 'invoicesBatch', 'adminCustomers', 'adminOrders', 'adminProducts', 'adminRegions', 'priceLists', 'assortmentRulesFixtureBatch', 'sellerVatDeclarationsFixtureBatch') and ${table.routeCode} is null
      ) or (
        ${table.routeKey} = 'adminCustomerExport'
        and ${table.routeCode} is null and ${table.legalEntityId} is not null
      ) or (
        ${table.routeKey} = 'priceListPricesBatch'
        and (${table.routeCode} is null or (not ${table.active} and char_length(${table.routeCode}) between 1 and 300))
      )`,
    ),
    check(
      'symmy_job_routes_fixture_ids_ck',
      sql`cardinality(${table.fixtureIds}) between 1 and 32 and array_position(${table.fixtureIds}, null) is null`,
    ),
    // Historical inactive enrollments remain readable; active routes cannot enroll per-SKU Positions.
    check(
      'symmy_job_routes_inventory_source_ck',
      sql`(not ${table.active} or ${table.fixturePlan} is null or (
        not (${table.fixturePlan} ? 'stockScope')
        and (${table.routeKey} <> 'inventoryStockBatch' or ${table.fixturePlan} ? 'inventorySource')
        and (not (${table.fixturePlan} ? 'inventorySource') or (
          ${table.routeKey} in ('productsBatch', 'inventoryStockBatch')
          and jsonb_typeof(${table.fixturePlan} -> 'inventorySource') = 'object'
          and ${table.fixturePlan} #>> '{inventorySource,policyRef,tenantId}' = ${table.tenantId}::text
          and ${table.fixturePlan} #>> '{inventorySource,issuer,backendId}' = ${table.fixturePlan} ->> 'inventoryBackendId'
        ))
      )) is true`,
    ),
    // Only the routes that write prices enroll the grant refs of a price assertion, and then with both of its parts.
    check(
      'symmy_job_routes_price_source_ck',
      sql`${table.fixturePlan} is null or not (${table.fixturePlan} ? 'priceSource') or (
        ${table.routeKey} in ('priceListsBatchUpsert', 'priceListPricesBatch', 'productsBatch')
        and jsonb_typeof(${table.fixturePlan} -> 'priceSource' -> 'mapping') = 'object'
        and jsonb_typeof(${table.fixturePlan} -> 'priceSource' -> 'sourceAuthority') = 'object'
      )`,
    ),
    check(
      'symmy_job_routes_versions_ck',
      sql`char_length(${table.routeRevision}) between 1 and 80 and char_length(${table.mappingVersion}) between 1 and 80`,
    ),
    ...tenantRlsPolicies('symmy_job_routes_tenant', table.tenantId),
  ],
);

/**
 * Who enrolled, replaced or deactivated a route, and why: one append-only record per change, written by the operator
 * command in the transaction of the change, with the revision and change token the route had before and after it.
 * `stated_operator_ref` and `reason` are what the operator states, unauthenticated; `database_session_user` is the
 * database login that wrote the change, which the record trigger stamps. The runtime role holds no privilege on it.
 */
export const symmyRouteEnrollmentRecords = symmyIntegrationSchema.table.withRLS(
  'route_enrollment_records',
  {
    change: text('change', { enum: ['enroll', 'replace', 'deactivate'] }).notNull(),
    changeToken: integer('change_token').notNull(),
    databaseSessionUser: text('database_session_user')
      .default(sql`session_user`)
      .notNull(),
    legalEntityId: uuid('legal_entity_id'),
    previousChangeToken: integer('previous_change_token'),
    previousRevision: text('previous_revision'),
    reason: text('reason').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
    recordId: uuid('record_id').defaultRandom().primaryKey(),
    routeId: uuid('route_id').notNull(),
    routeKey: text('route_key', { enum: durableRoutes }).notNull(),
    routeRevision: text('route_revision').notNull(),
    statedOperatorRef: text('stated_operator_ref').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    index('symmy_route_enrollment_records_route_idx').on(table.tenantId, table.routeId, table.recordedAt),
    check(
      'symmy_route_enrollment_records_change_ck',
      sql`${table.change} in ('enroll', 'replace', 'deactivate')
        and (${table.change} = 'enroll') = (${table.previousRevision} is null)
        and (${table.change} = 'enroll') = (${table.previousChangeToken} is null)
        and (${table.previousChangeToken} is null or ${table.changeToken} <> ${table.previousChangeToken})
        and ${table.changeToken} >= 1
        and (${table.change} <> 'deactivate' or ${table.previousRevision} = ${table.routeRevision})`,
    ),
    check(
      'symmy_route_enrollment_records_text_ck',
      sql`char_length(${table.statedOperatorRef}) between 1 and 200 and char_length(${table.reason}) between 1 and 500
        and char_length(${table.routeRevision}) between 1 and 80
        and (${table.previousRevision} is null or char_length(${table.previousRevision}) between 1 and 80)`,
    ),
    ...tenantRlsPolicies('symmy_route_enrollment_records_tenant', table.tenantId),
  ],
);

/**
 * The retention of the work a write route admits, one row per lifecycle policy revision a route pins
 * (`job_routes.lifecycle_policy`). The admission requires exactly one row matching the route's pinned policy; the
 * retention Action erases the intents of the route's work once `retention_ms` has elapsed. Rows are never changed: a new
 * retention is a new revision, pinned by a replacement of the route.
 */
export const symmyRouteRetentionPolicies = symmyIntegrationSchema.table.withRLS(
  'route_retention_policies',
  {
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    governanceLegalEntityId: uuid('governance_legal_entity_id').notNull(),
    policyId: text('policy_id').notNull(),
    retentionMs: bigint('retention_ms', { mode: 'number' }).notNull(),
    revision: text('revision').notNull(),
    /** The standing AKROS demo membership family policy (`SYMMY_DEMO_MEMBERSHIP_RETENTION`); null for every route policy. */
    routeFamily: text('route_family', { enum: ['DEMO_GROUP_MEMBERSHIP'] }),
    routeId: uuid('route_id').notNull(),
    targetLegalEntityId: uuid('target_legal_entity_id'),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('symmy_route_retention_policies_uq').on(table.tenantId, table.routeId, table.policyId, table.revision),
    foreignKey({
      columns: [table.tenantId, table.routeId],
      foreignColumns: [symmyJobRoutes.tenantId, symmyJobRoutes.routeId],
      name: 'symmy_route_retention_policies_route_fk',
    }).onDelete('restrict'),
    check(
      'symmy_route_retention_policies_values_ck',
      sql`${table.retentionMs} between 1 and 315576000000
        and char_length(${table.policyId}) between 1 and 120 and char_length(${table.revision}) between 1 and 120
        and (${table.routeFamily} is null or ${table.routeFamily} = 'DEMO_GROUP_MEMBERSHIP')
        and (${table.targetLegalEntityId} is null or ${table.targetLegalEntityId} = ${table.governanceLegalEntityId})`,
    ),
    ...tenantRlsPolicies('symmy_route_retention_policies_tenant', table.tenantId),
  ],
);

/**
 * The price source system a `priceLists` read route pages a list's prices from, and through which the Shell reads the
 * current price of a REVISE. Without a row both answer 422 projection_not_configured.
 */
export const symmyRoutePriceReadSources = symmyIntegrationSchema.table.withRLS(
  'route_price_read_sources',
  {
    ownerModuleId: text('owner_module_id').notNull(),
    routeId: uuid('route_id').notNull(),
    sourceSystemRef: text('source_system_ref').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('symmy_route_price_read_sources_route_uq').on(table.tenantId, table.routeId),
    foreignKey({
      columns: [table.tenantId, table.routeId],
      foreignColumns: [symmyJobRoutes.tenantId, symmyJobRoutes.routeId],
      name: 'symmy_route_price_read_sources_route_fk',
    }).onDelete('restrict'),
    check(
      'symmy_route_price_read_sources_values_ck',
      sql`char_length(${table.ownerModuleId}) between 1 and 120 and char_length(${table.sourceSystemRef}) between 1 and 200`,
    ),
    ...tenantRlsPolicies('symmy_route_price_read_sources_tenant', table.tenantId),
  ],
);

/**
 * The sales terms the ERP states for one Catalog Variant through `products/batch` (see SymmyVariantSalesTermsSchema),
 * merged term by term: a term a later admission states replaces the kept one (`null` included), a term it leaves out
 * stays. Written with the admission of the products job that states them, and read by the Shell's copy into the shop,
 * which owns the order rules these terms set. `jobId` is the admission that last stated any of them.
 */
export const symmyVariantCompanyTerms = symmyIntegrationSchema.table.withRLS(
  'variant_company_terms',
  {
    jobId: uuid('job_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    principalId: uuid('principal_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    terms: jsonb('terms').$type<SymmyKeptVariantSalesTerms>().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    variantId: uuid('variant_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.principalId, table.variantId],
      name: 'symmy_variant_company_terms_pk',
    }),
    check('symmy_variant_company_terms_terms_ck', sql`jsonb_typeof(${table.terms}) = 'object'`),
    ...tenantRlsPolicies('symmy_variant_company_terms_tenant', table.tenantId),
  ],
);

/**
 * The same without the company and the integration. Only the release before `variant_company_terms` writes it; a trigger
 * brings what it still writes over. The table goes once that release no longer runs.
 */
export const symmyVariantSalesTerms = symmyIntegrationSchema.table.withRLS(
  'variant_sales_terms',
  {
    jobId: uuid('job_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    terms: jsonb('terms').$type<SymmyKeptVariantSalesTerms>().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    variantId: uuid('variant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.variantId], name: 'symmy_variant_sales_terms_pk' }),
    check('symmy_variant_sales_terms_terms_ck', sql`jsonb_typeof(${table.terms}) = 'object'`),
    ...tenantRlsPolicies('symmy_variant_sales_terms_tenant', table.tenantId),
  ],
);

/**
 * What `integration.symmy.manage-symmy-routes` wrote for the Tenant's Symmy executor (the one system Principal enrolled
 * for `integration.symmy.execute-symmy-job`) because an enabled route calls under an owner workload: a workload binding
 * no system Principal held, or the registration of the executor's binding for the company a route's calls run in. Only
 * these rows are withdrawn, once no active route of the Tenant calls under the workload (in that company); an
 * installer's binding or registration is never touched. Who granted or withdrew each, and why, is kept with it.
 */
export const symmyExecutorWorkloadGrants = symmyIntegrationSchema.table.withRLS(
  'executor_workload_grants',
  {
    executorPrincipalId: uuid('executor_principal_id').notNull(),
    grantedAt: timestamp('granted_at', { withTimezone: true }).defaultNow().notNull(),
    grantedByRef: text('granted_by_ref').notNull(),
    grantedReason: text('granted_reason').notNull(),
    /** The Core row written: the workload binding, or the company registration of `workloadBindingId`. */
    grantedRowId: uuid('granted_row_id').notNull(),
    kind: text('kind', { enum: ['binding', 'company_registration'] }).notNull(),
    legalEntityId: uuid('legal_entity_id'),
    tenantId: uuid('tenant_id').notNull(),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    withdrawnByRef: text('withdrawn_by_ref'),
    workloadBindingId: uuid('workload_binding_id').notNull(),
    workloadKey: text('workload_key').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.grantedRowId], name: 'symmy_executor_workload_grants_pk' }),
    check(
      'symmy_executor_workload_grants_values_ck',
      sql`char_length(${table.workloadKey}) between 1 and 200 and char_length(${table.grantedByRef}) between 1 and 200
        and char_length(${table.grantedReason}) between 1 and 500
        and ${table.kind} in ('binding', 'company_registration')
        and (${table.kind} = 'company_registration') = (${table.legalEntityId} is not null)
        and (${table.kind} = 'binding') = (${table.grantedRowId} = ${table.workloadBindingId})
        and (${table.withdrawnAt} is null) = (${table.withdrawnByRef} is null)`,
    ),
    ...tenantRlsPolicies('symmy_executor_workload_grants_tenant', table.tenantId),
  ],
);

/** An immutable admitted internal fixture. Execution requires a separate registered workload. */
export const symmyImportJobs = symmyIntegrationSchema.table.withRLS(
  'import_jobs',
  {
    admissionInvocationId: uuid('admission_invocation_id'),
    admittedAt: timestamp('admitted_at', { withTimezone: true }).defaultNow().notNull(),
    executionPlan: jsonb('execution_plan').$type<SymmyPinnedJobPlan>(),
    fixtureId: text('fixture_id').notNull(),
    idempotencyDigest: text('idempotency_digest').notNull(),
    intentDigest: text('intent_digest').notNull(),
    jobId: uuid('job_id').defaultRandom().primaryKey(),
    legalEntityId: uuid('legal_entity_id'),
    lifecyclePolicy: jsonb('lifecycle_policy').$type<{
      readonly notificationRequested?: boolean;
      readonly policyId: string;
      readonly revision: string;
    }>(),
    mappingVersion: text('mapping_version').notNull(),
    phase: text('phase', { enum: ['admitted'] }).notNull(),
    principalId: uuid('principal_id').notNull(),
    /**
     * Why this part of a cut request was refused while other parts were admitted: a status and a fixed code, never an
     * owner's text or a value of the request. Such a row pins no plan, runs nothing and stands for `refusedItems` rows.
     */
    refusal: jsonb('refusal').$type<SymmyPartRefusal>(),
    refusedItems: integer('refused_items'),
    /**
     * The caller's request this job is one part of. A request of any size is cut into jobs by OntOS; the job of part 0
     * is the one the caller polls, and its status is read from every part. Null for a request that is one job.
     * `requestBodyDigest` is the digest of the whole request body; null too for a part saved before the column was.
     */
    requestBodyDigest: text('request_body_digest'),
    requestDigest: text('request_digest'),
    requestPart: integer('request_part'),
    requestParts: integer('request_parts'),
    routeCode: text('route_code'),
    routeId: uuid('route_id').notNull(),
    routeKey: text('route_key', { enum: durableRoutes }).notNull(),
    routeRevision: text('route_revision').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    index('symmy_import_jobs_page_ix').on(table.tenantId, table.legalEntityId, table.admittedAt, table.jobId),
    unique('symmy_import_jobs_tenant_job_uq').on(table.tenantId, table.jobId),
    unique('symmy_import_jobs_admission_uq').on(table.tenantId, table.routeId, table.routeKey, table.idempotencyDigest),
    unique('symmy_import_jobs_request_part_uq').on(
      table.tenantId,
      table.routeId,
      table.routeKey,
      table.requestDigest,
      table.requestParts,
      table.requestPart,
    ),
    check(
      'symmy_import_jobs_request_part_ck',
      sql`(${table.requestDigest} is null and ${table.requestPart} is null and ${table.requestParts} is null)
        or (${table.requestDigest} is not null and ${table.requestPart} is not null and ${table.requestParts} is not null
          and ${table.requestDigest} ~ '^[0-9a-f]{64}$' and ${table.requestParts} >= 2
          and ${table.requestPart} between 0 and ${table.requestParts} - 1)`,
    ),
    check(
      'symmy_import_jobs_request_body_ck',
      sql`${table.requestBodyDigest} is null
        or (${table.requestDigest} is not null and ${table.requestBodyDigest} ~ '^[0-9a-f]{64}$')`,
    ),
    check(
      'symmy_import_jobs_refusal_ck',
      sql`(${table.refusal} is null and ${table.refusedItems} is null)
        or (${table.refusal} is not null and ${table.refusedItems} is not null and ${table.refusedItems} >= 1
          and ${table.requestPart} is not null and ${table.executionPlan} is null
          and jsonb_typeof(${table.refusal}) = 'object'
          and ${table.refusal} - array['reason', 'status'] = '{}'::jsonb
          and coalesce(${table.refusal}->>'status', '') in ('conflict', 'denied', 'invalid')
          and coalesce(${table.refusal}->>'reason', case when ${table.refusal}->>'status' = 'denied' then '' else 'none' end)
            ~ '^[A-Za-z_]{1,64}$')`,
    ),
    foreignKey({
      columns: [table.tenantId, table.routeId],
      foreignColumns: [symmyJobRoutes.tenantId, symmyJobRoutes.routeId],
      name: 'symmy_import_jobs_route_fk',
    }).onDelete('restrict'),
    check(
      'symmy_import_jobs_digests_ck',
      sql`${table.idempotencyDigest} ~ '^[0-9a-f]{64}$' and ${table.intentDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check('symmy_import_jobs_fixture_id_ck', sql`char_length(${table.fixtureId}) between 1 and 80`),
    check('symmy_import_jobs_phase_ck', sql`${table.phase} = 'admitted'`),
    ...tenantRlsPolicies('symmy_import_jobs_tenant', table.tenantId),
  ],
);

/** A synchronous operation receipt is not an import job and never enqueues a worker. */
export const symmySyncAdmissions = symmyIntegrationSchema.table.withRLS(
  'sync_admissions',
  {
    admissionId: uuid('admission_id').primaryKey(),
    admittedAt: timestamp('admitted_at', { withTimezone: true }).defaultNow().notNull(),
    executionPlan: jsonb('execution_plan').$type<SymmyPinnedJobPlan>().notNull(),
    idempotencyDigest: text('idempotency_digest').notNull(),
    intentDigest: text('intent_digest').notNull(),
    legalEntityId: uuid('legal_entity_id'),
    lifecyclePolicy: jsonb('lifecycle_policy').$type<{
      readonly notificationRequested?: boolean;
      readonly policyId: string;
      readonly revision: string;
    }>(),
    mappingVersion: text('mapping_version').notNull(),
    principalId: uuid('principal_id').notNull(),
    /** The caller's request this admission is one part of, as `import_jobs` names it; null for a whole request. */
    requestBodyDigest: text('request_body_digest'),
    requestDigest: text('request_digest'),
    requestPart: integer('request_part'),
    requestParts: integer('request_parts'),
    retentionReceipt: jsonb('retention_receipt').$type<typeof SyncRetentionReceiptSchema.Encoded>(),
    routeId: uuid('route_id').notNull(),
    routeKey: text('route_key', {
      enum: ['customerGroupsBatch', 'inventoryStockBatch', 'invoicesBatch', 'priceListCustomersBatch'],
    }).notNull(),
    routeRevision: text('route_revision').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('symmy_sync_admissions_request_uq').on(table.tenantId, table.routeId, table.idempotencyDigest),
    unique('symmy_sync_admissions_request_part_uq').on(
      table.tenantId,
      table.routeId,
      table.requestDigest,
      table.requestParts,
      table.requestPart,
    ),
    check(
      'symmy_sync_admissions_request_part_ck',
      sql`(${table.requestDigest} is null and ${table.requestPart} is null and ${table.requestParts} is null
          and ${table.requestBodyDigest} is null)
        or (${table.requestDigest} is not null and ${table.requestPart} is not null and ${table.requestParts} is not null
          and ${table.requestBodyDigest} is not null
          and ${table.requestDigest} ~ '^[0-9a-f]{64}$' and ${table.requestBodyDigest} ~ '^[0-9a-f]{64}$'
          and ${table.requestParts} >= 2 and ${table.requestPart} between 0 and ${table.requestParts} - 1)`,
    ),
    check(
      'symmy_sync_admissions_route_key_ck',
      sql`${table.routeKey} in ('customerGroupsBatch', 'inventoryStockBatch', 'invoicesBatch', 'priceListCustomersBatch')`,
    ),
    foreignKey({
      columns: [table.tenantId, table.routeId],
      foreignColumns: [symmyJobRoutes.tenantId, symmyJobRoutes.routeId],
      name: 'symmy_sync_admissions_route_fk',
    }).onDelete('restrict'),
    check(
      'symmy_sync_admissions_digest_ck',
      sql`${table.idempotencyDigest} ~ '^[0-9a-f]{64}$' and ${table.intentDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    unique('symmy_sync_admissions_tenant_admission_uq').on(table.tenantId, table.admissionId),
    ...tenantRlsPolicies('symmy_sync_admissions_tenant', table.tenantId),
  ],
);

/** Only exact scoped execution routines may transition an effect after admission. */
export const symmyJobEffects = symmyIntegrationSchema.table.withRLS(
  'job_effects',
  {
    claimToken: uuid('claim_token'),
    effect: jsonb('effect').$type<SymmyPinnedEffect>().notNull(),
    effectId: uuid('effect_id').primaryKey(),
    effectKey: text('effect_key').notNull(),
    itemId: uuid('item_id').notNull(),
    jobId: uuid('job_id').notNull(),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    outcome: jsonb('outcome').$type<SymmyExecutionOutcome>(),
    ownerAuthContextRef: text('owner_auth_context_ref'),
    /** The bulk owner call the pinned request belongs to; none for a request that is this effect's alone. */
    ownerCall: jsonb('owner_call').$type<SymmyOwnerCall>(),
    ownerExecutorPrincipalId: uuid('owner_executor_principal_id'),
    ownerInvocationId: uuid('owner_invocation_id'),
    ownerReceipt: jsonb('owner_receipt').$type<SymmyOwnerReceipt>(),
    ownerRequestHash: text('owner_request_hash'),
    resolvedEffect: jsonb('resolved_effect').$type<SymmyPinnedEffect>(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    state: text('state', { enum: ['planned', 'attempting', 'indeterminate', 'blocked', 'settled'] }).notNull(),
    tenantId: uuid('tenant_id').notNull(),
    version: integer('version').default(0).notNull(),
  },
  (table) => [
    unique('symmy_job_effects_tenant_effect_uq').on(table.tenantId, table.effectId),
    unique('symmy_job_effects_item_key_uq').on(table.tenantId, table.jobId, table.itemId, table.effectKey),
    index('symmy_job_effects_recent_ix')
      .on(table.tenantId, table.settledAt)
      .where(sql`${table.settledAt} is not null`),
    // Whether a job still has an unsettled effect is asked of every part of a request, on each poll and callback.
    index('symmy_job_effects_unsettled_ix')
      .on(table.tenantId, table.jobId)
      .where(sql`${table.state} <> 'settled'`),
    // Which jobs name one source record: asked before a job runs, so that an older one of the same record runs first.
    index('symmy_job_effects_record_ix').on(
      table.tenantId,
      sql`(${table.effect} #>> '{ref,occurrence,record,sourceRecordId}')`,
      table.jobId,
    ),
    foreignKey({
      columns: [table.tenantId, table.jobId],
      foreignColumns: [symmyImportJobs.tenantId, symmyImportJobs.jobId],
      name: 'symmy_job_effects_job_fk',
    }).onDelete('restrict'),
    check('symmy_job_effects_version_ck', sql`${table.version} >= 0`),
    check(
      'symmy_job_effects_state_ck',
      sql`${table.state} in ('planned', 'attempting', 'indeterminate', 'blocked', 'settled')`,
    ),
    check(
      'symmy_job_effects_ref_ck',
      sql`${table.effect}->>'itemId' = ${table.itemId}::text and ${table.effect}->>'effectKey' = ${table.effectKey} and ${table.effect} #>> '{ref,effectId}' = ${table.effectId}::text`,
    ),
    check(
      'symmy_job_effects_lease_ck',
      sql`(${table.state} = 'attempting') = (${table.claimToken} is not null and ${table.leaseUntil} is not null)`,
    ),
    check(
      'symmy_job_effects_outcome_ck',
      sql`((${table.state} in ('settled', 'blocked')) = (${table.outcome} is not null))
        or (${table.state} = 'indeterminate' and ${table.outcome}->>'status' is not distinct from 'unavailable')`,
    ),
    check('symmy_job_effects_blocked_ck', sql`${table.state} <> 'blocked' or ${table.outcome}->>'status' = 'denied'`),
    ...tenantRlsPolicies('symmy_job_effects_tenant', table.tenantId),
  ],
);

/**
 * What the shop does not hold yet. A trigger writes one row in the transaction that settles an accepted effect of a
 * products import, and the row stays until a copy that read the owners after it reached the shop: an error, a restart or
 * a newer import cannot lose it. The plan of the job names the product, and `catalogProductId` once a copy read it in
 * Catalog; `codes` alone name one Catalog did not hold. A row without any of them asks for a copy of every product.
 * Two integrations of one company hold different products: each reads, copies and settles only its own rows, which
 * `principalId` names.
 */
export const symmyShopCopies = symmyIntegrationSchema.table.withRLS(
  'shop_copies',
  {
    /** The stock import that asked Inventory for the item, and when it last did: the shop waits for its answer. */
    admissionId: uuid('admission_id'),
    askedAt: timestamp('asked_at', { withTimezone: true }),
    /** The stock step that asked Inventory: one row a step in each company whose shop shows the stock. */
    askedEffectId: uuid('asked_effect_id'),
    /**
     * The one request of a product the shop has not answered for, kept from before it is sent: while the product says the
     * same it is sent as the same request, with the times Pricing said its prices then. Each time it is kept the row gets
     * a new id, by which its answer is known.
     */
    attemptDigest: text('attempt_digest'),
    attemptId: text('attempt_id'),
    attemptObservedAt: jsonb('attempt_observed_at').$type<Readonly<Record<string, string>>>(),
    /** The Catalog product, as a change in Pricing and every copy that read it name it. */
    catalogProductId: uuid('catalog_product_id'),
    /** No change waits for it: the product is only checked, behind every change and little at a time. */
    checkOnly: boolean('check_only').default(false).notNull(),
    codes: text('codes').array(),
    copyId: uuid('copy_id').defaultRandom().primaryKey(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    /** The import step the row stands for, from before its owner is asked: one row a step, whatever becomes of it. */
    effectId: uuid('effect_id'),
    itemId: uuid('item_id'),
    jobId: uuid('job_id'),
    legalEntityId: uuid('legal_entity_id').notNull(),
    /** How many variant prices the row stands for. */
    prices: integer('prices').default(0).notNull(),
    /** The integration whose products route copies the row. */
    principalId: uuid('principal_id').notNull(),
    reason: text('reason'),
    retryAt: timestamp('retry_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    /**
     * `sent` is no copy that is due: it only keeps the request of a product while the shop has not answered it.
     * Left without a word, the product is due by it again at `retry_at`. `answered` is what stays of it for a day: a run that read the owners before `created_at` knows less than that request said.
     */
    state: text('state', { enum: ['due', 'failed', 'differs', 'sent', 'answered'] })
      .default('due')
      .notNull(),
    tenantId: uuid('tenant_id').notNull(),
    tries: integer('tries').default(0).notNull(),
  },
  (table) => [
    index('symmy_shop_copies_due_ix').on(
      table.tenantId,
      table.legalEntityId,
      table.principalId,
      table.state,
      table.retryAt,
    ),
    index('symmy_shop_copies_product_ix')
      .on(table.tenantId, table.catalogProductId)
      .where(sql`${table.catalogProductId} is not null`),
    uniqueIndex('symmy_shop_copies_sent_uq')
      .on(table.tenantId, table.legalEntityId, table.principalId, table.catalogProductId)
      .where(sql`${table.state} in ('sent', 'answered')`),
    index('symmy_shop_copies_job_ix').on(table.tenantId, table.jobId),
    uniqueIndex('symmy_shop_copies_effect_uq')
      .on(table.tenantId, table.effectId)
      .where(sql`${table.effectId} is not null`),
    uniqueIndex('symmy_shop_copies_stock_uq')
      .on(table.tenantId, table.askedEffectId, table.legalEntityId)
      .where(sql`${table.askedEffectId} is not null`),
    foreignKey({
      columns: [table.tenantId, table.jobId],
      foreignColumns: [symmyImportJobs.tenantId, symmyImportJobs.jobId],
      name: 'symmy_shop_copies_job_fk',
    }).onDelete('cascade'),
    check('symmy_shop_copies_state_ck', sql`${table.state} in ('due', 'failed', 'differs', 'sent', 'answered')`),
    check('symmy_shop_copies_source_ck', sql`(${table.jobId} is null) = (${table.itemId} is null)`),
    check('symmy_shop_copies_product_ck', sql`${table.catalogProductId} is null or ${table.jobId} is null`),
    check(
      'symmy_shop_copies_attempt_ck',
      sql`(${table.state} = 'sent') = (${table.attemptId} is not null)
        and (${table.state} = 'sent') = (${table.attemptDigest} is not null)
        and (${table.state} = 'sent') = (${table.attemptObservedAt} is not null)
        and (${table.state} not in ('sent', 'answered') or (${table.catalogProductId} is not null and ${table.codes} is null))`,
    ),
    check(
      'symmy_shop_copies_stock_ck',
      sql`(${table.admissionId} is null) = (${table.askedAt} is null)
        and (${table.askedEffectId} is null) = (${table.askedAt} is null)
        and (${table.askedAt} is null or (${table.codes} is not null and ${table.jobId} is null))`,
    ),
    check('symmy_shop_copies_counts_ck', sql`${table.prices} >= 0 and ${table.tries} >= 0`),
    ...tenantRlsPolicies('symmy_shop_copies_tenant', table.tenantId),
  ],
);

/**
 * The owner orders the memberships of one source manager per profile, whatever group they name, and refuses an older
 * order. The ERP states none, so this ledger issues the orders of the source namespaces reserved for ERP memberships,
 * and of no other: a membership a caller orders itself is never in it. One row is the order one ERP admission reserved
 * for one lineage, named by the route and idempotency digest its job is admitted under, with the time it sends to
 * Commerce; no row commits without the membership effect of that job that takes it. Its lineage is a digest of the
 * tenant, legal entity, source issuer, namespace and canonical profile, so no profile reference outlives the erasure
 * of the effect it orders. `waitingSince` is when a claim first found an earlier order of the lineage unsettled.
 * Rows are written and read only through the Symmy order routines.
 */
export const symmyMembershipSourceOrders = symmyIntegrationSchema.table.withRLS(
  'membership_source_orders',
  {
    effectId: uuid('effect_id'),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    idempotencyDigest: text('idempotency_digest').notNull(),
    lineageDigest: text('lineage_digest').notNull(),
    routeId: uuid('route_id').notNull(),
    sourceOrder: integer('source_order').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    waitingSince: timestamp('waiting_since', { withTimezone: true }),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.lineageDigest, table.sourceOrder],
      name: 'symmy_membership_source_orders_pk',
    }),
    unique('symmy_membership_source_orders_effect_uq').on(table.tenantId, table.effectId),
    foreignKey({
      columns: [table.tenantId, table.effectId],
      foreignColumns: [symmyJobEffects.tenantId, symmyJobEffects.effectId],
      name: 'symmy_membership_source_orders_effect_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.routeId],
      foreignColumns: [symmyJobRoutes.tenantId, symmyJobRoutes.routeId],
      name: 'symmy_membership_source_orders_route_fk',
    }).onDelete('restrict'),
    check('symmy_membership_source_orders_admission_ck', sql`${table.idempotencyDigest} ~ '^[0-9a-f]{64}$'`),
    check('symmy_membership_source_orders_lineage_ck', sql`${table.lineageDigest} ~ '^[0-9a-f]{64}$'`),
    check('symmy_membership_source_orders_order_ck', sql`${table.sourceOrder} >= 1`),
    ...tenantRlsPolicies('symmy_membership_source_orders_tenant', table.tenantId),
  ],
);

/**
 * Which Media Asset an image URL of a route became, so an image already stored is not fetched again. The ERP signals a
 * changed picture by a new URL, so a row is written once. Only the worker's routines read and write it.
 */
export const symmyMediaAssets = symmyIntegrationSchema.table.withRLS(
  'media_assets',
  {
    assetId: uuid('asset_id').notNull(),
    contentSha256: text('content_sha256').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).defaultNow().notNull(),
    routeId: uuid('route_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    url: text('url').notNull(),
    urlDigest: text('url_digest').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.routeId, table.urlDigest], name: 'symmy_media_assets_pk' }),
    check('symmy_media_assets_url_digest_ck', sql`${table.urlDigest} ~ '^[0-9a-f]{64}$'`),
    check('symmy_media_assets_content_ck', sql`${table.contentSha256} ~ '^[0-9a-f]{64}$'`),
    ...tenantRlsPolicies('symmy_media_assets_tenant', table.tenantId),
  ],
);

/** Minimal owner receipt link for a new Core attempt returning an already accepted business admission. */
export const symmySyncAdmissionAttempts = symmyIntegrationSchema.table.withRLS(
  'sync_admission_attempts',
  {
    admissionId: uuid('admission_id').notNull(),
    invocationId: uuid('invocation_id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenantId, table.admissionId],
      foreignColumns: [symmySyncAdmissions.tenantId, symmySyncAdmissions.admissionId],
      name: 'symmy_sync_attempt_scope_fk',
    }).onDelete('restrict'),
    ...tenantRlsPolicies('symmy_sync_admission_attempts_tenant', table.tenantId),
  ],
);

export const { symmyJobNotifications, symmyJobRetentionTombstones } = defineSymmyJobLifecycleTables(symmyImportJobs);

export const symmyIntegrationRelations = defineRelations({
  gatewayAssertionRedemptions,
  symmyExecutorWorkloadGrants,
  symmyImportJobs,
  symmyJobEffects,
  symmyJobNotifications,
  symmyJobPrivacyExecutions,
  symmyJobRetentionTombstones,
  symmyJobRoutes,
  symmyMediaAssets,
  symmyMembershipSourceOrders,
  symmyRouteEnrollmentRecords,
  symmyRoutePriceReadSources,
  symmyRouteRetentionPolicies,
  symmyShopCopies,
  symmySyncAdmissionAttempts,
  symmySyncAdmissions,
  symmyVariantCompanyTerms,
  symmyVariantSalesTerms,
});
