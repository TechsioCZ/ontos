import { tenantLegalEntityRlsPolicies, tenantRlsPolicies } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  bigint,
  check,
  foreignKey,
  integer,
  index,
  jsonb,
  pgPolicy,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

export const COMMERCE_CART_SCHEMA_NAME = 'commerce_cart';
export const commerceCartSchema = pgSchema(COMMERCE_CART_SCHEMA_NAME);

/** Technical ingress replay evidence, consumed before Tenant/SLE can be trusted. */
export const gatewayAssertionRedemptions = commerceCartSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('cart_gateway_assertion_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('cart_gateway_assertion_redemptions_expiry_idx').on(table.expiresAt),
    check('cart_gateway_assertion_redemptions_audience_ck', sql`${table.audience} = 'commerce-cart'`),
  ],
);

// The population is intentionally readable across SLEs within one Tenant. Writes remain
// bound to the source Cart SLE. No privilege elevation or RLS-bypassing view is involved.
const populationPolicies = (prefix: string, tenant: AnyPgColumn, legalEntity: AnyPgColumn) => {
  const tenantMatches = sql`${tenant} = nullif(current_setting('ontos.tenant_id', true), '')::uuid`;
  const sourceMatches = sql`${tenantMatches} and ${legalEntity} = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`;
  return [
    pgPolicy(`${prefix}_select`, { for: 'select', to: 'ontos_runtime', using: tenantMatches }),
    pgPolicy(`${prefix}_insert`, { for: 'insert', to: 'ontos_runtime', withCheck: sourceMatches }),
    pgPolicy(`${prefix}_update`, {
      for: 'update',
      to: 'ontos_runtime',
      using: sourceMatches,
      withCheck: sourceMatches,
    }),
    pgPolicy(`${prefix}_delete`, { for: 'delete', to: 'ontos_runtime', using: sourceMatches }),
  ];
};

