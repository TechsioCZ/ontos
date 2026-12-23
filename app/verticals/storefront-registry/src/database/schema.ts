/* oxlint-disable perfectionist/sort-objects -- Drizzle declaration order is the physical owner contract; expires: 2027-03-31. */
import { tenantRlsPolicies } from '@app/core-runtime';
import type { StorefrontRouting } from '@app/storefront-registry-contracts/storefront-host';
import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const STOREFRONT_REGISTRY_SCHEMA_NAME = 'storefront_registry';
export const STOREFRONT_REGISTRY_TABLE_INVENTORY = [
  'gateway_assertion_redemptions',
  'storefront_address_revisions',
  'storefront_applications',
  'storefront_application_revisions',
  'storefront_client_binding_revisions',
  'storefront_client_bindings',
  'storefront_dispatch_times',
  'storefront_host_reservations',
  'storefront_host_revisions',
  'storefront_reader_revisions',
  'storefront_registry_generations',
] as const;

export const storefrontRegistrySchema = pgSchema(STOREFRONT_REGISTRY_SCHEMA_NAME);

/** Global pre-authentication replay identities, independent of Tenant/SLE business rows. */
export const gatewayAssertionRedemptions = storefrontRegistrySchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('storefront_registry_gateway_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('storefront_registry_gateway_redemptions_expiry_idx').on(table.expiresAt),
  ],
);

