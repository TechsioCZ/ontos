import { tenantLegalEntityRlsPolicies } from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import { check, index, jsonb, pgSchema, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import type { Schema } from 'effect';

export const AVAILABILITY_SCHEMA_NAME = 'availability';

/**
 * Availability stores no stock fact and no business decision: it decides from other owners' Current evidence. The one
 * thing it keeps is the binding of a Cart preparation answer to the candidate it was issued for (#1954, ADR-0041).
 */
export const availabilitySchema = pgSchema(AVAILABILITY_SCHEMA_NAME);

/** Global pre-authentication replay identities, independent of Tenant/SLE business rows. */
export const gatewayAssertionRedemptions = availabilitySchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('availability_gateway_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('availability_gateway_redemptions_expiry_idx').on(table.expiresAt),
  ],
);

/**
 * One issuance of a Cart preparation answer to one exact candidate: for whom, which operation and what outcome. The
 * stored `request` is the preparation request (Selection, summed demand, Assortment evidence reference) the verification
 * asks the owners about again; it holds no stock, price, customer profile or context reference, only the digest of the
 * latter. Rows are appended once and never changed.
 */
export const cartEvidenceBindings = availabilitySchema.table.withRLS(
  'cart_evidence_bindings',
  {
    candidateDigest: text('candidate_digest').notNull(),
    cartEvidenceBindingId: uuid('cart_evidence_binding_id').defaultRandom().primaryKey(),
    contextDigest: text('context_digest').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    operation: text('operation').notNull(),
    outcome: text('outcome').notNull(),
    request: jsonb('request').$type<Schema.Json>().notNull(),
    subjectKind: text('subject_kind').notNull(),
    subjectRef: text('subject_ref').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    validUntil: timestamp('valid_until', { withTimezone: true }).notNull(),
  },
  (table) => [
    unique('availability_cart_evidence_bindings_scope_id_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.cartEvidenceBindingId,
    ),
    check('availability_cart_evidence_bindings_candidate_ck', sql`${table.candidateDigest} ~ '^[0-9a-f]{64}$'`),
    check('availability_cart_evidence_bindings_context_ck', sql`${table.contextDigest} ~ '^[0-9a-f]{64}$'`),
    check('availability_cart_evidence_bindings_operation_ck', sql`${table.operation} in ('READ', 'PREPARE')`),
    check('availability_cart_evidence_bindings_outcome_ck', sql`${table.outcome} in ('AVAILABLE', 'UNAVAILABLE')`),
    check(
      'availability_cart_evidence_bindings_subject_ck',
      sql`${table.subjectKind} in ('GUEST', 'RETAIL_PROFILE', 'COUNTERPARTY') and length(${table.subjectRef}) between 1 and 400`,
    ),
    check('availability_cart_evidence_bindings_period_ck', sql`${table.validUntil} > ${table.issuedAt}`),
    check(
      'availability_cart_evidence_bindings_request_ck',
      sql`jsonb_typeof(${table.request}) = 'object' and octet_length(${table.request}::text) <= 131072`,
    ),
    ...tenantLegalEntityRlsPolicies('availability_cart_evidence_bindings_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * A signed-in customer's own admission of one Cart candidate (E29 Q2, ADR-0041): who asked, for which Tenant, company and
 * Storefront, for which candidate digest and context reference (its hash only). One row per key; asking again moves the
 * expiry. It is not an availability decision and carries no purchasing data.
 */
export const purchaseAdmissions = availabilitySchema.table.withRLS(
  'purchase_admissions',
  {
    candidateDigest: text('candidate_digest').notNull(),
    contextRefHash: text('context_ref_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    principalId: uuid('principal_id').notNull(),
    storefrontId: text('storefront_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.tenantId,
        table.legalEntityId,
        table.storefrontId,
        table.principalId,
        table.candidateDigest,
        table.contextRefHash,
      ],
      name: 'availability_purchase_admissions_pk',
    }),
    index('availability_purchase_admissions_expiry_idx').on(table.expiresAt),
    check('availability_purchase_admissions_candidate_ck', sql`${table.candidateDigest} ~ '^[0-9a-f]{64}$'`),
    check('availability_purchase_admissions_context_ck', sql`${table.contextRefHash} ~ '^[0-9a-f]{64}$'`),
    check('availability_purchase_admissions_storefront_ck', sql`length(${table.storefrontId}) between 1 and 200`),
    ...tenantLegalEntityRlsPolicies('availability_purchase_admissions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const AVAILABILITY_TABLES = [gatewayAssertionRedemptions, cartEvidenceBindings, purchaseAdmissions] as const;

export const availabilityRelations = defineRelations({
  cartEvidenceBindings,
  gatewayAssertionRedemptions,
  purchaseAdmissions,
});