export const populationRoots = commerceCartSchema.table.withRLS(
  'population_roots',
  {
    generation: bigint('generation', { mode: 'bigint' }).notNull(),
    historyId: uuid('history_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId], name: 'cart_population_roots_pk' }),
    check('cart_population_roots_generation_ck', sql`${table.generation} >= 0`),
    pgPolicy('cart_population_roots_select', {
      for: 'select',
      to: 'ontos_runtime',
      using: sql`${table.tenantId} = nullif(current_setting('ontos.tenant_id', true), '')::uuid`,
    }),
    pgPolicy('cart_population_roots_insert', {
      for: 'insert',
      to: 'ontos_runtime',
      withCheck: sql`${table.tenantId} = nullif(current_setting('ontos.tenant_id', true), '')::uuid and nullif(current_setting('ontos.legal_entity_id', true), '') is null and ${table.generation} = 0`,
    }),
    pgPolicy('cart_population_roots_update', {
      for: 'update',
      to: 'ontos_runtime',
      using: sql`${table.tenantId} = nullif(current_setting('ontos.tenant_id', true), '')::uuid and nullif(current_setting('ontos.legal_entity_id', true), '') is not null`,
      withCheck: sql`${table.tenantId} = nullif(current_setting('ontos.tenant_id', true), '')::uuid and nullif(current_setting('ontos.legal_entity_id', true), '') is not null`,
    }),
  ],
);

export const carts = commerceCartSchema.table.withRLS(
  'carts',
  {
    cartId: uuid('cart_id').notNull(),
    /** The Principal holding the Cart. Null for a Guest-held Cart, which has no Principal. */
    creatorPrincipalId: uuid('creator_principal_id'),
    currentRevisionId: uuid('current_revision_id').notNull(),
    /** The verification evidence the Guest continuity was accepted with; set exactly with the session. */
    guestEvidenceRef: text('guest_evidence_ref'),
    /** The verified Guest session holding the Cart. */
    guestSessionRef: text('guest_session_ref'),
    /** The inactivity class of the holder, stored so the sweep selects by its own boundary without decoding a Cart. */
    inactivityClass: text('inactivity_class').default('RETAIL').notNull(),
    intendedContext: jsonb('intended_context').notNull(),
    /**
     * The time of the last successful change of purchase intent (E29 #1978): set when the Cart opens and moved only by a
     * revision whose selections, quantities or identities differ from its predecessor's. A technical revision never moves it.
     */
    lastIntentChangeAt: timestamp('last_intent_change_at', { withTimezone: true }).defaultNow().notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    /** The canonical Cart Scope key while the Cart is OPEN; null once CLOSED. Unique per Tenant. */
    openScopeKey: text('open_scope_key'),
    /** The canonical Cart Scope key; null for a Cart of the internal draft path without a provable scope. */
    scopeKey: text('scope_key'),
    /** OPEN until the one CLOSE revision; the sweep reads OPEN Carts only, through a partial index. */
    status: text('status').default('OPEN').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.cartId], name: 'carts_pk' }),
    check('carts_status_ck', sql`${table.status} in ('OPEN', 'CLOSED')`),
    check('carts_inactivity_class_ck', sql`${table.inactivityClass} in ('COUNTERPARTY', 'GUEST', 'RETAIL')`),
    index('carts_open_inactivity_idx')
      .on(table.tenantId, table.legalEntityId, table.inactivityClass, table.lastIntentChangeAt, table.cartId)
      .where(sql`${table.status} = 'OPEN'`),
    unique('carts_sle_uk').on(table.tenantId, table.legalEntityId, table.cartId),
    // The database refuses a second OPEN Cart in one scope even if two writers race past the owner service.
    unique('carts_open_scope_uk').on(table.tenantId, table.openScopeKey),
    check(
      'carts_holder_ck',
      sql`((${table.creatorPrincipalId} is not null) <> (${table.guestSessionRef} is not null)) and ((${table.guestSessionRef} is null) = (${table.guestEvidenceRef} is null)) and (${table.guestSessionRef} is null or ${table.scopeKey} is not null)`,
    ),
    check(
      'carts_scope_ck',
      sql`(${table.scopeKey} is null and ${table.openScopeKey} is null) or (${table.scopeKey} is not null and length(${table.scopeKey}) <= 1500 and (${table.openScopeKey} is null or ${table.openScopeKey} = ${table.scopeKey}))`,
    ),
    foreignKey({
      columns: [table.tenantId],
      foreignColumns: [populationRoots.tenantId],
      name: 'carts_population_root_fk',
    }),
    check('carts_context_size_ck', sql`octet_length(${table.intendedContext}::text) between 2 and 16384`),
    ...tenantLegalEntityRlsPolicies('carts_scope', table.tenantId, table.legalEntityId),
  ],
);