export const storefrontApplications = storefrontRegistrySchema.table.withRLS(
  'storefront_applications',
  {
    storefrontApplicationId: uuid('storefront_application_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    storefrontAppId: text('storefront_app_id').notNull(),
    currentRevision: integer('current_revision').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('storefront_registry_applications_scope_id_uk').on(table.tenantId, table.storefrontApplicationId),
    unique('storefront_registry_applications_app_id_uk').on(table.tenantId, table.storefrontAppId),
    check('storefront_registry_applications_revision_ck', sql`${table.currentRevision} > 0`),
    check('storefront_registry_applications_app_id_ck', sql`${table.storefrontAppId} ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'`),
    ...tenantRlsPolicies('storefront_registry_applications_tenant', table.tenantId),
  ],
);

export const storefrontApplicationRevisions = storefrontRegistrySchema.table.withRLS(
  'storefront_application_revisions',
  {
    storefrontApplicationRevisionId: uuid('storefront_application_revision_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    storefrontApplicationId: uuid('storefront_application_id').notNull(),
    revisionNumber: integer('revision_number').notNull(),
    routing: jsonb('routing')
      .$type<StorefrontRouting>()
      .notNull()
      .default(sql`'{"indexable":false,"languages":[]}'::jsonb`),
    allowedChannels: jsonb('allowed_channels').$type<readonly ('B2B' | 'B2C')[]>().notNull(),
    lifecycle: text('lifecycle').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    reason: text('reason').notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actingPrincipalId: uuid('acting_principal_id').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
    /** The browser origins this revision admits; empty admits no browser. */
    allowedOrigins: jsonb('allowed_origins')
      .$type<readonly string[]>()
      .default(sql`'[]'::jsonb`)
      .notNull(),
    publicPublicationChannels: jsonb('public_publication_channels')
      .$type<readonly ('B2B' | 'B2C')[]>()
      .default(sql`'[]'::jsonb`)
      .notNull(),
  },
  (table) => [
    unique('storefront_registry_revisions_scope_id_uk').on(table.tenantId, table.storefrontApplicationRevisionId),
    unique('storefront_registry_revisions_number_uk').on(
      table.tenantId,
      table.storefrontApplicationId,
      table.revisionNumber,
    ),
    unique('storefront_registry_revisions_invocation_uk').on(table.tenantId, table.actionInvocationId),
    foreignKey({
      columns: [table.tenantId, table.storefrontApplicationId],
      foreignColumns: [storefrontApplications.tenantId, storefrontApplications.storefrontApplicationId],
      name: 'storefront_registry_revisions_application_fk',
    }).onDelete('restrict'),
    index('storefront_registry_revisions_effective_idx').on(
      table.tenantId,
      table.storefrontApplicationId,
      table.effectiveFrom,
    ),
    check('storefront_registry_revisions_number_ck', sql`${table.revisionNumber} > 0`),
    check(
      'storefront_registry_revisions_lifecycle_ck',
      sql`${table.lifecycle} in ('DRAFT', 'ACTIVE', 'SUSPENDED', 'RETIRED')`,
    ),
    check(
      'storefront_registry_revisions_period_ck',
      sql`${table.effectiveTo} is null or ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
    check(
      'storefront_registry_revisions_channels_ck',
      sql`jsonb_typeof(${table.allowedChannels}) = 'array' and jsonb_array_length(${table.allowedChannels}) > 0`,
    ),
    check(
      'storefront_registry_revisions_reason_ck',
      sql`${table.reason} = btrim(${table.reason}) and length(${table.reason}) between 1 and 500`,
    ),
    check(
      'storefront_registry_revisions_origins_ck',
      sql`jsonb_typeof(${table.allowedOrigins}) = 'array' and jsonb_array_length(${table.allowedOrigins}) <= 20`,
    ),
    check(
      'storefront_registry_revisions_publication_ck',
      sql`jsonb_typeof(${table.publicPublicationChannels}) = 'array' and ${table.allowedChannels} @> ${table.publicPublicationChannels}`,
    ),
    ...tenantRlsPolicies('storefront_registry_revisions_tenant', table.tenantId),
  ],
);

/** The enrolled client Principal of one Storefront application. A revoked binding is final: a new client is a new row. */
export const storefrontClientBindings = storefrontRegistrySchema.table.withRLS(
  'storefront_client_bindings',
  {
    storefrontClientBindingId: uuid('storefront_client_binding_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    principalId: uuid('principal_id').notNull(),
    storefrontApplicationId: uuid('storefront_application_id').notNull(),
    lifecycle: text('lifecycle').notNull(),
    currentRevision: integer('current_revision').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('storefront_registry_client_bindings_scope_id_uk').on(table.tenantId, table.storefrontClientBindingId),
    unique('storefront_registry_client_bindings_principal_uk').on(table.tenantId, table.principalId),
    uniqueIndex('storefront_registry_client_bindings_active_application_uk')
      .on(table.tenantId, table.storefrontApplicationId)
      .where(sql`${table.lifecycle} = 'ACTIVE'`),
    foreignKey({
      columns: [table.tenantId, table.storefrontApplicationId],
      foreignColumns: [storefrontApplications.tenantId, storefrontApplications.storefrontApplicationId],
      name: 'storefront_registry_client_bindings_application_fk',
    }).onDelete('restrict'),
    check('storefront_registry_client_bindings_revision_ck', sql`${table.currentRevision} > 0`),
    check('storefront_registry_client_bindings_lifecycle_ck', sql`${table.lifecycle} in ('ACTIVE', 'REVOKED')`),
    ...tenantRlsPolicies('storefront_registry_client_bindings_tenant', table.tenantId),
  ],
);

export const storefrontClientBindingRevisions = storefrontRegistrySchema.table.withRLS(
  'storefront_client_binding_revisions',
  {
    storefrontClientBindingRevisionId: uuid('storefront_client_binding_revision_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    storefrontClientBindingId: uuid('storefront_client_binding_id').notNull(),
    revisionNumber: integer('revision_number').notNull(),
    lifecycle: text('lifecycle').notNull(),
    sellingLegalEntityIds: jsonb('selling_legal_entity_ids').$type<readonly string[]>().notNull(),
    reason: text('reason').notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actingPrincipalId: uuid('acting_principal_id').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('storefront_registry_client_binding_revisions_number_uk').on(
      table.tenantId,
      table.storefrontClientBindingId,
      table.revisionNumber,
    ),
    unique('storefront_registry_client_binding_revisions_invocation_uk').on(table.tenantId, table.actionInvocationId),
    foreignKey({
      columns: [table.tenantId, table.storefrontClientBindingId],
      foreignColumns: [storefrontClientBindings.tenantId, storefrontClientBindings.storefrontClientBindingId],
      name: 'storefront_registry_client_binding_revisions_binding_fk',
    }).onDelete('restrict'),
    check('storefront_registry_client_binding_revisions_number_ck', sql`${table.revisionNumber} > 0`),
    check(
      'storefront_registry_client_binding_revisions_lifecycle_ck',
      sql`${table.lifecycle} in ('ACTIVE', 'REVOKED')`,
    ),
    check(
      'storefront_registry_client_binding_revisions_entities_ck',
      sql`jsonb_typeof(${table.sellingLegalEntityIds}) = 'array' and jsonb_array_length(${table.sellingLegalEntityIds}) > 0`,
    ),
    check(
      'storefront_registry_client_binding_revisions_reason_ck',
      sql`${table.reason} = btrim(${table.reason}) and length(${table.reason}) between 1 and 500`,
    ),
    ...tenantRlsPolicies('storefront_registry_client_binding_revisions_tenant', table.tenantId),
  ],
);

export const storefrontRegistryGenerations = storefrontRegistrySchema.table.withRLS(
  'storefront_registry_generations',
  {
    tenantId: uuid('tenant_id').primaryKey(),
    generation: integer('generation').default(0).notNull(),
    lastActionInvocationId: uuid('last_action_invocation_id').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check('storefront_registry_generations_generation_ck', sql`${table.generation} >= 0`),
    ...tenantRlsPolicies('storefront_registry_generations_tenant', table.tenantId),
  ],
);

/**
 * A host has one global reservation for its lifetime. Release preserves the holder.
 * Only an explicit transfer within the Tenant may move a released, never-addressed
 * host to another application. Owner routines enforce scope across the global key.
 */
export const storefrontHostReservations = storefrontRegistrySchema.table(
  'storefront_host_reservations',
  {
    host: text('host').primaryKey(),
    hostNormalizerVersion: integer('host_normalizer_version').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    storefrontApplicationId: uuid('storefront_application_id').notNull(),
    state: text('state').notNull(),
    currentRevision: integer('current_revision').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenantId, table.storefrontApplicationId],
      foreignColumns: [storefrontApplications.tenantId, storefrontApplications.storefrontApplicationId],
      name: 'storefront_registry_host_reservations_application_fk',
    }).onDelete('restrict'),
    index('storefront_registry_host_reservations_application_idx').on(table.tenantId, table.storefrontApplicationId),
    check(
      'storefront_registry_host_reservations_host_ck',
      // The last label holds a letter and is no hexadecimal number (`0x`, `0xff`), as the one normalizer requires:
      // `shop.1-2`, `1.2.3.4` and `shop.0x` are not hostnames. Whether a punycode label decodes only the URL parser knows.
      sql`length(${table.host}) between 1 and 253 and ${table.host} ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)*(?=[a-z0-9-]*[a-z])(?!0x[0-9a-f]*$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'`,
    ),
    check('storefront_registry_host_reservations_version_ck', sql`${table.hostNormalizerVersion} = 1`),
    check('storefront_registry_host_reservations_state_ck', sql`${table.state} in ('CURRENT', 'RELEASED')`),
    check('storefront_registry_host_reservations_revision_ck', sql`${table.currentRevision} > 0`),
  ],
);

/** Every change of a host reservation, append-only: who held the host from when to when, and who decided it. */
export const storefrontHostRevisions = storefrontRegistrySchema.table(
  'storefront_host_revisions',
  {
    storefrontHostRevisionId: uuid('storefront_host_revision_id').defaultRandom().primaryKey(),
    host: text('host').notNull(),
    revisionNumber: integer('revision_number').notNull(),
    state: text('state').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    storefrontApplicationId: uuid('storefront_application_id').notNull(),
    reason: text('reason').notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actingPrincipalId: uuid('acting_principal_id').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('storefront_registry_host_revisions_number_uk').on(table.host, table.revisionNumber),
    unique('storefront_registry_host_revisions_invocation_uk').on(table.tenantId, table.actionInvocationId),
    foreignKey({
      columns: [table.host],
      foreignColumns: [storefrontHostReservations.host],
      name: 'storefront_registry_host_revisions_host_fk',
    }).onDelete('restrict'),
    check('storefront_registry_host_revisions_number_ck', sql`${table.revisionNumber} > 0`),
    check('storefront_registry_host_revisions_state_ck', sql`${table.state} in ('CURRENT', 'RELEASED')`),
    check(
      'storefront_registry_host_revisions_reason_ck',
      sql`${table.reason} = btrim(${table.reason}) and length(${table.reason}) between 1 and 500`,
    ),
  ],
);

// A move writes two rows at one revision. The latest row at each path is its disposition.
// No revision is deleted, including a withdrawn alternative that was never canonical.
export const storefrontAddressRevisions = storefrontRegistrySchema.table.withRLS(
  'storefront_address_revisions',
  {
    addressRevisionId: uuid('address_revision_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    storefrontApplicationId: uuid('storefront_application_id').notNull(),
    revision: integer('revision').notNull(),
    host: text('host').notNull(),
    path: text('path').notNull(),
    language: text('language').notNull(),
    target: jsonb('target').notNull(),
    disposition: text('disposition').notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actingPrincipalId: uuid('acting_principal_id').notNull(),
    reason: text('reason').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenantId, table.storefrontApplicationId],
      foreignColumns: [storefrontApplications.tenantId, storefrontApplications.storefrontApplicationId],
      name: 'storefront_address_application_fk',
    }).onDelete('restrict'),
    unique('storefront_address_path_revision_uk').on(table.host, table.path, table.revision),
    index('storefront_address_scope_idx').on(table.tenantId, table.storefrontApplicationId, table.revision),
    index('storefront_address_canonical_target_idx')
      .on(table.tenantId, table.storefrontApplicationId, table.language, table.target)
      .where(
        sql`${table.disposition} = 'CANONICAL' and ${table.target}->>'kind' in ('PRODUCT', 'PRODUCT_CATEGORY', 'CONTENT')`,
      ),
    index('storefront_address_invocation_idx').on(table.tenantId, table.actionInvocationId),
    check('storefront_address_revision_ck', sql`${table.revision} > 0`),
    check(
      'storefront_address_disposition_ck',
      sql`${table.disposition} in ('CANONICAL','PERMANENT','TEMPORARY','RESERVED','GONE')`,
    ),
    ...tenantRlsPolicies('storefront_address_tenant', table.tenantId),
  ],
);