export const cartRevisions = commerceCartSchema.table.withRLS(
  'cart_revisions',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    cartId: uuid('cart_id').notNull(),
    encodedCart: jsonb('encoded_cart').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    populationGeneration: bigint('population_generation', { mode: 'bigint' }).notNull(),
    previousRevisionId: uuid('previous_revision_id'),
    revisionId: uuid('revision_id').notNull(),
    revisionNumber: bigint('revision_number', { mode: 'bigint' }).notNull(),
    status: text('status').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.cartId, table.revisionId], name: 'cart_revisions_pk' }),
    unique('cart_revisions_sequence_uk').on(table.tenantId, table.cartId, table.revisionNumber),
    // One Action invocation may span the revisions of more than one Cart (a transfer or a replacement).
    unique('cart_revisions_invocation_uk').on(table.tenantId, table.actionInvocationId, table.cartId),
    unique('cart_revisions_sle_uk').on(table.tenantId, table.legalEntityId, table.cartId, table.revisionId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId],
      foreignColumns: [carts.tenantId, carts.legalEntityId, carts.cartId],
      name: 'cart_revisions_cart_fk',
    }),
    check(
      'cart_revisions_snapshot_size_ck',
      sql`octet_length(${table.encodedCart}::text) between 2 and 262144 and ${table.populationGeneration} > 0`,
    ),
    check(
      'cart_revisions_number_ck',
      sql`${table.revisionNumber} between 1 and 2147483647 and ((${table.revisionNumber} = 1 and ${table.previousRevisionId} is null) or (${table.revisionNumber} > 1 and ${table.previousRevisionId} is not null))`,
    ),
    check('cart_revisions_status_ck', sql`${table.status} in ('OPEN', 'CLOSED')`),
    ...tenantLegalEntityRlsPolicies('cart_revisions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const cartRevisionSelections = commerceCartSchema.table.withRLS(
  'cart_revision_selections',
  {
    cartId: uuid('cart_id').notNull(),
    createdByPrincipalId: uuid('created_by_principal_id'),
    legalEntityId: uuid('legal_entity_id').notNull(),
    originRevisionId: uuid('origin_revision_id').notNull(),
    position: integer('position').notNull(),
    requestedQuantity: text('requested_quantity').notNull(),
    requestedUnit: jsonb('requested_unit').notNull(),
    revisionId: uuid('revision_id').notNull(),
    selection: jsonb('selection').notNull(),
    selectionId: uuid('selection_id').notNull(),
    sourceActionInvocationId: uuid('source_action_invocation_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.cartId, table.revisionId, table.selectionId],
      name: 'cart_revision_selections_pk',
    }),
    unique('cart_revision_selections_position_uk').on(table.tenantId, table.cartId, table.revisionId, table.position),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.revisionId],
      foreignColumns: [
        cartRevisions.tenantId,
        cartRevisions.legalEntityId,
        cartRevisions.cartId,
        cartRevisions.revisionId,
      ],
      name: 'cart_revision_selections_revision_fk',
    }),
    check('cart_revision_selections_position_ck', sql`${table.position} >= 0`),
    check(
      'cart_revision_selections_selection_size_ck',
      sql`octet_length(${table.selection}::text) between 2 and 65536`,
    ),
    check(
      'cart_revision_selections_quantity_ck',
      sql`${table.requestedQuantity} ~ '^[0-9]+([.][0-9]+)?$' and length(${table.requestedQuantity}) <= 100 and ${table.requestedQuantity}::numeric > 0`,
    ),
    check('cart_revision_selections_unit_size_ck', sql`octet_length(${table.requestedUnit}::text) between 2 and 4096`),
    ...tenantLegalEntityRlsPolicies('cart_revision_selections_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * The Catalog preparation of one held occurrence (E29 #1949): the requested and resulting quantity with the owner rule
 * that explains a difference. An occurrence is immutable, so its preparation is written once with it. It stays out of
 * the stored revision text on purpose: that text must equal what `cart_revision_selections` states, and the
 * preparation is evidence about the occurrence, not part of the purchase intent.
 */
export const cartSelectionPreparations = commerceCartSchema.table.withRLS(
  'cart_selection_preparations',
  {
    cartId: uuid('cart_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    originRevisionId: uuid('origin_revision_id').notNull(),
    preparation: jsonb('preparation').notNull(),
    selectionId: uuid('selection_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.cartId, table.selectionId], name: 'cart_selection_preparations_pk' }),
    foreignKey({
      columns: [table.tenantId, table.cartId, table.originRevisionId, table.selectionId],
      foreignColumns: [
        cartRevisionSelections.tenantId,
        cartRevisionSelections.cartId,
        cartRevisionSelections.revisionId,
        cartRevisionSelections.selectionId,
      ],
      name: 'cart_selection_preparations_occurrence_fk',
    }),
    check('cart_selection_preparations_size_ck', sql`octet_length(${table.preparation}::text) between 2 and 16384`),
    ...tenantLegalEntityRlsPolicies('cart_selection_preparations_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * The proposed Pricing terms the customer accepted for a revision of their Cart (E29 #1955, #898): the terms their
 * addition or change was admitted on, or the exact terms they confirmed after a change. A later proposal is compared
 * with the newest of these, so a price change in either direction needs an explicit confirmation. Append-only: a
 * confirmation is never edited, and one Action invocation records at most one.
 */
export const cartPriceConfirmations = commerceCartSchema.table.withRLS(
  'cart_price_confirmations',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    cartId: uuid('cart_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    ordinal: bigint('ordinal', { mode: 'bigint' }).generatedAlwaysAsIdentity().notNull(),
    revisionId: uuid('revision_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    terms: jsonb('terms').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.actionInvocationId], name: 'cart_price_confirmations_pk' }),
    unique('cart_price_confirmations_ordinal_uk').on(table.tenantId, table.cartId, table.ordinal),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.revisionId],
      foreignColumns: [
        cartRevisions.tenantId,
        cartRevisions.legalEntityId,
        cartRevisions.cartId,
        cartRevisions.revisionId,
      ],
      name: 'cart_price_confirmations_revision_fk',
    }),
    check('cart_price_confirmations_size_ck', sql`octet_length(${table.terms}::text) between 2 and 262144`),
    ...tenantLegalEntityRlsPolicies('cart_price_confirmations_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * The recorded result of one deliberate Repeat Order (E29 #1976): which Cart the repeat created, which OPEN Cart it
 * replaced, and the result of every source line. A retry of the same repeat intent answers with exactly this record, so
 * the lines of an already executed purchase are never prepared again. Append-only: the runtime reads and appends it.
 */
export const cartRepeatIntents = commerceCartSchema.table.withRLS(
  'cart_repeat_intents',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    cartId: uuid('cart_id').notNull(),
    /** The OPEN Cart this repeat closed, and the revision the customer confirmed replacing; both or neither. */
    closedCartId: uuid('closed_cart_id'),
    closedRevisionNumber: integer('closed_revision_number'),
    legalEntityId: uuid('legal_entity_id').notNull(),
    lines: jsonb('lines').notNull(),
    repeatPurchaseIntentId: uuid('repeat_purchase_intent_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    /** The Cart Scope the repeat was made in; a retry in another scope or profile is a conflict, never this record. */
    scopeKey: text('scope_key').notNull(),
    sourceOrderRef: jsonb('source_order_ref').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.repeatPurchaseIntentId], name: 'cart_repeat_intents_pk' }),
    unique('cart_repeat_intents_invocation_uk').on(table.tenantId, table.actionInvocationId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.revisionId],
      foreignColumns: [
        cartRevisions.tenantId,
        cartRevisions.legalEntityId,
        cartRevisions.cartId,
        cartRevisions.revisionId,
      ],
      name: 'cart_repeat_intents_revision_fk',
    }),
    check(
      'cart_repeat_intents_closed_ck',
      sql`(${table.closedCartId} is null) = (${table.closedRevisionNumber} is null)`,
    ),
    check(
      'cart_repeat_intents_size_ck',
      sql`octet_length(${table.lines}::text) between 2 and 262144 and octet_length(${table.sourceOrderRef}::text) between 2 and 4096`,
    ),
    ...tenantLegalEntityRlsPolicies('cart_repeat_intents_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * The redacted diagnostic of one Cart operation (E29 #1980): an accepted change, its replay, and every other outcome the
 * Cart records. Append-only evidence with no field that can hold a token, session, voucher code, price, selection or free
 * text: closed vocabularies, identities, revisions and a trusted time. `record_key` makes one effect one acceptance and
 * one request one outcome, so a lost reply that is retried is written once. Tenant-scoped on purpose: a technical worker
 * reads it for the whole Tenant under its own right, never under a customer's Cart authority.
 */
export const cartDiagnosticRecords = commerceCartSchema.table.withRLS(
  'cart_diagnostic_records',
  {
    actorKind: text('actor_kind').notNull(),
    cartId: uuid('cart_id'),
    classification: text('classification').notNull(),
    effectIdentity: uuid('effect_identity'),
    expectedRevision: integer('expected_revision'),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    operation: text('operation').notNull(),
    owner: text('owner'),
    reason: text('reason').notNull(),
    recordKey: text('record_key').notNull(),
    requestRef: text('request_ref').notNull(),
    resultingRevision: integer('resulting_revision'),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.recordKey], name: 'cart_diagnostic_records_pk' }),
    index('cart_diagnostic_records_time_idx').on(table.tenantId, table.observedAt.desc(), table.recordKey.desc()),
    index('cart_diagnostic_records_request_idx').on(table.tenantId, table.requestRef),
    index('cart_diagnostic_records_cart_idx').on(table.tenantId, table.cartId, table.observedAt.desc()),
    check('cart_diagnostic_records_actor_ck', sql`${table.actorKind} in ('BUYER', 'GUEST', 'RETAIL', 'SYSTEM')`),
    check(
      'cart_diagnostic_records_classification_ck',
      sql`${table.classification} in ('ACCEPTED', 'CONFLICT', 'PARTIAL_READ', 'REJECTED', 'REPLAY', 'UNCONFIRMED')`,
    ),
    check(
      'cart_diagnostic_records_operation_ck',
      sql`${table.operation} in ('ADD', 'CHANGE', 'CHOICE', 'CLOSE_INACTIVE', 'CONFIRM_PRICE', 'READ', 'REMOVE', 'REPEAT_ORDER', 'TRANSFER')`,
    ),
    check(
      'cart_diagnostic_records_reason_ck',
      sql`${table.reason} in ('AUTHORITY_DENIED', 'AUTHORITY_UNAVAILABLE', 'CART_CLOSED', 'CART_NOT_FOUND', 'INPUT_INVALID', 'NONE', 'OWNER_REJECTED', 'OWNER_UNAVAILABLE', 'PRICE_TERMS_CHANGED', 'REVISION_CONFLICT', 'STORAGE_UNAVAILABLE')`,
    ),
    check(
      'cart_diagnostic_records_owner_ck',
      sql`${table.owner} is null or ${table.owner} in ('PURCHASING_CONTEXT', 'CATALOG', 'QUANTITY_RESOLUTION', 'ASSORTMENT', 'AVAILABILITY', 'PRICING', 'TAX', 'PURCHASE_CURRENCY', 'PAYMENT_TERMS')`,
    ),
    check('cart_diagnostic_records_key_ck', sql`char_length(${table.recordKey}) between 1 and 600`),
    check('cart_diagnostic_records_reference_ck', sql`${table.requestRef} ~ '^[A-Za-z0-9._:-]{1,200}$'`),
    check(
      'cart_diagnostic_records_revision_ck',
      sql`(${table.expectedRevision} is null or ${table.expectedRevision} >= 1) and (${table.resultingRevision} is null or ${table.resultingRevision} >= 1)`,
    ),
    ...tenantRlsPolicies('cart_diagnostic_records_scope', table.tenantId),
  ],
);

export const populationCartVersions = commerceCartSchema.table.withRLS(
  'population_cart_versions',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    cartId: uuid('cart_id').notNull(),
    creatorPrincipalId: uuid('creator_principal_id'),
    guestEvidenceRef: text('guest_evidence_ref'),
    guestSessionRef: text('guest_session_ref'),
    legalEntityId: uuid('legal_entity_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    revisionNumber: bigint('revision_number', { mode: 'bigint' }).notNull(),
    status: text('status').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.cartId, table.revisionId], name: 'cart_population_versions_pk' }),
    check(
      'cart_population_versions_holder_ck',
      sql`((${table.creatorPrincipalId} is not null) <> (${table.guestSessionRef} is not null)) and ((${table.guestSessionRef} is null) = (${table.guestEvidenceRef} is null))`,
    ),
    unique('cart_population_versions_sle_uk').on(table.tenantId, table.legalEntityId, table.cartId, table.revisionId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.revisionId],
      foreignColumns: [
        cartRevisions.tenantId,
        cartRevisions.legalEntityId,
        cartRevisions.cartId,
        cartRevisions.revisionId,
      ],
      name: 'cart_population_versions_source_fk',
    }),
    check('cart_population_versions_status_ck', sql`${table.status} in ('OPEN', 'CLOSED')`),
    ...populationPolicies('cart_population_versions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const populationSelectionRefs = commerceCartSchema.table.withRLS(
  'population_selection_refs',
  {
    cartId: uuid('cart_id').notNull(),
    createdByPrincipalId: uuid('created_by_principal_id'),
    legalEntityId: uuid('legal_entity_id').notNull(),
    originRevisionId: uuid('origin_revision_id').notNull(),
    position: integer('position').notNull(),
    revisionId: uuid('revision_id').notNull(),
    selection: jsonb('selection').notNull(),
    selectionId: uuid('selection_id').notNull(),
    sourceActionInvocationId: uuid('source_action_invocation_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.cartId, table.revisionId, table.selectionId],
      name: 'cart_population_selections_pk',
    }),
    unique('cart_population_selections_position_uk').on(table.tenantId, table.cartId, table.revisionId, table.position),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.revisionId],
      foreignColumns: [
        populationCartVersions.tenantId,
        populationCartVersions.legalEntityId,
        populationCartVersions.cartId,
        populationCartVersions.revisionId,
      ],
      name: 'cart_population_selections_version_fk',
    }),
    foreignKey({
      columns: [table.tenantId, table.cartId, table.revisionId, table.selectionId],
      foreignColumns: [
        cartRevisionSelections.tenantId,
        cartRevisionSelections.cartId,
        cartRevisionSelections.revisionId,
        cartRevisionSelections.selectionId,
      ],
      name: 'cart_population_selections_source_fk',
    }),
    check('cart_population_selections_position_ck', sql`${table.position} >= 0`),
    check('cart_population_selections_size_ck', sql`octet_length(${table.selection}::text) between 2 and 65536`),
    ...populationPolicies('cart_population_selections_scope', table.tenantId, table.legalEntityId),
  ],
);