export const storefrontReaderRevisions = storefrontRegistrySchema.table.withRLS(
  'storefront_reader_revisions',
  {
    readerRevisionId: uuid('reader_revision_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    storefrontApplicationId: uuid('storefront_application_id').notNull(),
    purpose: text('purpose').notNull(),
    revision: integer('revision').notNull(),
    readerPrincipalId: uuid('reader_principal_id').notNull(),
    operation: text('operation').notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actingPrincipalId: uuid('acting_principal_id').notNull(),
    reason: text('reason').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenantId, table.storefrontApplicationId],
      foreignColumns: [storefrontApplications.tenantId, storefrontApplications.storefrontApplicationId],
      name: 'storefront_reader_application_fk',
    }).onDelete('restrict'),
    unique('storefront_reader_revision_uk').on(
      table.tenantId,
      table.storefrontApplicationId,
      table.purpose,
      table.revision,
    ),
    unique('storefront_reader_invocation_uk').on(table.tenantId, table.actionInvocationId),
    index('storefront_reader_identity_idx').on(table.tenantId, table.readerPrincipalId),
    check('storefront_reader_revision_ck', sql`${table.revision} > 0`),
    check('storefront_reader_purpose_ck', sql`${table.purpose} in ('SEARCH','PUBLICATION')`),
    check('storefront_reader_operation_ck', sql`${table.operation} in ('GRANT','REVOKE')`),
    ...tenantRlsPolicies('storefront_reader_tenant', table.tenantId),
  ],
);