export const populationCartHeads = commerceCartSchema.table.withRLS(
  'population_cart_heads',
  {
    cartId: uuid('cart_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.cartId], name: 'cart_population_heads_pk' }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.revisionId],
      foreignColumns: [
        populationCartVersions.tenantId,
        populationCartVersions.legalEntityId,
        populationCartVersions.cartId,
        populationCartVersions.revisionId,
      ],
      name: 'cart_population_heads_version_fk',
    }),
    ...populationPolicies('cart_population_heads_scope', table.tenantId, table.legalEntityId),
  ],
);

export const populationGenerationHistory = commerceCartSchema.table.withRLS(
  'population_generation_history',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    cartId: uuid('cart_id'),
    generation: bigint('generation', { mode: 'bigint' }).notNull(),
    historyId: uuid('history_id').notNull(),
    legalEntityId: uuid('legal_entity_id'),
    previousHistoryId: uuid('previous_history_id'),
    revisionId: uuid('revision_id'),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.generation], name: 'cart_population_history_pk' }),
    unique('cart_population_history_id_uk').on(table.tenantId, table.historyId),
    unique('cart_population_history_invocation_uk').on(table.tenantId, table.actionInvocationId, table.cartId),
    foreignKey({
      columns: [table.tenantId],
      foreignColumns: [populationRoots.tenantId],
      name: 'cart_population_history_root_fk',
    }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.revisionId],
      foreignColumns: [
        populationCartVersions.tenantId,
        populationCartVersions.legalEntityId,
        populationCartVersions.cartId,
        populationCartVersions.revisionId,
      ],
      name: 'cart_population_history_version_fk',
    }),
    check(
      'cart_population_history_shape_ck',
      sql`(${table.generation} = 0 and ${table.previousHistoryId} is null and ${table.legalEntityId} is null and ${table.cartId} is null and ${table.revisionId} is null) or (${table.generation} > 0 and ${table.previousHistoryId} is not null and ${table.legalEntityId} is not null and ${table.cartId} is not null and ${table.revisionId} is not null)`,
    ),
    pgPolicy('cart_population_history_select', {
      for: 'select',
      to: 'ontos_runtime',
      using: sql`${table.tenantId} = nullif(current_setting('ontos.tenant_id', true), '')::uuid`,
    }),
    pgPolicy('cart_population_history_insert', {
      for: 'insert',
      to: 'ontos_runtime',
      withCheck: sql`${table.tenantId} = nullif(current_setting('ontos.tenant_id', true), '')::uuid and ((${table.generation} = 0 and nullif(current_setting('ontos.legal_entity_id', true), '') is null) or (${table.generation} > 0 and ${table.legalEntityId} = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid))`,
    }),
  ],
);