/**
 * How many days an application needs to dispatch, as the Tenant states it (D27): the storefront's own row has no
 * Variant, a Variant that differs has its own. A withdrawn statement has no row.
 */
export const storefrontDispatchTimes = storefrontRegistrySchema.table.withRLS(
  'storefront_dispatch_times',
  {
    storefrontDispatchTimeId: uuid('storefront_dispatch_time_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    storefrontApplicationId: uuid('storefront_application_id').notNull(),
    variantId: uuid('variant_id'),
    dispatchDays: integer('dispatch_days').notNull(),
    reason: text('reason').notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actingPrincipalId: uuid('acting_principal_id').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    unique('storefront_registry_dispatch_times_subject_uk')
      .on(table.tenantId, table.storefrontApplicationId, table.variantId)
      .nullsNotDistinct(),
    foreignKey({
      columns: [table.tenantId, table.storefrontApplicationId],
      foreignColumns: [storefrontApplications.tenantId, storefrontApplications.storefrontApplicationId],
      name: 'storefront_registry_dispatch_times_application_fk',
    }).onDelete('restrict'),
    check('storefront_registry_dispatch_times_days_ck', sql`${table.dispatchDays} between 0 and 365`),
    ...tenantRlsPolicies('storefront_registry_dispatch_times_tenant', table.tenantId),
  ],
);

export const STOREFRONT_REGISTRY_TABLES = [
  gatewayAssertionRedemptions,
  storefrontAddressRevisions,
  storefrontApplicationRevisions,
  storefrontApplications,
  storefrontClientBindingRevisions,
  storefrontClientBindings,
  storefrontDispatchTimes,
  storefrontHostReservations,
  storefrontHostRevisions,
  storefrontReaderRevisions,
  storefrontRegistryGenerations,
] as const;