/** One immutable, owner-finalized purchase candidate; opening preparation remains unverified. */
export const finalCartCandidates = commerceCartSchema.table.withRLS(
  'final_cart_candidates',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    buyerPrincipalId: uuid('buyer_principal_id').notNull(),
    candidateHash: text('candidate_hash').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    cartId: uuid('cart_id').notNull(),
    encodedCandidate: jsonb('encoded_candidate').notNull(),
    finalRevisionId: uuid('final_revision_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    materialJson: text('material_json').notNull(),
    sourceRevisionId: uuid('source_revision_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.candidateId], name: 'final_cart_candidates_pk' }),
    unique('final_cart_candidates_cart_uk').on(table.tenantId, table.cartId),
    unique('final_cart_candidates_invocation_uk').on(table.tenantId, table.actionInvocationId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.sourceRevisionId],
      foreignColumns: [
        cartRevisions.tenantId,
        cartRevisions.legalEntityId,
        cartRevisions.cartId,
        cartRevisions.revisionId,
      ],
      name: 'final_cart_candidates_source_fk',
    }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.finalRevisionId],
      foreignColumns: [
        cartRevisions.tenantId,
        cartRevisions.legalEntityId,
        cartRevisions.cartId,
        cartRevisions.revisionId,
      ],
      name: 'final_cart_candidates_closed_fk',
    }),
    check(
      'final_cart_candidates_digest_ck',
      sql`${table.candidateHash} ~ '^[a-f0-9]{64}$' and ${table.candidateHash} = encode(sha256(convert_to(${table.materialJson}, 'UTF8')), 'hex')`,
    ),
    check(
      'final_cart_candidates_material_ck',
      sql`octet_length(${table.materialJson}) between 2 and 2097152 and ${table.materialJson}::jsonb = ${table.encodedCandidate} - 'candidateHash' and (${table.encodedCandidate}->>'candidateHash') is not distinct from ${table.candidateHash}`,
    ),
    ...tenantLegalEntityRlsPolicies('final_cart_candidates_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * The one current Checkout review of an OPEN Cart (E33 #2151, #2154): the exact terms and choices the customer was
 * shown for one revision, with the owner evidence they rest on. Saving another review replaces it; writing it creates
 * no Cart revision and never moves the inactivity clock. It names an exact revision, which must be the Cart's current
 * OPEN one whenever it is written, so a review of a revision that moved on is never taken for the new one.
 */
export const cartCheckoutReviews = commerceCartSchema.table.withRLS(
  'cart_checkout_reviews',
  {
    cartId: uuid('cart_id').notNull(),
    evidence: jsonb('evidence').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    review: jsonb('review').notNull(),
    reviewId: uuid('review_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.cartId], name: 'cart_checkout_reviews_pk' }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.revisionId],
      foreignColumns: [
        cartRevisions.tenantId,
        cartRevisions.legalEntityId,
        cartRevisions.cartId,
        cartRevisions.revisionId,
      ],
      name: 'cart_checkout_reviews_revision_fk',
    }),
    check(
      'cart_checkout_reviews_shape_ck',
      sql`jsonb_typeof(${table.review}) = 'object' and ${table.review}->>'reviewId' = ${table.reviewId}::text and octet_length(${table.review}::text) <= 262144 and jsonb_typeof(${table.evidence}) = 'array' and jsonb_array_length(${table.evidence}) <= 100 and octet_length(${table.evidence}::text) <= 262144`,
    ),
    ...tenantLegalEntityRlsPolicies('cart_checkout_reviews_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * The one frozen direct submission of a Cart (E33 #2107, #2152, #2153, #2154): the exact source candidate of the
 * confirmed revision with every occurrence kept apart, the review the customer confirmed, its evidence, the holder (a
 * Principal or a Guest session, never a stand-in Principal) and the Order Commitment Time T. It is written once,
 * together with the one closing revision of the Cart, and never changed: a retry reads it, it never writes again. The
 * approved `FINAL_CART_CANDIDATE.v1` path is a separate record and a Cart has at most one of the two.
 */
export const cartCheckoutSubmissions = commerceCartSchema.table.withRLS(
  'cart_checkout_submissions',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    candidate: jsonb('candidate').notNull(),
    cartId: uuid('cart_id').notNull(),
    closingRevisionId: uuid('closing_revision_id').notNull(),
    evidence: jsonb('evidence').notNull(),
    holderGuestSessionRef: text('holder_guest_session_ref'),
    holderPrincipalId: uuid('holder_principal_id'),
    legalEntityId: uuid('legal_entity_id').notNull(),
    orderCommitmentTime: timestamp('order_commitment_time', { withTimezone: true }).notNull(),
    review: jsonb('review').notNull(),
    reviewId: uuid('review_id').notNull(),
    scopeKey: text('scope_key').notNull(),
    sourceRevisionId: uuid('source_revision_id').notNull(),
    submissionId: uuid('submission_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.submissionId], name: 'cart_checkout_submissions_pk' }),
    unique('cart_checkout_submissions_cart_uk').on(table.tenantId, table.cartId),
    unique('cart_checkout_submissions_invocation_uk').on(table.tenantId, table.actionInvocationId),
    unique('cart_checkout_submissions_review_uk').on(table.tenantId, table.reviewId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.sourceRevisionId],
      foreignColumns: [
        cartRevisions.tenantId,
        cartRevisions.legalEntityId,
        cartRevisions.cartId,
        cartRevisions.revisionId,
      ],
      name: 'cart_checkout_submissions_source_fk',
    }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.cartId, table.closingRevisionId],
      foreignColumns: [
        cartRevisions.tenantId,
        cartRevisions.legalEntityId,
        cartRevisions.cartId,
        cartRevisions.revisionId,
      ],
      name: 'cart_checkout_submissions_closing_fk',
    }),
    check(
      'cart_checkout_submissions_holder_ck',
      sql`(${table.holderPrincipalId} is not null) <> (${table.holderGuestSessionRef} is not null) and (${table.holderGuestSessionRef} is null or char_length(${table.holderGuestSessionRef}) between 1 and 300) and char_length(${table.scopeKey}) between 1 and 1500`,
    ),
    check(
      'cart_checkout_submissions_shape_ck',
      sql`jsonb_typeof(${table.review}) = 'object' and ${table.review}->>'reviewId' = ${table.reviewId}::text and octet_length(${table.review}::text) <= 262144 and jsonb_typeof(${table.evidence}) = 'array' and jsonb_array_length(${table.evidence}) <= 100 and octet_length(${table.evidence}::text) <= 262144 and jsonb_typeof(${table.candidate}) = 'object' and octet_length(${table.candidate}::text) <= 2097152`,
    ),
    ...tenantLegalEntityRlsPolicies('cart_checkout_submissions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const COMMERCE_CART_BUSINESS_TABLES = [
  finalCartCandidates,
  cartCheckoutReviews,
  cartCheckoutSubmissions,
  carts,
  cartRevisions,
  cartRevisionSelections,
  cartSelectionPreparations,
  cartPriceConfirmations,
  cartRepeatIntents,
  cartDiagnosticRecords,
  populationRoots,
  populationCartVersions,
  populationSelectionRefs,
  populationCartHeads,
  populationGenerationHistory,
] as const;
export const COMMERCE_CART_TABLES = [...COMMERCE_CART_BUSINESS_TABLES, gatewayAssertionRedemptions] as const;
