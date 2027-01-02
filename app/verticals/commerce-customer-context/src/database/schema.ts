import { tenantLegalEntityRlsPolicies, tenantRlsPolicies } from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import {
  boolean,
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { OwnerExecutionOutcome, PrivacyMeasureHandoff } from '@app/privacy/domain/privacy-measure-handoff';

/**
 * Private persistence schema for Commerce Customer Context. Cross-module code must use the
 * generated module APIs and must never import this schema.
 */
export const COMMERCE_CUSTOMER_CONTEXT_SCHEMA_NAME = 'commerce_customer_context';

type DatabaseJsonValue =
  | boolean
  | null
  | number
  | readonly DatabaseJsonValue[]
  | string
  | { readonly [key: string]: DatabaseJsonValue };
type DatabaseJsonObject = Readonly<Record<string, DatabaseJsonValue>>;

export const COMMERCE_CUSTOMER_CONTEXT_TABLE_INVENTORY = [
  'customer_profile_ico_migration_history',
  'saved_address_source_routes',
  'customer_source_route_history',
  'saved_address_source_bindings',
  'saved_address_source_receipts',
  'purchase_proposal_bases',
  'gateway_assertion_redemptions',
  'access_mutation_journal',
  'customer_consent_receipts',
  'demo_newsletter_choices',
  'address_book_reconciliation_receipts',
  'portal_enrollment_attempts',
  'portal_enrollment_owner_operations',
  'counterparty_access_invitations',
  'counterparty_commerce_access_grants',
  'counterparty_invitation_claim_attempts',
  'counterparty_invitation_claim_proofs',
  'counterparty_purchase_limit_defaults',
  'counterparty_purchasing_profiles',
  'commerce_quantity_rule_assignments',
  'commerce_quantity_rule_revisions',
  'customer_address_defaults',
  'customer_commerce_policy_completeness_generations',
  'customer_group_memberships',
  'customer_group_membership_snapshot_proofs',
  'customer_group_membership_source_routes',
  'customer_group_membership_source_receipts',
  'customer_group_lifecycle_periods',
  'customer_group_revisions',
  'customer_group_definition_source_routes',
  'customer_group_definition_source_bindings',
  'customer_group_definition_source_receipts',
  'customer_groups',
  'customer_payment_term_entitlements',
  'customer_payment_term_preferences',
  'payment_term_retirement_reservations',
  'payment_term_policy_revisions',
  'customer_price_group_assignments',
  'customer_profile_aliases',
  'customer_profile_lifecycle_history',
  'customer_profile_source_routes',
  'customer_profile_source_bindings',
  'customer_profile_source_receipts',
  'customer_price_group_assignment_receipts',
  'customer_profiles',
  'customer_profile_ico_assertions',
  'customer_profile_ico_authority',
  'customer_profile_ico_target_inventory',
  'customer_setting_revisions',
  'guest_retail_attributions',
  'guest_sessions',
  'purchase_candidate_evidence',
  'market_bootstrap_policy_candidate_generations',
  'market_bootstrap_policy_candidate_revisions',
  'market_retirement_reservations',
  'party_merge_profile_observations',
  'principal_purchase_limit_overrides',
  'purchase_currency_policy_revisions',
  'purchase_proposal_revisions',
  'approval_hierarchies',
  'approval_routes',
  'purchase_approval_requests',
  'approval_decisions',
  'approval_revalidations',
  'profile_reconciliation_case_members',
  'profile_reconciliation_cases',
  'profile_reconciliation_owner_outcomes',
  'privacy_measure_executions',
  'retail_customer_profiles',
  'retail_portal_profile_binding_history',
  'retail_portal_profile_bindings',
  'retail_portal_permission_grant_transitions',
  'saved_addresses',
  'market_bootstrap_policy_revisions',
] as const;

export const commerceCustomerContextSchema = pgSchema(COMMERCE_CUSTOMER_CONTEXT_SCHEMA_NAME);

/** Global ingress replay evidence, before tenant/LE scope can be trusted. Never stores credentials. */
export const gatewayAssertionRedemptions = commerceCustomerContextSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('ccc_gateway_assertion_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('ccc_gateway_assertion_redemptions_expiry_idx').on(table.expiresAt),
  ],
);

const createdAt = () => timestamp('created_at', { withTimezone: true }).defaultNow().notNull();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).defaultNow().notNull();
const recordedAt = () => timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull();
const effectiveFrom = () => timestamp('effective_from', { withTimezone: true }).notNull();
const effectiveTo = () => timestamp('effective_to', { withTimezone: true });

const operationAttribution = () => ({
  actionInvocationId: uuid('action_invocation_id').notNull(),
  actorPrincipalId: uuid('actor_principal_id').notNull(),
  reason: text('reason'),
  recordedAt: recordedAt(),
});

const scopeColumns = () => ({
  legalEntityId: uuid('legal_entity_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
});

const scopeIdentity = (
  name: string,
  table: Readonly<Record<'tenantId' | 'legalEntityId', AnyPgColumn>>,
  id: AnyPgColumn,
) => unique(name).on(table.tenantId, table.legalEntityId, id);

const scopedPolicies = (prefix: string, table: Readonly<Record<'tenantId' | 'legalEntityId', AnyPgColumn>>) => {
  const predicate = sql`${table.tenantId} = nullif(current_setting('ontos.tenant_id', true), '')::uuid and ${table.legalEntityId} = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`;
  return [
    ...tenantLegalEntityRlsPolicies(prefix, table.tenantId, table.legalEntityId),
    // SECURITY DEFINER owners remain subject to FORCE RLS. PUBLIC is safe here because the
    // runtime role has no raw table grants; it lets an owner routine honor the installed scope.
    pgPolicy(`${prefix}_owner_routine`, {
      for: 'all',
      to: 'public',
      using: predicate,
      withCheck: predicate,
    }),
  ] as const;
};

/**
 * Enrollment is created before a Selling Legal Entity is known.  Keep its owner records
 * Tenant-scoped, and make the tenant-only boundary just as strict as the existing
 * tenant/Legal Entity tables.  The owner routine policy is required because all owner
 * routines run with FORCE ROW LEVEL SECURITY and the runtime has no raw table grants.
 */
const tenantScopedPolicies = (prefix: string, table: Readonly<Record<'tenantId', AnyPgColumn>>) => {
  const predicate = sql`${table.tenantId} = nullif(current_setting('ontos.tenant_id', true), '')::uuid`;
  return [
    ...tenantRlsPolicies(prefix, table.tenantId),
    pgPolicy(`${prefix}_owner_routine`, {
      for: 'all',
      to: 'public',
      using: predicate,
      withCheck: predicate,
    }),
  ] as const;
};

const trimmed = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} = btrim(${column}) and length(${column}) > 0`);

const optionalTrimmed = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} is null or (${column} = btrim(${column}) and length(${column}) > 0)`);

const optionalTrimmedBounded = (name: string, column: AnyPgColumn, maximum: number) =>
  check(name, sql`${column} is null or (${column} = btrim(${column}) and length(${column}) between 1 and ${maximum})`);

const optionalDigest = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} is null or ${column} ~ '^[0-9a-f]{64}$'`);

const positiveRevision = (name: string, revision: AnyPgColumn) => check(name, sql`${revision} > 0`);

const halfOpenPeriod = (name: string, table: Readonly<Record<'effectiveFrom' | 'effectiveTo', AnyPgColumn>>) =>
  check(name, sql`${table.effectiveTo} is null or ${table.effectiveTo} > ${table.effectiveFrom}`);

const policyRevisionColumns = () => ({
  policyRevisionId: uuid('policy_revision_id').defaultRandom().primaryKey(),
  ...scopeColumns(),
  actionInvocationId: uuid('action_invocation_id').notNull(),
  actorPrincipalId: uuid('actor_principal_id').notNull(),
  applicableFrom: timestamp('applicable_from', { withTimezone: true }),
  applicableTo: timestamp('applicable_to', { withTimezone: true }),
  channelId: text('channel_id'),
  commerceMarketId: text('commerce_market_id'),
  effectiveFrom: effectiveFrom(),
  effectiveTo: effectiveTo(),
  idempotencyKey: text('idempotency_key').notNull(),
  lifecycle: text('lifecycle').default('ACTIVE').notNull(),
  reason: text('reason').notNull(),
  recordedAt: recordedAt(),
  scopeKind: text('scope_kind').notNull(),
  storefrontId: text('storefront_id'),
});

const policyScopeConstraint = (
  name: string,
  table: Readonly<Record<'scopeKind' | 'channelId' | 'commerceMarketId' | 'storefrontId', AnyPgColumn>>,
) =>
  check(
    name,
    sql`(${table.scopeKind} = 'SELLER' and ${table.channelId} is null and ${table.commerceMarketId} is null and ${table.storefrontId} is null) or (${table.scopeKind} = 'CHANNEL_SELLER' and ${table.channelId} is not null and ${table.commerceMarketId} is null and ${table.storefrontId} is null) or (${table.scopeKind} = 'MARKET_CHANNEL_SELLER' and ${table.channelId} is not null and ${table.commerceMarketId} is not null and ${table.storefrontId} is null) or (${table.scopeKind} = 'STOREFRONT_MARKET_CHANNEL_SELLER' and ${table.channelId} is not null and ${table.commerceMarketId} is not null and ${table.storefrontId} is not null) or (${table.scopeKind} = 'STOREFRONT_CHANNEL_SELLER' and ${table.channelId} is not null and ${table.commerceMarketId} is null and ${table.storefrontId} is not null)`,
  );

const policyRevisionConstraints = (
  prefix: string,
  table: Readonly<
    Record<
      | 'tenantId'
      | 'legalEntityId'
      | 'policyRevisionId'
      | 'scopeKind'
      | 'channelId'
      | 'commerceMarketId'
      | 'storefrontId'
      | 'effectiveFrom'
      | 'effectiveTo'
      | 'applicableFrom'
      | 'applicableTo'
      | 'lifecycle'
      | 'idempotencyKey'
      | 'reason',
      AnyPgColumn
    >
  >,
) =>
  [
    scopeIdentity(`${prefix}_scope_id_uk`, table, table.policyRevisionId),
    unique(`${prefix}_idempotency_uk`).on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    policyScopeConstraint(`${prefix}_scope_ck`, table),
    halfOpenPeriod(`${prefix}_period_ck`, table),
    check(
      `${prefix}_applicability_ck`,
      sql`(${table.lifecycle} <> 'ACTIVE' or ${table.applicableFrom} is not null) and ((${table.applicableFrom} is null and ${table.applicableTo} is null) or (${table.applicableFrom} >= ${table.effectiveFrom} and (${table.effectiveTo} is null or ${table.applicableFrom} < ${table.effectiveTo}) and (${table.applicableTo} is null or (${table.applicableTo} >= ${table.applicableFrom} and (${table.effectiveTo} is null or ${table.applicableTo} <= ${table.effectiveTo})))))`,
    ),
    check(`${prefix}_lifecycle_ck`, sql`${table.lifecycle} in ('SCHEDULED', 'ACTIVE', 'RETIRED')`),
    optionalTrimmed(`${prefix}_channel_ck`, table.channelId),
    optionalTrimmed(`${prefix}_market_ck`, table.commerceMarketId),
    optionalTrimmed(`${prefix}_storefront_ck`, table.storefrontId),
    trimmed(`${prefix}_idempotency_ck`, table.idempotencyKey),
    trimmed(`${prefix}_reason_ck`, table.reason),
    ...scopedPolicies(`${prefix}_rls`, table),
  ] as const;

/** Immutable, explicit notice acknowledgement; no provider token or customer email is retained. */
export const customerConsentReceipts = commerceCustomerContextSchema.table.withRLS(
  'customer_consent_receipts',
  {
    ...scopeColumns(),
    receipt: jsonb('receipt').$type<DatabaseJsonObject>().notNull(),
    receiptId: uuid('receipt_id').primaryKey(),
  },
  (table) => [
    unique('ccc_consent_receipt_scope_identity_uk').on(table.tenantId, table.legalEntityId, table.receiptId),
    check(
      'ccc_consent_receipt_object_ck',
      sql`jsonb_typeof(${table.receipt}) = 'object' and length(${table.receipt}::text) <= 12000 and ${table.receipt}->>'requestId' = ${table.receiptId}::text`,
    ),
    ...scopedPolicies('ccc_consent_receipt_scope', table),
  ],
);

/** One current demo newsletter decision per tenant, controller and Party. */
export const demoNewsletterChoices = commerceCustomerContextSchema.table.withRLS(
  'demo_newsletter_choices',
  {
    ...scopeColumns(),
    changedAt: timestamp('changed_at', { withTimezone: true }).defaultNow().notNull(),
    decision: text('decision').notNull(),
    lastRequestId: uuid('last_request_id').notNull(),
    noticeVersion: text('notice_version').notNull(),
    partyId: uuid('party_id').notNull(),
    revision: integer('revision').default(1).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.partyId],
      name: 'ccc_demo_newsletter_choice_scope_party_pk',
    }),
    check('ccc_demo_newsletter_choice_decision_ck', sql`${table.decision} in ('GRANTED', 'WITHDRAWN')`),
    check('ccc_demo_newsletter_choice_revision_ck', sql`${table.revision} >= 1`),
    check('ccc_demo_newsletter_choice_notice_ck', sql`${table.noticeVersion} = 'demo-newsletter.cs.v1'`),
    ...scopedPolicies('ccc_demo_newsletter_choice_scope', table),
  ],
);

/** Durable Tenant-scoped correlation for one exact Commerce Portal onboarding intent. */
export const portalEnrollmentAttempts = commerceCustomerContextSchema.table.withRLS(
  'portal_enrollment_attempts',
  {
    authenticationNamespaceId: text('authentication_namespace_id'),
    compositionRevision: text('composition_revision').notNull(),
    /** Latest explicitly admitted continuation release; null until the first re-admission. */
    continuationCompositionRevision: text('continuation_composition_revision'),
    createdAt: createdAt(),
    createdByPrincipalId: uuid('created_by_principal_id').notNull(),
    intentDigest: text('intent_digest').notNull(),
    intentKey: text('intent_key').notNull(),
    invitationId: uuid('invitation_id'),
    journey: text('journey').notNull(),
    lastFailureCode: text('last_failure_code'),
    lastFailureReason: text('last_failure_reason'),
    lastOwnerInvocationId: uuid('last_owner_invocation_id'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    leaseOwner: text('lease_owner'),
    leaseToken: uuid('lease_token'),
    /** The Action invocation that created the Attempt; later owner calls act for the subject it ran under. */
    originatorActionInvocationId: uuid('originator_action_invocation_id'),
    portalEnrollmentAttemptId: uuid('portal_enrollment_attempt_id').defaultRandom().primaryKey(),
    providerSubjectId: text('provider_subject_id'),
    /** Immutable, credential-free registration intent; final contacts belong to Party Registry. */
    retailRegistration: jsonb('retail_registration').$type<DatabaseJsonObject>(),
    revision: integer('revision').default(1).notNull(),
    state: text('state').default('IN_PROGRESS').notNull(),
    /**
     * Immutable trusted origin of the storefront the customer started on. Every verification mail of the Attempt,
     * including a background re-send, links back to it; the realm rebases only onto a trusted origin.
     */
    storefrontOrigin: text('storefront_origin'),
    subjectType: text('subject_type'),
    /** While this stands in the future one replica owns this Attempt's sweep; it expires on its own. */
    sweepClaimedUntil: timestamp('sweep_claimed_until', { withTimezone: true }),
    /**
     * The approved composition the sweep count was spent under. A new release can fix what the sweeps
     * kept halting on, so it starts the budget over just as a moved revision does.
     */
    sweepCompositionRevision: text('sweep_composition_revision'),
    /** How many fruitless continuation sweeps this Attempt has had while standing at `sweepRevision`. */
    sweepCount: integer('sweep_count').default(0).notNull(),
    /** The revision the sweep count was spent against; a different one starts the budget over. */
    sweepRevision: integer('sweep_revision'),
    targetLegalEntityId: uuid('target_legal_entity_id'),
    targetResourceId: text('target_resource_id'),
    tenantId: uuid('tenant_id').notNull(),
    terminatedAt: timestamp('terminated_at', { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('ccc_portal_enrollment_attempts_scope_id_uk').on(table.tenantId, table.portalEnrollmentAttemptId),
    unique('ccc_portal_enrollment_attempts_intent_uk').on(table.tenantId, table.intentKey),
    check(
      'ccc_portal_enrollment_attempts_journey_ck',
      sql`${table.journey} in ('RETAIL_SELF_ENROLLMENT', 'COUNTERPARTY_INVITATION', 'EXISTING_ACCOUNT')`,
    ),
    check(
      'ccc_retail_registration_object_ck',
      sql`${table.retailRegistration} is null or (${table.journey} = 'RETAIL_SELF_ENROLLMENT' and jsonb_typeof(${table.retailRegistration}) = 'object' and length(${table.retailRegistration}::text) <= 2000 and ${table.retailRegistration} ? 'displayName' and ${table.retailRegistration} ? 'email' and ${table.retailRegistration} - ARRAY['displayName', 'email', 'phone', 'company'] = '{}'::jsonb and (not (${table.retailRegistration} ? 'company') or (jsonb_typeof(${table.retailRegistration}->'company') = 'object' and ${table.retailRegistration}->'company' ? 'name' and ${table.retailRegistration}->'company' ? 'ico')))`,
    ),
    check(
      'ccc_portal_enrollment_attempts_storefront_origin_ck',
      sql`${table.storefrontOrigin} is null or (length(${table.storefrontOrigin}) <= 300 and ${table.storefrontOrigin} ~ '^https?://[^/?#@[:space:]]+$')`,
    ),
    check(
      'ccc_portal_enrollment_attempts_intent_key_ck',
      sql`${table.intentKey} = btrim(${table.intentKey}) and length(${table.intentKey}) between 1 and 300`,
    ),
    check('ccc_portal_enrollment_attempts_digest_ck', sql`${table.intentDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      'ccc_portal_enrollment_attempts_composition_revision_ck',
      sql`${table.compositionRevision} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'ccc_enrollment_continuation_composition_ck',
      sql`${table.continuationCompositionRevision} is null or ${table.continuationCompositionRevision} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'ccc_portal_enrollment_attempts_state_ck',
      sql`${table.state} in ('IN_PROGRESS', 'VERIFICATION_REQUIRED', 'COMPLETE', 'RECONCILIATION_REQUIRED', 'TERMINATED', 'FAILED')`,
    ),
    positiveRevision('ccc_portal_enrollment_attempts_revision_ck', table.revision),
    check(
      'ccc_portal_enrollment_attempts_subject_ck',
      sql`(${table.authenticationNamespaceId} is null and ${table.subjectType} is null and ${table.providerSubjectId} is null) or (${table.authenticationNamespaceId} is not null and ${table.subjectType} = 'user' and ${table.providerSubjectId} is not null)`,
    ),
    check(
      'ccc_portal_enrollment_attempts_lease_ck',
      sql`(${table.leaseOwner} is null and ${table.leaseToken} is null and ${table.leaseExpiresAt} is null) or (${table.leaseOwner} is not null and ${table.leaseToken} is not null and ${table.leaseExpiresAt} is not null)`,
    ),
    check(
      'ccc_portal_enrollment_attempts_termination_ck',
      sql`(${table.state} = 'TERMINATED' and ${table.terminatedAt} is not null) or (${table.state} <> 'TERMINATED' and ${table.terminatedAt} is null)`,
    ),
    check(
      'ccc_portal_enrollment_attempts_namespace_ck',
      sql`${table.authenticationNamespaceId} is null or (${table.authenticationNamespaceId} = btrim(${table.authenticationNamespaceId}) and length(${table.authenticationNamespaceId}) between 1 and 200)`,
    ),
    check(
      'ccc_portal_enrollment_attempts_provider_subject_ck',
      sql`${table.providerSubjectId} is null or length(${table.providerSubjectId}) between 1 and 500`,
    ),
    optionalTrimmedBounded('ccc_portal_enrollment_attempts_target_resource_ck', table.targetResourceId, 300),
    optionalTrimmedBounded('ccc_portal_enrollment_attempts_failure_code_ck', table.lastFailureCode, 300),
    optionalTrimmedBounded('ccc_portal_enrollment_attempts_failure_reason_ck', table.lastFailureReason, 500),
    optionalTrimmedBounded('ccc_portal_enrollment_attempts_lease_owner_ck', table.leaseOwner, 300),
    ...tenantScopedPolicies('ccc_portal_enrollment_attempts_scope', table),
  ],
);

/**
 * One immutable owner transition identity with safe result metadata.  This is a journal of
 * correlations and outcomes, never a payload cache: provider credentials and unrestricted
 * owner responses are intentionally not represented by this table.
 */
export const portalEnrollmentOwnerOperations = commerceCustomerContextSchema.table.withRLS(
  'portal_enrollment_owner_operations',
  {
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: createdAt(),
    failureCode: text('failure_code'),
    failureReason: text('failure_reason'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    leaseOwner: text('lease_owner'),
    leaseToken: uuid('lease_token'),
    outcomeCode: text('outcome_code'),
    ownerInvocationId: uuid('owner_invocation_id').notNull(),
    ownerModuleKey: text('owner_module_key').notNull(),
    portalEnrollmentAttemptId: uuid('portal_enrollment_attempt_id').notNull(),
    portalEnrollmentOwnerOperationId: uuid('portal_enrollment_owner_operation_id').defaultRandom().primaryKey(),
    reconciliationRef: uuid('reconciliation_ref'),
    requestDigest: text('request_digest').notNull(),
    required: boolean('required').default(true).notNull(),
    resultDigest: text('result_digest'),
    resultReference: text('result_reference'),
    revision: integer('revision').default(1).notNull(),
    status: text('status').default('IN_PROGRESS').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    transitionKey: text('transition_key').notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('ccc_portal_enrollment_owner_operations_scope_id_uk').on(
      table.tenantId,
      table.portalEnrollmentOwnerOperationId,
    ),
    unique('ccc_portal_enrollment_owner_operations_transition_uk').on(
      table.tenantId,
      table.portalEnrollmentAttemptId,
      table.ownerModuleKey,
      table.transitionKey,
    ),
    unique('ccc_portal_enrollment_owner_operations_invocation_uk').on(
      table.tenantId,
      table.portalEnrollmentAttemptId,
      table.ownerInvocationId,
    ),
    foreignKey({
      columns: [table.tenantId, table.portalEnrollmentAttemptId],
      foreignColumns: [portalEnrollmentAttempts.tenantId, portalEnrollmentAttempts.portalEnrollmentAttemptId],
      name: 'ccc_portal_enrollment_owner_operations_attempt_fk',
    }).onDelete('restrict'),
    check(
      'ccc_portal_enrollment_owner_operations_module_ck',
      sql`${table.ownerModuleKey} = btrim(${table.ownerModuleKey}) and length(${table.ownerModuleKey}) between 1 and 200`,
    ),
    check(
      'ccc_portal_enrollment_owner_operations_transition_ck',
      sql`${table.transitionKey} = btrim(${table.transitionKey}) and length(${table.transitionKey}) between 1 and 300`,
    ),
    check('ccc_portal_enrollment_owner_operations_digest_ck', sql`${table.requestDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      'ccc_portal_enrollment_owner_operations_status_ck',
      sql`${table.status} in ('IN_PROGRESS', 'SUCCEEDED', 'FAILED', 'INDETERMINATE', 'RECONCILIATION_REQUIRED')`,
    ),
    positiveRevision('ccc_portal_enrollment_owner_operations_revision_ck', table.revision),
    check(
      'ccc_portal_enrollment_owner_operations_lease_ck',
      sql`(${table.leaseOwner} is null and ${table.leaseToken} is null and ${table.leaseExpiresAt} is null) or (${table.leaseOwner} is not null and ${table.leaseToken} is not null and ${table.leaseExpiresAt} is not null)`,
    ),
    check(
      'ccc_portal_enrollment_owner_operations_completed_ck',
      sql`(${table.status} in ('SUCCEEDED', 'FAILED', 'INDETERMINATE', 'RECONCILIATION_REQUIRED') and ${table.completedAt} is not null) or (${table.status} = 'IN_PROGRESS' and ${table.completedAt} is null)`,
    ),
    optionalTrimmedBounded('ccc_portal_enrollment_owner_operations_result_ref_ck', table.resultReference, 300),
    check(
      'ccc_portal_enrollment_owner_operations_reconciliation_ref_ck',
      sql`${table.reconciliationRef} is null or ${table.reconciliationRef} <> ${table.ownerInvocationId}`,
    ),
    optionalDigest('ccc_portal_enrollment_owner_operations_result_digest_ck', table.resultDigest),
    optionalTrimmedBounded('ccc_portal_enrollment_owner_operations_outcome_ck', table.outcomeCode, 300),
    optionalTrimmedBounded('ccc_portal_enrollment_owner_operations_failure_code_ck', table.failureCode, 300),
    optionalTrimmedBounded('ccc_portal_enrollment_owner_operations_failure_reason_ck', table.failureReason, 500),
    optionalTrimmedBounded('ccc_portal_enrollment_owner_operations_lease_owner_ck', table.leaseOwner, 300),
    ...tenantScopedPolicies('ccc_portal_enrollment_owner_operations_scope', table),
  ],
);

/** Internal identity/lifecycle row shared by the two concrete profile resources. */
export const customerProfiles = commerceCustomerContextSchema.table.withRLS(
  'customer_profiles',
  {
    customerProfileId: uuid('customer_profile_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    createdAt: createdAt(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    /** Internal remark of the source that created the profile; never shown to the customer. */
    note: text('note'),
    profileKind: text('profile_kind').notNull(),
    revision: integer('revision').default(1).notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    scopeIdentity('ccc_profiles_scope_id_uk', table, table.customerProfileId),
    unique('ccc_profiles_tenant_id_uk').on(table.tenantId, table.customerProfileId),
    check('ccc_profiles_kind_ck', sql`${table.profileKind} in ('RETAIL', 'COUNTERPARTY')`),
    check('ccc_profiles_lifecycle_ck', sql`${table.lifecycle} in ('ACTIVE', 'SUSPENDED', 'ARCHIVED')`),
    positiveRevision('ccc_profiles_revision_ck', table.revision),
    optionalTrimmedBounded('ccc_profiles_note_ck', table.note, 2000),
    ...scopedPolicies('ccc_profiles_scope', table),
  ],
);

/** Monotonic aggregate revision, including meaningful transitions to absence. */
export const customerSettingRevisions = commerceCustomerContextSchema.table.withRLS(
  'customer_setting_revisions',
  {
    customerSettingRevisionId: uuid('customer_setting_revision_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    currentRevision: integer('current_revision').default(0).notNull(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    lastActionInvocationId: uuid('last_action_invocation_id'),
    settingKind: text('setting_kind').notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    scopeIdentity('ccc_setting_revisions_scope_id_uk', table, table.customerSettingRevisionId),
    unique('ccc_setting_revisions_profile_kind_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.customerProfileId,
      table.settingKind,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_setting_revisions_profile_fk',
    }).onDelete('restrict'),
    check(
      'ccc_setting_revisions_kind_ck',
      sql`${table.settingKind} in ('ADDRESS_DEFAULTS', 'GROUP_MEMBERSHIP', 'PAYMENT_TERMS', 'PRICE_GROUP')`,
    ),
    check('ccc_setting_revisions_revision_ck', sql`${table.currentRevision} >= 0`),
    ...scopedPolicies('ccc_setting_revisions_scope', table),
  ],
);

const retailCustomerProfiles = commerceCustomerContextSchema.table.withRLS(
  'retail_customer_profiles',
  {
    retailCustomerProfileId: uuid('retail_customer_profile_id').primaryKey(),
    ...scopeColumns(),
    attributionKind: text('attribution_kind').default('AUTHENTICATED').notNull(),
    createdAt: createdAt(),
    partyResourceId: text('party_resource_id').notNull(),
    partyResourceRevision: text('party_resource_revision'),
  },
  (table) => [
    scopeIdentity('ccc_retail_profiles_scope_id_uk', table, table.retailCustomerProfileId),
    unique('ccc_retail_profiles_business_key_uk').on(table.tenantId, table.legalEntityId, table.partyResourceId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.retailCustomerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_retail_profiles_parent_fk',
    }).onDelete('restrict'),
    trimmed('ccc_retail_profiles_party_ref_ck', table.partyResourceId),
    optionalTrimmed('ccc_retail_profiles_party_revision_ck', table.partyResourceRevision),
    check(
      'ccc_retail_profiles_attribution_ck',
      sql`${table.attributionKind} in ('AUTHENTICATED', 'GUEST_ACCEPTANCE', 'RECONCILED')`,
    ),
    ...scopedPolicies('ccc_retail_profiles_scope', table),
  ],
);

export const counterpartyPurchasingProfiles = commerceCustomerContextSchema.table.withRLS(
  'counterparty_purchasing_profiles',
  {
    counterpartyPurchasingProfileId: uuid('counterparty_purchasing_profile_id').primaryKey(),
    ...scopeColumns(),
    counterpartyResourceId: text('counterparty_resource_id').notNull(),
    counterpartyResourceRevision: text('counterparty_resource_revision'),
    createdAt: createdAt(),
    customerRoleResourceId: text('customer_role_resource_id'),
    customerRoleResourceRevision: text('customer_role_resource_revision'),
    vatPayer: boolean('vat_payer'),
    vatPayerObservedAt: timestamp('vat_payer_observed_at', { withTimezone: true }),
  },
  (table) => [
    scopeIdentity('ccc_counterparty_profiles_scope_id_uk', table, table.counterpartyPurchasingProfileId),
    unique('ccc_counterparty_profiles_tenant_id_uk').on(table.tenantId, table.counterpartyPurchasingProfileId),
    unique('ccc_counterparty_profiles_business_key_uk').on(table.tenantId, table.counterpartyResourceId),
    foreignKey({
      columns: [table.tenantId, table.counterpartyPurchasingProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.customerProfileId],
      name: 'ccc_counterparty_profiles_parent_fk',
    }).onDelete('restrict'),
    trimmed('ccc_counterparty_profiles_counterparty_ref_ck', table.counterpartyResourceId),
    optionalTrimmed('ccc_counterparty_profiles_counterparty_revision_ck', table.counterpartyResourceRevision),
    optionalTrimmed('ccc_counterparty_profiles_role_ref_ck', table.customerRoleResourceId),
    optionalTrimmed('ccc_counterparty_profiles_role_revision_ck', table.customerRoleResourceRevision),
    ...scopedPolicies('ccc_counterparty_profiles_scope', table),
  ],
);

export const customerProfileLifecycleHistory = commerceCustomerContextSchema.table.withRLS(
  'customer_profile_lifecycle_history',
  {
    lifecycleHistoryId: uuid('lifecycle_history_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    fromLifecycle: text('from_lifecycle'),
    revision: integer('revision').notNull(),
    toLifecycle: text('to_lifecycle').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_profile_history_scope_id_uk', table, table.lifecycleHistoryId),
    unique('ccc_profile_history_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.customerProfileId,
      table.revision,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_profile_history_profile_fk',
    }).onDelete('restrict'),
    positiveRevision('ccc_profile_history_revision_ck', table.revision),
    check(
      'ccc_profile_history_from_state_ck',
      sql`${table.fromLifecycle} is null or ${table.fromLifecycle} in ('ACTIVE', 'SUSPENDED', 'ARCHIVED')`,
    ),
    check('ccc_profile_history_to_state_ck', sql`${table.toLifecycle} in ('ACTIVE', 'SUSPENDED', 'ARCHIVED')`),
    optionalTrimmed('ccc_profile_history_reason_ck', table.reason),
    ...scopedPolicies('ccc_profile_history_scope', table),
  ],
);

export const retailPortalProfileBindings = commerceCustomerContextSchema.table.withRLS(
  'retail_portal_profile_bindings',
  {
    retailPortalProfileBindingId: uuid('retail_portal_profile_binding_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    authBindingId: uuid('auth_binding_id').notNull(),
    authorizationOperation: text('authorization_operation').default('grant').notNull(),
    authorizationState: text('authorization_state').default('ACTIVE').notNull(),
    createdAt: createdAt(),
    enrollmentEvidenceRef: text('enrollment_evidence_ref').notNull(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    principalId: uuid('principal_id').notNull(),
    retailCustomerProfileId: uuid('retail_customer_profile_id').notNull(),
    revision: integer('revision').default(1).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    updatedAt: updatedAt(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_portal_bindings_scope_id_uk', table, table.retailPortalProfileBindingId),
    uniqueIndex('ccc_portal_bindings_current_profile_principal_uk')
      .on(table.tenantId, table.legalEntityId, table.retailCustomerProfileId, table.principalId)
      .where(sql`${table.lifecycle} = 'ACTIVE'`),
    // One Principal's own ACTIVE bindings in a company, before any profile is known (`GET /storefront/v1/me`).
    index('ccc_portal_bindings_principal_active_idx')
      .on(table.tenantId, table.legalEntityId, table.principalId)
      .where(sql`${table.lifecycle} = 'ACTIVE'`),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.retailCustomerProfileId],
      foreignColumns: [
        retailCustomerProfiles.tenantId,
        retailCustomerProfiles.legalEntityId,
        retailCustomerProfiles.retailCustomerProfileId,
      ],
      name: 'ccc_portal_bindings_profile_fk',
    }).onDelete('restrict'),
    check(
      'ccc_portal_bindings_lifecycle_ck',
      sql`${table.lifecycle} in ('ACTIVE', 'REVOKED') and ((${table.lifecycle} = 'ACTIVE' and ${table.revokedAt} is null) or (${table.lifecycle} = 'REVOKED' and ${table.revokedAt} is not null))`,
    ),
    check(
      'ccc_portal_bindings_authorization_operation_ck',
      sql`${table.authorizationOperation} in ('grant', 'revoke')`,
    ),
    check(
      'ccc_portal_bindings_authorization_state_ck',
      sql`(${table.lifecycle} = 'ACTIVE' and ${table.authorizationOperation} = 'grant' and ${table.authorizationState} = 'ACTIVE') or (${table.lifecycle} = 'REVOKED' and ${table.authorizationOperation} = 'revoke' and ${table.authorizationState} = 'REVOKED')`,
    ),
    positiveRevision('ccc_portal_bindings_revision_ck', table.revision),
    trimmed('ccc_portal_bindings_enrollment_evidence_ck', table.enrollmentEvidenceRef),
    optionalTrimmed('ccc_portal_bindings_reason_ck', table.reason),
    ...scopedPolicies('ccc_portal_bindings_scope', table),
  ],
);

/** Immutable evidence for every enrollment, revocation, and recovery transition. */
export const retailPortalProfileBindingHistory = commerceCustomerContextSchema.table.withRLS(
  'retail_portal_profile_binding_history',
  {
    retailPortalProfileBindingHistoryId: uuid('retail_portal_profile_binding_history_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    enrollmentEvidenceRef: text('enrollment_evidence_ref').notNull(),
    fromLifecycle: text('from_lifecycle'),
    retailPortalProfileBindingId: uuid('retail_portal_profile_binding_id').notNull(),
    revision: integer('revision').notNull(),
    toLifecycle: text('to_lifecycle').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_portal_binding_history_scope_id_uk', table, table.retailPortalProfileBindingHistoryId),
    unique('ccc_portal_binding_history_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.retailPortalProfileBindingId,
      table.revision,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.retailPortalProfileBindingId],
      foreignColumns: [
        retailPortalProfileBindings.tenantId,
        retailPortalProfileBindings.legalEntityId,
        retailPortalProfileBindings.retailPortalProfileBindingId,
      ],
      name: 'ccc_portal_binding_history_binding_fk',
    }).onDelete('restrict'),
    positiveRevision('ccc_portal_binding_history_revision_ck', table.revision),
    check(
      'ccc_portal_binding_history_from_ck',
      sql`${table.fromLifecycle} is null or ${table.fromLifecycle} in ('ACTIVE', 'REVOKED')`,
    ),
    check('ccc_portal_binding_history_to_ck', sql`${table.toLifecycle} in ('ACTIVE', 'REVOKED')`),
    trimmed('ccc_portal_binding_history_evidence_ck', table.enrollmentEvidenceRef),
    optionalTrimmed('ccc_portal_binding_history_reason_ck', table.reason),
    ...scopedPolicies('ccc_portal_binding_history_scope', table),
  ],
);

/**
 * Retail Portal Permission Grants (#325) as their own append-only history: one row per transition of one atomic
 * code through one activation of a binding (`binding_revision`). The latest revision is the current fact. A binding
 * transition rewrites nothing here, and a recovered binding is a new activation that holds nothing.
 */
export const retailPortalPermissionGrantTransitions = commerceCustomerContextSchema.table.withRLS(
  'retail_portal_permission_grant_transitions',
  {
    retailPortalPermissionGrantTransitionId: uuid('retail_portal_permission_grant_transition_id')
      .defaultRandom()
      .primaryKey(),
    ...scopeColumns(),
    authority: text('authority').notNull(),
    bindingRevision: integer('binding_revision').notNull(),
    catalogRevision: text('catalog_revision').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    permissionCode: text('permission_code').notNull(),
    retailPortalProfileBindingId: uuid('retail_portal_profile_binding_id').notNull(),
    revision: integer('revision').notNull(),
    transition: text('transition').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_portal_permission_grants_scope_id_uk', table, table.retailPortalPermissionGrantTransitionId),
    unique('ccc_portal_permission_grants_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.retailPortalProfileBindingId,
      table.bindingRevision,
      table.permissionCode,
      table.revision,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.retailPortalProfileBindingId],
      foreignColumns: [
        retailPortalProfileBindings.tenantId,
        retailPortalProfileBindings.legalEntityId,
        retailPortalProfileBindings.retailPortalProfileBindingId,
      ],
      name: 'ccc_portal_permission_grants_binding_fk',
    }).onDelete('restrict'),
    positiveRevision('ccc_portal_permission_grants_revision_ck', table.revision),
    positiveRevision('ccc_portal_permission_grants_binding_revision_ck', table.bindingRevision),
    check(
      'ccc_portal_permission_grants_code_ck',
      sql`${table.permissionCode} in ('retail.profile.read', 'retail.settings.payment_term_preference.manage', 'retail.address_book.use', 'retail.address_book.manage', 'retail.history.read', 'retail.repeat_order', 'retail.cart.read', 'retail.cart.prepare', 'retail.purchase.submit', 'retail.aftercare.read', 'retail.claim.create', 'retail.consent.manage', 'retail.notifications.manage')`,
    ),
    check(
      'ccc_portal_permission_grants_transition_ck',
      sql`${table.transition} = 'GRANTED' or (${table.transition} = 'REVOKED' and ${table.authority} = 'ADMINISTRATION')`,
    ),
    check(
      'ccc_portal_permission_grants_authority_ck',
      sql`${table.authority} in ('ENROLLMENT_BIND', 'ADMINISTRATION', 'MIGRATED_BASELINE')`,
    ),
    trimmed('ccc_portal_permission_grants_catalog_ck', table.catalogRevision),
    optionalTrimmed('ccc_portal_permission_grants_reason_ck', table.reason),
    ...scopedPolicies('ccc_portal_permission_grants_scope', table),
  ],
);

export const profileReconciliationCases = commerceCustomerContextSchema.table.withRLS(
  'profile_reconciliation_cases',
  {
    profileReconciliationCaseId: uuid('profile_reconciliation_case_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id'),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    canonicalizationEvidence: jsonb('canonicalization_evidence').$type<DatabaseJsonObject>().notNull(),
    canonicalPartyResourceId: text('canonical_party_resource_id').notNull(),
    canonicalProfileId: uuid('canonical_profile_id'),
    collidingProfileId: uuid('colliding_profile_id').notNull(),
    lastProcessedEventVersion: bigint('last_processed_event_version', { mode: 'bigint' }).default(0n).notNull(),
    lifecycle: text('lifecycle').default('OPEN').notNull(),
    mergeResourceId: text('merge_resource_id').notNull(),
    ownerOutcomes: jsonb('owner_outcomes').$type<readonly DatabaseJsonObject[]>().default([]).notNull(),
    profileKind: text('profile_kind').notNull(),
    reason: text('reason'),
    recordedAt: recordedAt(),
    resolutionKind: text('resolution_kind'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resultingState: text('resulting_state'),
    revision: integer('revision').default(1).notNull(),
    sourceCorrelationRef: text('source_correlation_ref').notNull(),
    sourceDomainEventId: uuid('source_domain_event_id'),
    sourceMessageId: uuid('source_message_id'),
    sourceProfileId: uuid('source_profile_id').notNull(),
    targetSubject: jsonb('target_subject').$type<DatabaseJsonObject>().notNull(),
    trigger: text('trigger').notNull(),
  },
  (table) => [
    scopeIdentity('ccc_reconciliation_scope_id_uk', table, table.profileReconciliationCaseId),
    uniqueIndex('ccc_reconciliation_open_pair_uk')
      .on(table.tenantId, table.legalEntityId, table.sourceProfileId, table.collidingProfileId, table.mergeResourceId)
      .where(sql`${table.lifecycle} in ('OPEN', 'BLOCKED', 'READY_TO_COMPLETE')`),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.sourceProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_reconciliation_source_profile_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.collidingProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_reconciliation_collision_profile_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.canonicalProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_reconciliation_canonical_profile_fk',
    }).onDelete('restrict'),
    check('ccc_reconciliation_distinct_profiles_ck', sql`${table.sourceProfileId} <> ${table.collidingProfileId}`),
    check('ccc_reconciliation_kind_ck', sql`${table.profileKind} in ('RETAIL', 'COUNTERPARTY')`),
    check(
      'ccc_reconciliation_lifecycle_ck',
      sql`${table.lifecycle} in ('OPEN', 'BLOCKED', 'READY_TO_COMPLETE', 'COMPLETED')`,
    ),
    check(
      'ccc_reconciliation_resolution_ck',
      sql`(${table.lifecycle} in ('OPEN', 'BLOCKED', 'READY_TO_COMPLETE') and ${table.resolutionKind} is null and ${table.canonicalProfileId} is null and ${table.resultingState} is null and ${table.resolvedAt} is null) or (${table.lifecycle} = 'COMPLETED' and ${table.resolutionKind} = 'SELECT_CANONICAL' and ${table.canonicalProfileId} is not null and ${table.resultingState} in ('ACTIVE', 'SUSPENDED', 'ARCHIVED') and ${table.resolvedAt} is not null)`,
    ),
    trimmed('ccc_reconciliation_party_ref_ck', table.canonicalPartyResourceId),
    trimmed('ccc_reconciliation_merge_ref_ck', table.mergeResourceId),
    trimmed('ccc_reconciliation_correlation_ck', table.sourceCorrelationRef),
    check(
      'ccc_reconciliation_trigger_ck',
      sql`${table.trigger} in ('PARTY_ALIAS', 'COUNTERPARTY_ALIAS', 'CREATE_COLLISION', 'IMPORT_CORRELATION')`,
    ),
    check('ccc_reconciliation_target_subject_ck', sql`jsonb_typeof(${table.targetSubject}) = 'object'`),
    check(
      'ccc_reconciliation_canonicalization_evidence_ck',
      sql`jsonb_typeof(${table.canonicalizationEvidence}) = 'object'`,
    ),
    check('ccc_reconciliation_owner_outcomes_ck', sql`jsonb_typeof(${table.ownerOutcomes}) = 'array'`),
    check('ccc_reconciliation_event_version_ck', sql`${table.lastProcessedEventVersion} >= 0`),
    check(
      'ccc_reconciliation_causation_ck',
      sql`(${table.actionInvocationId} is not null and ${table.sourceDomainEventId} is null and ${table.sourceMessageId} is null) or (${table.actionInvocationId} is null and ${table.sourceDomainEventId} is not null and ${table.sourceMessageId} is not null)`,
    ),
    positiveRevision('ccc_reconciliation_revision_ck', table.revision),
    optionalTrimmed('ccc_reconciliation_reason_ck', table.reason),
    ...scopedPolicies('ccc_reconciliation_scope', table),
  ],
);

/** Ordered membership preserves every conflicting profile; source/collision columns on the case
 * remain the compatibility pair used by the initial schema. */
const profileReconciliationCaseMembers = commerceCustomerContextSchema.table.withRLS(
  'profile_reconciliation_case_members',
  {
    profileReconciliationCaseMemberId: uuid('profile_reconciliation_case_member_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    createdAt: createdAt(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    memberPosition: integer('member_position').notNull(),
    observedLifecycle: text('observed_lifecycle').notNull(),
    profileReconciliationCaseId: uuid('profile_reconciliation_case_id').notNull(),
  },
  (table) => [
    scopeIdentity('ccc_reconciliation_members_scope_id_uk', table, table.profileReconciliationCaseMemberId),
    unique('ccc_reconciliation_members_profile_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.profileReconciliationCaseId,
      table.customerProfileId,
    ),
    unique('ccc_reconciliation_members_position_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.profileReconciliationCaseId,
      table.memberPosition,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.profileReconciliationCaseId],
      foreignColumns: [
        profileReconciliationCases.tenantId,
        profileReconciliationCases.legalEntityId,
        profileReconciliationCases.profileReconciliationCaseId,
      ],
      name: 'ccc_reconciliation_members_case_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_reconciliation_members_profile_fk',
    }).onDelete('restrict'),
    check('ccc_reconciliation_members_position_ck', sql`${table.memberPosition} >= 0`),
    check(
      'ccc_reconciliation_members_lifecycle_ck',
      sql`${table.observedLifecycle} in ('ACTIVE', 'SUSPENDED', 'ARCHIVED')`,
    ),
    ...scopedPolicies('ccc_reconciliation_members_scope', table),
  ],
);

/** Append-only, owner-derived proof that the exact Address Book state is safe to reconcile. */
const addressBookReconciliationReceipts = commerceCustomerContextSchema.table.withRLS(
  'address_book_reconciliation_receipts',
  {
    addressBookReconciliationReceiptId: uuid('address_book_reconciliation_receipt_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    afterFactsSha256: text('after_facts_sha256').notNull(),
    beforeFactsSha256: text('before_facts_sha256').notNull(),
    caseRevisionAtReceipt: integer('case_revision_at_receipt').notNull(),
    correlationRef: text('correlation_ref').notNull(),
    disposition: text('disposition').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    eventVersion: bigint('event_version', { mode: 'bigint' }).notNull(),
    evidenceRef: text('evidence_ref').notNull(),
    memberProfileIds: uuid('member_profile_ids').array().notNull(),
    ownerDecisionRef: text('owner_decision_ref'),
    policyVersion: text('policy_version').notNull(),
    postconditionSha256: text('postcondition_sha256').notNull(),
    profileReconciliationCaseId: uuid('profile_reconciliation_case_id').notNull(),
    resultingState: text('resulting_state').notNull(),
    survivorProfileId: uuid('survivor_profile_id').notNull(),
    terminalStatus: text('terminal_status').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_address_reconciliation_receipts_scope_id_uk', table, table.addressBookReconciliationReceiptId),
    unique('ccc_address_reconciliation_receipts_action_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.profileReconciliationCaseId,
      table.actionInvocationId,
    ),
    unique('ccc_address_reconciliation_receipts_evidence_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.evidenceRef,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.profileReconciliationCaseId],
      foreignColumns: [
        profileReconciliationCases.tenantId,
        profileReconciliationCases.legalEntityId,
        profileReconciliationCases.profileReconciliationCaseId,
      ],
      name: 'ccc_address_reconciliation_receipts_case_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.survivorProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_address_reconciliation_receipts_survivor_fk',
    }).onDelete('restrict'),
    check(
      'ccc_address_reconciliation_receipts_disposition_ck',
      sql`${table.disposition} in ('EXPLICIT_RECONCILIATION', 'ALREADY_SATISFIED', 'NOT_APPLICABLE')`,
    ),
    check(
      'ccc_address_reconciliation_receipts_status_ck',
      sql`(${table.disposition} = 'NOT_APPLICABLE' and ${table.terminalStatus} = 'NOT_APPLICABLE') or (${table.disposition} <> 'NOT_APPLICABLE' and ${table.terminalStatus} = 'RESOLVED')`,
    ),
    check(
      'ccc_address_reconciliation_receipts_members_ck',
      sql`cardinality(${table.memberProfileIds}) >= 2 and array_position(${table.memberProfileIds}, null) is null and ${table.survivorProfileId} = any(${table.memberProfileIds})`,
    ),
    positiveRevision('ccc_address_reconciliation_receipts_revision_ck', table.caseRevisionAtReceipt),
    check('ccc_address_reconciliation_receipts_event_ck', sql`${table.eventVersion} >= 0`),
    check(
      'ccc_address_reconciliation_receipts_hashes_ck',
      sql`${table.beforeFactsSha256} ~ '^[0-9a-f]{64}$' and ${table.afterFactsSha256} ~ '^[0-9a-f]{64}$' and ${table.postconditionSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'ccc_address_reconciliation_receipts_decision_ck',
      sql`(${table.disposition} = 'EXPLICIT_RECONCILIATION' and length(btrim(${table.ownerDecisionRef})) > 0) or (${table.disposition} <> 'EXPLICIT_RECONCILIATION' and ${table.ownerDecisionRef} is null)`,
    ),
    check(
      'ccc_address_reconciliation_receipts_state_ck',
      sql`${table.resultingState} in ('ACTIVE', 'SUSPENDED', 'ARCHIVED')`,
    ),
    trimmed('ccc_address_reconciliation_receipts_policy_ck', table.policyVersion),
    trimmed('ccc_address_reconciliation_receipts_evidence_ck', table.evidenceRef),
    trimmed('ccc_address_reconciliation_receipts_correlation_ck', table.correlationRef),
    optionalTrimmed('ccc_address_reconciliation_receipts_reason_ck', table.reason),
    ...scopedPolicies('ccc_address_reconciliation_receipts_scope', table),
  ],
);

/** Current navigation alias only. Historical facts retain the original profile ResourceRef. */
const customerProfileAliases = commerceCustomerContextSchema.table.withRLS(
  'customer_profile_aliases',
  {
    customerProfileAliasId: uuid('customer_profile_alias_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    aliasProfileId: uuid('alias_profile_id').notNull(),
    canonicalProfileId: uuid('canonical_profile_id').notNull(),
    profileReconciliationCaseId: uuid('profile_reconciliation_case_id').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_profile_aliases_scope_id_uk', table, table.customerProfileAliasId),
    unique('ccc_profile_aliases_alias_uk').on(table.tenantId, table.legalEntityId, table.aliasProfileId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.aliasProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_profile_aliases_alias_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.canonicalProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_profile_aliases_canonical_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.profileReconciliationCaseId],
      foreignColumns: [
        profileReconciliationCases.tenantId,
        profileReconciliationCases.legalEntityId,
        profileReconciliationCases.profileReconciliationCaseId,
      ],
      name: 'ccc_profile_aliases_case_fk',
    }).onDelete('restrict'),
    check('ccc_profile_aliases_distinct_ck', sql`${table.aliasProfileId} <> ${table.canonicalProfileId}`),
    trimmed('ccc_profile_aliases_reason_ck', table.reason),
    ...scopedPolicies('ccc_profile_aliases_scope', table),
  ],
);

/** Append-only evidence supplied by one trusted reconciliation owner. */
const profileReconciliationOwnerOutcomes = commerceCustomerContextSchema.table.withRLS(
  'profile_reconciliation_owner_outcomes',
  {
    profileReconciliationOwnerOutcomeId: uuid('profile_reconciliation_owner_outcome_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    caseRevision: integer('case_revision').notNull(),
    correlationRef: text('correlation_ref').notNull(),
    eventVersion: bigint('event_version', { mode: 'bigint' }).notNull(),
    evidenceRef: text('evidence_ref'),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    owner: text('owner').notNull(),
    profileReconciliationCaseId: uuid('profile_reconciliation_case_id').notNull(),
    resultingState: text('resulting_state').notNull(),
    status: text('status').notNull(),
    survivorProfileId: uuid('survivor_profile_id').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_reconciliation_owner_outcomes_scope_id_uk', table, table.profileReconciliationOwnerOutcomeId),
    unique('ccc_reconciliation_owner_outcomes_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.profileReconciliationCaseId,
      table.owner,
      table.caseRevision,
    ),
    unique('ccc_reconciliation_owner_outcomes_correlation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.profileReconciliationCaseId,
      table.owner,
      table.correlationRef,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.profileReconciliationCaseId],
      foreignColumns: [
        profileReconciliationCases.tenantId,
        profileReconciliationCases.legalEntityId,
        profileReconciliationCases.profileReconciliationCaseId,
      ],
      name: 'ccc_reconciliation_owner_outcomes_case_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.survivorProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_reconciliation_owner_outcomes_survivor_fk',
    }).onDelete('restrict'),
    check(
      'ccc_reconciliation_owner_outcomes_owner_ck',
      sql`${table.owner} in ('PROFILE_LIFECYCLE', 'CUSTOMER_GROUP_MEMBERSHIP', 'PRICE_GROUP_ASSIGNMENT', 'PAYMENT_TERMS', 'ADDRESS_BOOK', 'RETAIL_PORTAL_BINDING', 'COUNTERPARTY_ACCESS', 'PURCHASE_LIMITS', 'APPROVAL', 'CONNECTOR_CORRELATION')`,
    ),
    check(
      'ccc_reconciliation_owner_outcomes_status_ck',
      sql`${table.status} in ('BLOCKED', 'RESOLVED', 'NOT_APPLICABLE')`,
    ),
    check(
      'ccc_reconciliation_owner_outcomes_resulting_state_ck',
      sql`${table.resultingState} in ('ACTIVE', 'SUSPENDED', 'ARCHIVED')`,
    ),
    check(
      'ccc_reconciliation_owner_outcomes_evidence_ck',
      sql`(${table.status} = 'BLOCKED' and (${table.evidenceRef} is null or length(btrim(${table.evidenceRef})) > 0)) or (${table.status} in ('RESOLVED', 'NOT_APPLICABLE') and length(btrim(${table.evidenceRef})) > 0)`,
    ),
    positiveRevision('ccc_reconciliation_owner_outcomes_revision_ck', table.caseRevision),
    check('ccc_reconciliation_owner_outcomes_event_ck', sql`${table.eventVersion} >= 0`),
    trimmed('ccc_reconciliation_owner_outcomes_correlation_ck', table.correlationRef),
    optionalTrimmed('ccc_reconciliation_owner_outcomes_reason_ck', table.reason),
    ...scopedPolicies('ccc_reconciliation_owner_outcomes_scope', table),
  ],
);

/** Append-only, scoped delivery/currentness evidence for Party merge profile reconciliation. */
const partyMergeProfileObservations = commerceCustomerContextSchema.table.withRLS(
  'party_merge_profile_observations',
  {
    partyMergeProfileObservationId: uuid('party_merge_profile_observation_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    absorbedPartyResourceIds: text('absorbed_party_resource_ids').array().notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    canonicalizedProfileId: uuid('canonicalized_profile_id'),
    eventVersion: bigint('event_version', { mode: 'bigint' }).notNull(),
    mergeResourceId: text('merge_resource_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    outcome: text('outcome').notNull(),
    policyVersion: text('policy_version').notNull(),
    recordedAt: recordedAt(),
    sourceDomainEventId: uuid('source_domain_event_id').notNull(),
    sourceMessageId: uuid('source_message_id').notNull(),
    survivorPartyResourceId: text('survivor_party_resource_id').notNull(),
  },
  (table) => [
    scopeIdentity('ccc_party_merge_observations_scope_id_uk', table, table.partyMergeProfileObservationId),
    unique('ccc_party_merge_observations_version_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.mergeResourceId,
      table.eventVersion,
    ),
    unique('ccc_party_merge_observations_event_uk').on(table.tenantId, table.legalEntityId, table.sourceDomainEventId),
    unique('ccc_party_merge_observations_message_uk').on(table.tenantId, table.legalEntityId, table.sourceMessageId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.canonicalizedProfileId],
      foreignColumns: [
        retailCustomerProfiles.tenantId,
        retailCustomerProfiles.legalEntityId,
        retailCustomerProfiles.retailCustomerProfileId,
      ],
      name: 'ccc_party_merge_observations_profile_fk',
    }).onDelete('restrict'),
    positiveRevision('ccc_party_merge_observations_version_ck', table.eventVersion),
    trimmed('ccc_party_merge_observations_merge_ck', table.mergeResourceId),
    trimmed('ccc_party_merge_observations_policy_ck', table.policyVersion),
    trimmed('ccc_party_merge_observations_survivor_ck', table.survivorPartyResourceId),
    check(
      'ccc_party_merge_observations_absorbed_ck',
      sql`cardinality(${table.absorbedPartyResourceIds}) > 0 and array_position(${table.absorbedPartyResourceIds}, null) is null`,
    ),
    check(
      'ccc_party_merge_observations_outcome_ck',
      sql`${table.outcome} in ('NO_CONFLICTING_PROFILES', 'RECONCILIATIONS_OBSERVED', 'COMPLETED_NO_CHANGE')`,
    ),
    ...scopedPolicies('ccc_party_merge_observations_scope', table),
  ],
);

/** Purpose-minimized durable result of one Guest purchase attribution correlation. */
const guestRetailAttributions = commerceCustomerContextSchema.table.withRLS(
  'guest_retail_attributions',
  {
    guestRetailAttributionId: uuid('guest_retail_attribution_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    correlationRoot: text('correlation_root').notNull(),
    guestEvidenceRef: text('guest_evidence_ref').notNull(),
    outcome: text('outcome').notNull(),
    partyResourceId: text('party_resource_id'),
    reconciliationRef: text('reconciliation_ref'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
    retailCustomerProfileId: uuid('retail_customer_profile_id'),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_guest_attributions_scope_id_uk', table, table.guestRetailAttributionId),
    unique('ccc_guest_attributions_correlation_uk').on(table.tenantId, table.legalEntityId, table.correlationRoot),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.retailCustomerProfileId],
      foreignColumns: [
        retailCustomerProfiles.tenantId,
        retailCustomerProfiles.legalEntityId,
        retailCustomerProfiles.retailCustomerProfileId,
      ],
      name: 'ccc_guest_attributions_profile_fk',
    }).onDelete('restrict'),
    trimmed('ccc_guest_attributions_correlation_ck', table.correlationRoot),
    trimmed('ccc_guest_attributions_evidence_ck', table.guestEvidenceRef),
    optionalTrimmed('ccc_guest_attributions_party_ck', table.partyResourceId),
    optionalTrimmed('ccc_guest_attributions_reconciliation_ck', table.reconciliationRef),
    check(
      'ccc_guest_attributions_outcome_ck',
      sql`${table.outcome} in ('ATTRIBUTED', 'PARTY_UNRESOLVED', 'PARTY_AMBIGUOUS', 'PARTY_INVALID', 'PROFILE_NOT_ACTIVE')`,
    ),
    check(
      'ccc_guest_attributions_result_ck',
      sql`(${table.outcome} = 'ATTRIBUTED' and ${table.partyResourceId} is not null and ${table.retailCustomerProfileId} is not null and ${table.reconciliationRef} is null) or (${table.outcome} = 'PARTY_AMBIGUOUS' and ${table.partyResourceId} is null and ${table.retailCustomerProfileId} is null and ${table.reconciliationRef} is not null) or (${table.outcome} in ('PARTY_UNRESOLVED', 'PARTY_INVALID', 'PROFILE_NOT_ACTIVE') and ${table.partyResourceId} is null and ${table.retailCustomerProfileId} is null and ${table.reconciliationRef} is null)`,
    ),
    ...scopedPolicies('ccc_guest_attributions_scope', table),
  ],
);

/** One Guest session of one Storefront: identity, issue and expiry time and revision, and nothing about a person. */
export const guestSessions = commerceCustomerContextSchema.table.withRLS(
  'guest_sessions',
  {
    guestSessionId: uuid('guest_session_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    currentRevision: integer('current_revision').default(1).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    storefrontAppId: text('storefront_app_id').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_guest_sessions_scope_id_uk', table, table.guestSessionId),
    trimmed('ccc_guest_sessions_storefront_ck', table.storefrontAppId),
    check('ccc_guest_sessions_lifetime_ck', sql`${table.expiresAt} > ${table.issuedAt}`),
    check(
      'ccc_guest_sessions_revision_ck',
      sql`${table.currentRevision} = case when ${table.revokedAt} is null then 1 else 2 end`,
    ),
    ...scopedPolicies('ccc_guest_sessions_scope', table),
  ],
);

/**
 * What Customer Context answered for one purchase candidate (E29 #1950, #1959, #1960): the candidate digest, operation and
 * holder it was issued for, the owner basis the answer was decided from and the digest of the answer. Append-only: a
 * resolution that changes is a new row, never a rewrite of the evidence that was observed.
 */
export const purchaseCandidateEvidence = commerceCustomerContextSchema.table.withRLS(
  'purchase_candidate_evidence',
  {
    evidenceId: uuid('evidence_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    basis: jsonb('basis').$type<DatabaseJsonObject>().notNull(),
    candidateDigest: text('candidate_digest').notNull(),
    contextDigest: text('context_digest').notNull(),
    holderKind: text('holder_kind').notNull(),
    holderRef: text('holder_ref').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    kind: text('kind').notNull(),
    operation: text('operation').notNull(),
    outcomeDigest: text('outcome_digest').notNull(),
    storefrontId: uuid('storefront_id').notNull(),
    validUntil: timestamp('valid_until', { withTimezone: true }).notNull(),
  },
  (table) => [
    scopeIdentity('ccc_purchase_candidate_evidence_scope_id_uk', table, table.evidenceId),
    check('ccc_purchase_candidate_evidence_kind_ck', sql`${table.kind} in ('QUANTITY', 'CURRENCY', 'PAYMENT_TERMS')`),
    check('ccc_purchase_candidate_evidence_operation_ck', sql`${table.operation} in ('READ', 'PREPARE')`),
    check(
      'ccc_purchase_candidate_evidence_holder_ck',
      sql`${table.holderKind} in ('GUEST', 'RETAIL_PROFILE', 'COUNTERPARTY') and length(${table.holderRef}) between 1 and 400`,
    ),
    check(
      'ccc_purchase_candidate_evidence_digests_ck',
      sql`${table.candidateDigest} ~ '^[0-9a-f]{64}$' and ${table.contextDigest} ~ '^[0-9a-f]{64}$' and ${table.outcomeDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check('ccc_purchase_candidate_evidence_period_ck', sql`${table.validUntil} > ${table.issuedAt}`),
    check(
      'ccc_purchase_candidate_evidence_basis_ck',
      sql`jsonb_typeof(${table.basis}) = 'object' and octet_length(${table.basis}::text) <= 262144`,
    ),
    ...scopedPolicies('ccc_purchase_candidate_evidence_scope', table),
  ],
);

export const customerGroups = commerceCustomerContextSchema.table.withRLS(
  'customer_groups',
  {
    customerGroupId: uuid('customer_group_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
    currentRevision: integer('current_revision').default(1).notNull(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    meaningKey: text('meaning_key').notNull(),
    stableCode: text('stable_code').notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    scopeIdentity('ccc_groups_scope_id_uk', table, table.customerGroupId),
    unique('ccc_groups_code_uk').on(table.tenantId, table.legalEntityId, table.stableCode),
    trimmed('ccc_groups_code_ck', table.stableCode),
    check('ccc_groups_code_format_ck', sql`${table.stableCode} ~ '^[A-Z][A-Z0-9_]{1,63}$'`),
    check('ccc_groups_meaning_key_ck', sql`${table.meaningKey} ~ '^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$'`),
    check(
      'ccc_groups_lifecycle_ck',
      sql`${table.lifecycle} in ('ACTIVE', 'ARCHIVED') and ((${table.lifecycle} = 'ACTIVE' and ${table.archivedAt} is null) or (${table.lifecycle} = 'ARCHIVED' and ${table.archivedAt} is not null))`,
    ),
    positiveRevision('ccc_groups_revision_ck', table.currentRevision),
    ...scopedPolicies('ccc_groups_scope', table),
  ],
);

export const customerGroupRevisions = commerceCustomerContextSchema.table.withRLS(
  'customer_group_revisions',
  {
    customerGroupRevisionId: uuid('customer_group_revision_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    changeKind: text('change_kind').notNull(),
    customerGroupId: uuid('customer_group_id').notNull(),
    description: text('description').notNull(),
    displayName: text('display_name').notNull(),
    membershipCriteria: text('membership_criteria').notNull(),
    purpose: text('purpose').notNull(),
    revision: integer('revision').notNull(),
    semanticFingerprint: text('semantic_fingerprint').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_group_revisions_scope_id_uk', table, table.customerGroupRevisionId),
    unique('ccc_group_revisions_group_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.customerGroupId,
      table.revision,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerGroupId],
      foreignColumns: [customerGroups.tenantId, customerGroups.legalEntityId, customerGroups.customerGroupId],
      name: 'ccc_group_revisions_group_fk',
    }).onDelete('restrict'),
    positiveRevision('ccc_group_revisions_revision_ck', table.revision),
    trimmed('ccc_group_revisions_name_ck', table.displayName),
    trimmed('ccc_group_revisions_description_ck', table.description),
    trimmed('ccc_group_revisions_purpose_ck', table.purpose),
    trimmed('ccc_group_revisions_criteria_ck', table.membershipCriteria),
    check(
      'ccc_group_revisions_change_kind_ck',
      sql`${table.changeKind} in ('CREATED', 'COSMETIC_RENAME', 'TYPO_CORRECTION', 'DESCRIPTION_CLARIFICATION')`,
    ),
    check('ccc_group_revisions_fingerprint_ck', sql`${table.semanticFingerprint} ~ '^[0-9a-f]{64}$'`),
    optionalTrimmed('ccc_group_revisions_reason_ck', table.reason),
    ...scopedPolicies('ccc_group_revisions_scope', table),
  ],
);

export const customerGroupLifecyclePeriods = commerceCustomerContextSchema.table.withRLS(
  'customer_group_lifecycle_periods',
  {
    customerGroupLifecyclePeriodId: uuid('customer_group_lifecycle_period_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    activeFrom: timestamp('active_from', { withTimezone: true }).notNull(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    customerGroupId: uuid('customer_group_id').notNull(),
    revision: integer('revision').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_group_lifecycle_scope_id_uk', table, table.customerGroupLifecyclePeriodId),
    unique('ccc_group_lifecycle_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.customerGroupId,
      table.revision,
    ),
    uniqueIndex('ccc_group_lifecycle_open_uk')
      .on(table.tenantId, table.legalEntityId, table.customerGroupId)
      .where(sql`${table.archivedAt} is null`),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerGroupId],
      foreignColumns: [customerGroups.tenantId, customerGroups.legalEntityId, customerGroups.customerGroupId],
      name: 'ccc_group_lifecycle_group_fk',
    }).onDelete('restrict'),
    check(
      'ccc_group_lifecycle_period_ck',
      sql`${table.archivedAt} is null or ${table.archivedAt} > ${table.activeFrom}`,
    ),
    positiveRevision('ccc_group_lifecycle_revision_ck', table.revision),
    trimmed('ccc_group_lifecycle_reason_ck', table.reason),
    ...scopedPolicies('ccc_group_lifecycle_scope', table),
  ],
);

export const customerGroupMemberships = commerceCustomerContextSchema.table.withRLS(
  'customer_group_memberships',
  {
    customerGroupMembershipId: uuid('customer_group_membership_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    customerGroupId: uuid('customer_group_id').notNull(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    effectiveFrom: effectiveFrom(),
    effectiveTo: effectiveTo(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    management: jsonb('management').$type<DatabaseJsonObject>().default({ kind: 'LEGACY_UNATTRIBUTED' }).notNull(),
    revision: integer('revision').default(1).notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_memberships_scope_id_uk', table, table.customerGroupMembershipId),
    index('ccc_memberships_effective_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.customerProfileId,
      table.effectiveFrom,
      table.effectiveTo,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_memberships_profile_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerGroupId],
      foreignColumns: [customerGroups.tenantId, customerGroups.legalEntityId, customerGroups.customerGroupId],
      name: 'ccc_memberships_group_fk',
    }).onDelete('restrict'),
    halfOpenPeriod('ccc_memberships_period_ck', table),
    check(
      'ccc_memberships_lifecycle_ck',
      sql`${table.lifecycle} in ('ACTIVE', 'ENDED', 'CANCELLED') and (${table.lifecycle} <> 'ENDED' or ${table.effectiveTo} is not null)`,
    ),
    positiveRevision('ccc_memberships_revision_ck', table.revision),
    check(
      'ccc_memberships_management_ck',
      sql`jsonb_typeof(${table.management}) = 'object' and coalesce(
        ${table.management}->>'kind' in ('MANUAL', 'LEGACY_UNATTRIBUTED')
        or (${table.management}->>'kind' = 'EXTERNAL_SOURCE'
          and ${table.management} #>> '{manager,tenantId}' = ${table.tenantId}::text
          and ${table.management} #>> '{manager,factFamily}' = 'CUSTOMER_GROUP_MEMBERSHIP'
          and length(${table.management} #>> '{manager,issuer}') > 0
          and length(${table.management} #>> '{manager,sourceNamespace}') > 0
          and jsonb_typeof(${table.management}->'source') = 'object'), false)`,
    ),
    optionalTrimmed('ccc_memberships_reason_ck', table.reason),
    ...scopedPolicies('ccc_memberships_scope', table),
  ],
);

/** Owner-verified, route-scoped completeness. The Action caller cannot register this evidence. */
export const customerGroupMembershipSnapshotProofs = commerceCustomerContextSchema.table.withRLS(
  'customer_group_membership_snapshot_proofs',
  {
    ...scopeColumns(),
    completenessContractCoverage: text('completeness_contract_coverage'),
    completenessContractRef: text('completeness_contract_ref'),
    completenessContractRevision: text('completeness_contract_revision'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    processingKind: text('processing_kind').default('PERSON').notNull(),
    proofDigest: text('proof_digest').notNull(),
    proofRef: text('proof_ref').notNull(),
    qualifiedAt: timestamp('qualified_at', { withTimezone: true }),
    qualifiedByActionInvocationId: uuid('qualified_by_action_invocation_id'),
    qualifiedByPrincipalId: uuid('qualified_by_principal_id'),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.proofRef],
      name: 'ccc_membership_snapshot_proofs_pk',
    }),
    check(
      'ccc_membership_snapshot_proof_processing_kind_ck',
      sql`${table.processingKind} in ('PERSON', 'ORG_BUSINESS_REFERENCE')`,
    ),
    trimmed('ccc_membership_snapshot_proof_ref_ck', table.proofRef),
    check('ccc_membership_snapshot_proof_digest_ck', sql`${table.proofDigest} ~ '^[a-f0-9]{64}$'`),
    ...scopedPolicies('ccc_membership_snapshot_proofs', table),
  ],
);

/** Owner-side binding of a qualified source to an exact governed caller and current route. */
export const customerGroupMembershipSourceRoutes = commerceCustomerContextSchema.table.withRLS(
  'customer_group_membership_source_routes',
  {
    ...scopeColumns(),
    active: boolean('active').default(false).notNull(),
    allowComplete: boolean('allow_complete').default(false).notNull(),
    completenessContractCoverage: text('completeness_contract_coverage'),
    completenessContractRef: text('completeness_contract_ref'),
    completenessContractRevision: text('completeness_contract_revision'),
    generation: integer('generation').default(1).notNull(),
    issuer: text('issuer').notNull(),
    principalId: uuid('principal_id').notNull(),
    routeId: text('route_id').notNull(),
    routeRevision: text('route_revision').notNull(),
    sourceNamespace: text('source_namespace').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.routeId],
      name: 'ccc_membership_source_routes_pk',
    }),
    positiveRevision('ccc_membership_source_route_generation_ck', table.generation),
    trimmed('ccc_membership_source_route_id_ck', table.routeId),
    trimmed('ccc_membership_source_route_revision_ck', table.routeRevision),
    trimmed('ccc_membership_source_route_issuer_ck', table.issuer),
    trimmed('ccc_membership_source_route_namespace_ck', table.sourceNamespace),
    ...scopedPolicies('ccc_membership_source_routes', table),
  ],
);

/** The latest accepted order for this scope is the highest retained receipt order. */
export const customerGroupMembershipSourceReceipts = commerceCustomerContextSchema.table.withRLS(
  'customer_group_membership_source_receipts',
  {
    ...scopeColumns(),
    assertionId: text('assertion_id').notNull(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    effectId: text('effect_id').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    fingerprint: text('fingerprint').notNull(),
    issuer: text('issuer').notNull(),
    processingKind: text('processing_kind').default('PERSON').notNull(),
    result: jsonb('result').$type<DatabaseJsonObject>().notNull(),
    sourceNamespace: text('source_namespace').notNull(),
    sourceOrder: integer('source_order').notNull(),
    ...operationAttribution(),
  },
  (table) => {
    const scope = [
      table.tenantId,
      table.legalEntityId,
      table.customerProfileId,
      table.issuer,
      table.sourceNamespace,
    ] as const;
    return [
      primaryKey({ columns: [...scope, table.sourceOrder], name: 'ccc_membership_source_receipts_pk' }),
      unique('ccc_membership_source_receipts_effect_uk').on(...scope, table.effectId),
      unique('ccc_membership_source_receipts_assertion_uk').on(...scope, table.assertionId),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId, table.customerProfileId],
        foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
        name: 'ccc_membership_source_receipts_profile_fk',
      }).onDelete('restrict'),
      positiveRevision('ccc_membership_source_receipts_order_ck', table.sourceOrder),
      check('ccc_membership_source_receipts_fingerprint_ck', sql`${table.fingerprint} ~ '^[a-f0-9]{64}$'`),
      check(
        'ccc_membership_source_receipt_processing_kind_ck',
        sql`${table.processingKind} in ('PERSON', 'ORG_BUSINESS_REFERENCE')`,
      ),
      check('ccc_membership_source_receipts_result_ck', sql`jsonb_typeof(${table.result}) = 'object'`),
      ...scopedPolicies('ccc_membership_source_receipts', table),
    ];
  },
);

export const customerPriceGroupAssignments = commerceCustomerContextSchema.table.withRLS(
  'customer_price_group_assignments',
  {
    customerPriceGroupAssignmentId: uuid('customer_price_group_assignment_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    catalogRevision: integer('catalog_revision').notNull(),
    compatibilityContractId: text('compatibility_contract_id').notNull(),
    compatibilityContractRevision: integer('compatibility_contract_revision').notNull(),
    compatibilityTrustedAt: timestamp('compatibility_trusted_at', { withTimezone: true }),
    compatibilityVerifiedAt: timestamp('compatibility_verified_at', { withTimezone: true }),
    customerProfileId: uuid('customer_profile_id').notNull(),
    definitionEffectiveFrom: timestamp('definition_effective_from', { withTimezone: true }),
    definitionEffectiveTo: timestamp('definition_effective_to', { withTimezone: true }),
    definitionRevision: integer('definition_revision').notNull(),
    definitionRevisionId: uuid('definition_revision_id'),
    effectiveFrom: effectiveFrom(),
    effectiveTo: effectiveTo(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    meaningFingerprint: text('meaning_fingerprint'),
    priceGroupModuleId: text('price_group_module_id').notNull(),
    priceGroupResourceId: text('price_group_resource_id').notNull(),
    priceGroupResourceType: text('price_group_resource_type').notNull(),
    revision: integer('revision').default(1).notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_price_assignments_scope_id_uk', table, table.customerPriceGroupAssignmentId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_price_assignments_profile_fk',
    }).onDelete('restrict'),
    trimmed('ccc_price_assignments_group_ref_ck', table.priceGroupResourceId),
    trimmed('ccc_price_assignments_module_ref_ck', table.priceGroupModuleId),
    trimmed('ccc_price_assignments_type_ref_ck', table.priceGroupResourceType),
    trimmed('ccc_price_assignments_compatibility_ck', table.compatibilityContractId),
    positiveRevision('ccc_price_assignments_catalog_revision_ck', table.catalogRevision),
    positiveRevision('ccc_price_assignments_contract_revision_ck', table.compatibilityContractRevision),
    positiveRevision('ccc_price_assignments_definition_revision_ck', table.definitionRevision),
    check(
      'ccc_price_assignments_canonical_evidence_ck',
      sql`(
        ${table.definitionRevisionId} is null
        and ${table.definitionEffectiveFrom} is null
        and ${table.definitionEffectiveTo} is null
        and ${table.meaningFingerprint} is null
        and ${table.compatibilityTrustedAt} is null
        and ${table.compatibilityVerifiedAt} is null
      ) or (
        ${table.definitionRevisionId} is not null
        and ${table.definitionEffectiveFrom} is not null
        and (${table.definitionEffectiveTo} is null or ${table.definitionEffectiveTo} > ${table.definitionEffectiveFrom})
        and ${table.meaningFingerprint} ~ '^[0-9a-f]{64}$'
        and ${table.compatibilityTrustedAt} is not null
        and ${table.compatibilityTrustedAt} >= ${table.definitionEffectiveFrom}
        and (${table.definitionEffectiveTo} is null or ${table.compatibilityTrustedAt} < ${table.definitionEffectiveTo})
        and ${table.compatibilityVerifiedAt} is not null
        and ${table.compatibilityVerifiedAt} >= ${table.compatibilityTrustedAt}
      )`,
    ),
    halfOpenPeriod('ccc_price_assignments_period_ck', table),
    check(
      'ccc_price_assignments_lifecycle_ck',
      sql`${table.lifecycle} in ('ACTIVE', 'ENDED', 'CANCELLED') and (${table.lifecycle} <> 'ENDED' or ${table.effectiveTo} is not null)`,
    ),
    positiveRevision('ccc_price_assignments_revision_ck', table.revision),
    optionalTrimmed('ccc_price_assignments_reason_ck', table.reason),
    ...scopedPolicies('ccc_price_assignments_scope', table),
  ],
);

export const customerPaymentTermPreferences = commerceCustomerContextSchema.table.withRLS(
  'customer_payment_term_preferences',
  {
    customerPaymentTermPreferenceId: uuid('customer_payment_term_preference_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    effectiveFrom: effectiveFrom(),
    effectiveTo: effectiveTo(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    paymentTermResourceId: text('payment_term_resource_id').notNull(),
    revision: integer('revision').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_payment_preferences_scope_id_uk', table, table.customerPaymentTermPreferenceId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_payment_preferences_profile_fk',
    }).onDelete('restrict'),
    trimmed('ccc_payment_preferences_term_ref_ck', table.paymentTermResourceId),
    halfOpenPeriod('ccc_payment_preferences_period_ck', table),
    check(
      'ccc_payment_preferences_lifecycle_ck',
      sql`${table.lifecycle} in ('ACTIVE', 'ENDED', 'CANCELLED') and (${table.lifecycle} <> 'ENDED' or ${table.effectiveTo} is not null)`,
    ),
    positiveRevision('ccc_payment_preferences_revision_ck', table.revision),
    optionalTrimmed('ccc_payment_preferences_reason_ck', table.reason),
    ...scopedPolicies('ccc_payment_preferences_scope', table),
  ],
);

export const customerPaymentTermEntitlements = commerceCustomerContextSchema.table.withRLS(
  'customer_payment_term_entitlements',
  {
    customerPaymentTermEntitlementId: uuid('customer_payment_term_entitlement_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    customerProfileId: uuid('customer_profile_id').notNull(),
    effectiveFrom: effectiveFrom(),
    effectiveTo: effectiveTo(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    grantScheduleKnown: boolean('grant_schedule_known').default(false).notNull(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    originalEffectiveTo: timestamp('original_effective_to', { withTimezone: true }),
    paymentTermResourceId: text('payment_term_resource_id').notNull(),
    paymentTermSemanticRevision: text('payment_term_semantic_revision').notNull(),
    revision: integer('revision').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_payment_entitlements_scope_id_uk', table, table.customerPaymentTermEntitlementId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_payment_entitlements_profile_fk',
    }).onDelete('restrict'),
    trimmed('ccc_payment_entitlements_term_ref_ck', table.paymentTermResourceId),
    trimmed('ccc_payment_entitlements_semantic_revision_ck', table.paymentTermSemanticRevision),
    halfOpenPeriod('ccc_payment_entitlements_period_ck', table),
    check(
      'ccc_payment_entitlements_lifecycle_ck',
      sql`${table.lifecycle} in ('ACTIVE', 'ENDED', 'CANCELLED') and (${table.lifecycle} <> 'ENDED' or ${table.effectiveTo} is not null)`,
    ),
    check(
      'ccc_payment_entitlements_removal_provenance_ck',
      sql`(
        (not ${table.grantScheduleKnown} and ${table.originalEffectiveTo} is null and ${table.endedAt} is null and ${table.cancelledAt} is null)
        or (${table.grantScheduleKnown}
          and (${table.originalEffectiveTo} is null or ${table.originalEffectiveTo} > ${table.effectiveFrom})
          and (
            (${table.lifecycle} = 'ACTIVE' and ${table.endedAt} is null and ${table.cancelledAt} is null
              and ${table.effectiveTo} is not distinct from ${table.originalEffectiveTo})
            or (${table.lifecycle} = 'ENDED' and ${table.endedAt} is not null and ${table.cancelledAt} is null
              and ${table.endedAt} > ${table.effectiveFrom} and ${table.effectiveTo} = ${table.endedAt}
              and (${table.originalEffectiveTo} is null or ${table.endedAt} <= ${table.originalEffectiveTo}))
            or (${table.lifecycle} = 'CANCELLED' and ${table.cancelledAt} is not null and ${table.endedAt} is null
              and ${table.cancelledAt} <= ${table.effectiveFrom}
              and ${table.effectiveTo} is not distinct from ${table.originalEffectiveTo})
          )
        )
      )`,
    ),
    positiveRevision('ccc_payment_entitlements_revision_ck', table.revision),
    optionalTrimmed('ccc_payment_entitlements_reason_ck', table.reason),
    ...scopedPolicies('ccc_payment_entitlements_scope', table),
  ],
);

/** Durable Customer-owned barrier used while Payment retires a canonical term and its aliases. */
const paymentTermRetirementReservations = commerceCustomerContextSchema.table.withRLS(
  'payment_term_retirement_reservations',
  {
    paymentTermRetirementReservationId: uuid('payment_term_retirement_reservation_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    lifecycle: text('lifecycle').default('RESERVED').notNull(),
    paymentTermResourceIds: text('payment_term_resource_ids').array().notNull(),
    ...operationAttribution(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    scopeIdentity(
      'ccc_payment_term_retirement_reservations_scope_id_uk',
      table,
      table.paymentTermRetirementReservationId,
    ),
    unique('ccc_payment_term_retirement_reservations_action_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    check(
      'ccc_payment_term_retirement_reservations_ids_ck',
      sql`cardinality(${table.paymentTermResourceIds}) between 1 and 200 and array_position(${table.paymentTermResourceIds}, null) is null`,
    ),
    check(
      'ccc_payment_term_retirement_reservations_lifecycle_ck',
      sql`${table.lifecycle} in ('RESERVED', 'COMMITTED', 'RELEASED')`,
    ),
    optionalTrimmed('ccc_payment_term_retirement_reservations_reason_ck', table.reason),
    ...scopedPolicies('ccc_payment_term_retirement_reservations_scope', table),
  ],
);

/** Durable owner evidence barrier held while Market Catalog completes one retirement transition. */
export const marketRetirementReservations = commerceCustomerContextSchema.table.withRLS(
  'market_retirement_reservations',
  {
    marketRetirementReservationId: uuid('market_retirement_reservation_id').defaultRandom().primaryKey(),
    // Legacy reservations remain unbound; never infer their original actor from the last finisher.
    compositionRevision: text('composition_revision'),
    originalActorPrincipalId: uuid('original_actor_principal_id'),
    originalAssessment: jsonb('original_assessment').$type<DatabaseJsonObject>(),
    originalReason: text('original_reason'),
    originalReservationVersion: integer('original_reservation_version'),
    releaseGuardHash: text('release_guard_hash'),
    sourceActionInvocationId: uuid('source_action_invocation_id'),
    ...scopeColumns(),
    assessmentDigest: text('assessment_digest').notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull(),
    lastActionInvocationId: uuid('last_action_invocation_id'),
    lastOperation: text('last_operation'),
    lifecycle: text('lifecycle').default('RESERVED').notNull(),
    marketResourceId: text('market_resource_id').notNull(),
    marketRevision: integer('market_revision').notNull(),
    reservationVersion: integer('reservation_version').default(1).notNull(),
    sourceEvidence: jsonb('source_evidence').$type<readonly DatabaseJsonObject[]>().notNull(),
    ...operationAttribution(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    scopeIdentity('ccc_market_retirement_reservations_scope_id_uk', table, table.marketRetirementReservationId),
    uniqueIndex('ccc_market_retirement_reservations_source_uk')
      .on(table.tenantId, table.legalEntityId, table.originalActorPrincipalId, table.sourceActionInvocationId)
      .where(sql`${table.sourceActionInvocationId} is not null`),
    check(
      'ccc_market_retirement_reservations_source_ck',
      sql`(
      ${table.sourceActionInvocationId} is null and ${table.originalActorPrincipalId} is null
      and ${table.originalReason} is null and ${table.compositionRevision} is null
      and ${table.releaseGuardHash} is null and ${table.originalReservationVersion} is null
      and ${table.originalAssessment} is null
    ) or (
      ${table.sourceActionInvocationId} is not null and ${table.originalActorPrincipalId} is not null
      and ${table.originalReason} is not null and length(btrim(${table.originalReason})) between 1 and 500
      and ${table.originalReason} = btrim(${table.originalReason})
      and ${table.compositionRevision} is not null and ${table.compositionRevision} ~ '^[a-f0-9]{64}$'
      and ${table.releaseGuardHash} is not null and ${table.releaseGuardHash} ~ '^[a-f0-9]{64}$'
      and ${table.originalReservationVersion} is not null and ${table.originalReservationVersion} = 1
      and ${table.originalAssessment} is not null and jsonb_typeof(${table.originalAssessment}) = 'object'
      and (${table.originalAssessment}->>'outcome') is not distinct from 'VERIFIED'
    )`,
    ),
    unique('ccc_market_retirement_reservations_action_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    uniqueIndex('ccc_market_retirement_reservations_active_market_uk')
      .on(table.tenantId, table.legalEntityId, table.marketResourceId)
      .where(sql`${table.lifecycle} in ('RESERVED', 'COMMITTED')`),
    trimmed('ccc_market_retirement_reservations_market_ck', table.marketResourceId),
    positiveRevision('ccc_market_retirement_reservations_market_revision_ck', table.marketRevision),
    check('ccc_market_retirement_reservations_digest_ck', sql`${table.assessmentDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      'ccc_market_retirement_reservations_evidence_ck',
      sql`jsonb_typeof(${table.sourceEvidence}) = 'array' and jsonb_array_length(${table.sourceEvidence}) > 0`,
    ),
    check(
      'ccc_market_retirement_reservations_lifecycle_ck',
      sql`${table.lifecycle} in ('RESERVED', 'COMMITTED', 'RELEASED')`,
    ),
    check(
      'ccc_market_retirement_reservations_last_operation_ck',
      sql`(${table.lastActionInvocationId} is null and ${table.lastOperation} is null) or (${table.lastActionInvocationId} is not null and ${table.lastOperation} in ('COMMIT', 'RELEASE'))`,
    ),
    positiveRevision('ccc_market_retirement_reservations_version_ck', table.reservationVersion),
    trimmed('ccc_market_retirement_reservations_reason_ck', table.reason),
    ...scopedPolicies('ccc_market_retirement_reservations_scope', table),
  ],
);

const savedAddresses = commerceCustomerContextSchema.table.withRLS(
  'saved_addresses',
  {
    savedAddressId: uuid('saved_address_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    addressLine1: text('address_line_1'),
    addressLine2: text('address_line_2'),
    administrativeArea: text('administrative_area'),
    countryCode: text('country_code'),
    createdAt: createdAt(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    label: text('label'),
    lastActionInvocationId: uuid('last_action_invocation_id').notNull(),
    lastActorPrincipalId: uuid('last_actor_principal_id').notNull(),
    lastReason: text('last_reason'),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    locality: text('locality'),
    organizationName: text('organization_name'),
    partyContactPointResourceId: text('party_contact_point_resource_id'),
    partyContactPointRevision: integer('party_contact_point_revision'),
    partyResourceId: text('party_resource_id'),
    phoneNumber: text('phone_number'),
    postalCode: text('postal_code'),
    purposes: jsonb('purposes').$type<readonly ('BILLING' | 'DELIVERY')[]>().notNull(),
    recipientName: text('recipient_name'),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    revision: integer('revision').default(1).notNull(),
    sourceKind: text('source_kind').notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    scopeIdentity('ccc_saved_addresses_scope_id_uk', table, table.savedAddressId),
    // Adding an address looks for the same address of its profile; without this it reads every address of the company.
    index('ccc_saved_addresses_profile_idx').on(table.tenantId, table.legalEntityId, table.customerProfileId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_saved_addresses_profile_fk',
    }).onDelete('restrict'),
    check('ccc_saved_addresses_source_kind_ck', sql`${table.sourceKind} in ('PARTY_BACKED', 'COMMERCE_ONLY')`),
    check(
      'ccc_saved_addresses_source_shape_ck',
      sql`(${table.sourceKind} = 'PARTY_BACKED' and ${table.partyResourceId} is not null and ${table.partyContactPointResourceId} is not null and ${table.partyContactPointRevision} > 0 and ${table.addressLine1} is null and ${table.locality} is null and ${table.postalCode} is null and ${table.countryCode} is null) or (${table.sourceKind} = 'COMMERCE_ONLY' and ${table.partyResourceId} is null and ${table.partyContactPointResourceId} is null and ${table.partyContactPointRevision} is null and ${table.addressLine1} is not null and ${table.locality} is not null and ${table.postalCode} is not null and ${table.countryCode} is not null)`,
    ),
    check(
      'ccc_saved_addresses_purposes_ck',
      sql`jsonb_typeof(${table.purposes}) = 'array' and jsonb_array_length(${table.purposes}) between 1 and 2 and ${table.purposes} <@ '["BILLING", "DELIVERY"]'::jsonb`,
    ),
    check('ccc_saved_addresses_country_ck', sql`${table.countryCode} is null or ${table.countryCode} ~ '^[A-Z]{2}$'`),
    check(
      'ccc_saved_addresses_lifecycle_ck',
      sql`${table.lifecycle} in ('ACTIVE', 'REMOVED') and ((${table.lifecycle} = 'ACTIVE' and ${table.removedAt} is null) or (${table.lifecycle} = 'REMOVED' and ${table.removedAt} is not null))`,
    ),
    positiveRevision('ccc_saved_addresses_revision_ck', table.revision),
    optionalTrimmed('ccc_saved_addresses_label_ck', table.label),
    optionalTrimmed('ccc_saved_addresses_party_owner_ref_ck', table.partyResourceId),
    optionalTrimmed('ccc_saved_addresses_party_ref_ck', table.partyContactPointResourceId),
    optionalTrimmed('ccc_saved_addresses_recipient_ck', table.recipientName),
    optionalTrimmed('ccc_saved_addresses_organization_ck', table.organizationName),
    optionalTrimmed('ccc_saved_addresses_line1_ck', table.addressLine1),
    optionalTrimmed('ccc_saved_addresses_line2_ck', table.addressLine2),
    optionalTrimmed('ccc_saved_addresses_locality_ck', table.locality),
    optionalTrimmed('ccc_saved_addresses_area_ck', table.administrativeArea),
    optionalTrimmed('ccc_saved_addresses_postal_ck', table.postalCode),
    optionalTrimmed('ccc_saved_addresses_phone_ck', table.phoneNumber),
    optionalTrimmed('ccc_saved_addresses_reason_ck', table.lastReason),
    ...scopedPolicies('ccc_saved_addresses_scope', table),
  ],
);

const customerAddressDefaults = commerceCustomerContextSchema.table.withRLS(
  'customer_address_defaults',
  {
    customerAddressDefaultId: uuid('customer_address_default_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    defaultKind: text('default_kind').notNull(),
    effectiveFrom: effectiveFrom(),
    effectiveTo: effectiveTo(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    revision: integer('revision').notNull(),
    savedAddressId: uuid('saved_address_id').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_address_defaults_scope_id_uk', table, table.customerAddressDefaultId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.legalEntityId, customerProfiles.customerProfileId],
      name: 'ccc_address_defaults_profile_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.savedAddressId],
      foreignColumns: [savedAddresses.tenantId, savedAddresses.legalEntityId, savedAddresses.savedAddressId],
      name: 'ccc_address_defaults_address_fk',
    }).onDelete('restrict'),
    check('ccc_address_defaults_kind_ck', sql`${table.defaultKind} in ('BILLING', 'DELIVERY')`),
    halfOpenPeriod('ccc_address_defaults_period_ck', table),
    check(
      'ccc_address_defaults_lifecycle_ck',
      sql`${table.lifecycle} in ('ACTIVE', 'ENDED') and (${table.lifecycle} <> 'ENDED' or ${table.effectiveTo} is not null)`,
    ),
    positiveRevision('ccc_address_defaults_revision_ck', table.revision),
    optionalTrimmed('ccc_address_defaults_reason_ck', table.reason),
    ...scopedPolicies('ccc_address_defaults_scope', table),
  ],
);

const counterpartyCommerceAccessGrants = commerceCustomerContextSchema.table.withRLS(
  'counterparty_commerce_access_grants',
  {
    counterpartyCommerceAccessGrantId: uuid('counterparty_commerce_access_grant_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    counterpartyPurchasingProfileId: uuid('counterparty_purchasing_profile_id').notNull(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    permissionCode: text('permission_code').notNull(),
    principalId: uuid('principal_id').notNull(),
    revision: integer('revision').default(1).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    storefrontResourceId: text('storefront_resource_id'),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_access_grants_scope_id_uk', table, table.counterpartyCommerceAccessGrantId),
    uniqueIndex('ccc_access_grants_current_uk')
      .on(
        table.tenantId,
        table.legalEntityId,
        table.counterpartyPurchasingProfileId,
        table.principalId,
        table.permissionCode,
        sql`coalesce(${table.storefrontResourceId}, '')`,
      )
      .where(sql`${table.lifecycle} = 'ACTIVE'`),
    foreignKey({
      columns: [table.tenantId, table.counterpartyPurchasingProfileId],
      foreignColumns: [
        counterpartyPurchasingProfiles.tenantId,
        counterpartyPurchasingProfiles.counterpartyPurchasingProfileId,
      ],
      name: 'ccc_access_grants_profile_fk',
    }).onDelete('restrict'),
    trimmed('ccc_access_grants_permission_ck', table.permissionCode),
    optionalTrimmed('ccc_access_grants_storefront_ck', table.storefrontResourceId),
    check(
      'ccc_access_grants_lifecycle_ck',
      sql`(${table.lifecycle} = 'ACTIVE' and ${table.revokedAt} is null) or (${table.lifecycle} = 'REVOKED' and ${table.revokedAt} is not null)`,
    ),
    positiveRevision('ccc_access_grants_revision_ck', table.revision),
    optionalTrimmed('ccc_access_grants_reason_ck', table.reason),
    ...scopedPolicies('ccc_access_grants_scope', table),
  ],
);

const counterpartyAccessInvitations = commerceCustomerContextSchema.table.withRLS(
  'counterparty_access_invitations',
  {
    counterpartyAccessInvitationId: uuid('counterparty_access_invitation_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    claimedByPrincipalId: uuid('claimed_by_principal_id'),
    claimOriginActionInvocationId: uuid('claim_origin_action_invocation_id'),
    claimOriginPrincipalId: uuid('claim_origin_principal_id'),
    claimOriginProofReference: text('claim_origin_proof_reference'),
    claimProofReference: text('claim_proof_reference'),
    counterpartyPurchasingProfileId: uuid('counterparty_purchasing_profile_id').notNull(),
    deliveryMethod: text('delivery_method').notNull(),
    deliveryReference: text('delivery_reference').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lifecycle: text('lifecycle').default('PENDING').notNull(),
    requestedPermissionCodes: jsonb('requested_permission_codes').$type<readonly string[]>().notNull(),
    revision: integer('revision').default(1).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    storefrontResourceId: text('storefront_resource_id'),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_access_invitations_scope_id_uk', table, table.counterpartyAccessInvitationId),
    uniqueIndex('ccc_access_invitations_pending_delivery_uk')
      .on(table.tenantId, table.legalEntityId, table.counterpartyPurchasingProfileId, table.deliveryReference)
      .where(sql`${table.lifecycle} = 'PENDING'`),
    foreignKey({
      columns: [table.tenantId, table.counterpartyPurchasingProfileId],
      foreignColumns: [
        counterpartyPurchasingProfiles.tenantId,
        counterpartyPurchasingProfiles.counterpartyPurchasingProfileId,
      ],
      name: 'ccc_access_invitations_profile_fk',
    }).onDelete('restrict'),
    trimmed('ccc_access_invitations_delivery_ref_ck', table.deliveryReference),
    check(
      'ccc_access_invitations_delivery_method_ck',
      sql`${table.deliveryMethod} in ('VERIFIED_CONTACT_POINT', 'APPROVED_RECIPIENT_DISCOVERY')`,
    ),
    optionalTrimmed('ccc_access_invitations_claim_proof_ck', table.claimProofReference),
    optionalTrimmed('ccc_access_invitations_claim_origin_proof_ck', table.claimOriginProofReference),
    check(
      'ccc_access_invitations_claim_origin_ck',
      sql`(${table.claimOriginPrincipalId} is null and ${table.claimOriginActionInvocationId} is null and ${table.claimOriginProofReference} is null) or (${table.claimOriginPrincipalId} is not null and ${table.claimOriginActionInvocationId} is not null and ${table.claimOriginProofReference} is not null)`,
    ),
    check(
      'ccc_access_invitations_permissions_ck',
      sql`jsonb_typeof(${table.requestedPermissionCodes}) = 'array' and jsonb_array_length(${table.requestedPermissionCodes}) between 1 and 64`,
    ),
    check(
      'ccc_access_invitations_lifecycle_ck',
      sql`${table.lifecycle} in ('PENDING', 'CLAIMING', 'CLAIMED', 'REVOKED', 'EXPIRED')`,
    ),
    check(
      'ccc_access_invitations_claim_ck',
      sql`(${table.lifecycle} = 'CLAIMED' and ${table.claimedByPrincipalId} is not null and ${table.claimedAt} is not null) or (${table.lifecycle} = 'CLAIMING' and ${table.claimedByPrincipalId} is not null and ${table.claimedAt} is null) or (${table.lifecycle} in ('PENDING', 'EXPIRED') and ${table.claimedByPrincipalId} is null and ${table.claimedAt} is null) or (${table.lifecycle} = 'REVOKED' and ${table.claimedAt} is null)`,
    ),
    check(
      'ccc_access_invitations_revocation_ck',
      sql`(${table.lifecycle} = 'REVOKED' and ${table.revokedAt} is not null) or (${table.lifecycle} <> 'REVOKED' and ${table.revokedAt} is null)`,
    ),
    positiveRevision('ccc_access_invitations_revision_ck', table.revision),
    optionalTrimmed('ccc_access_invitations_storefront_ck', table.storefrontResourceId),
    optionalTrimmed('ccc_access_invitations_reason_ck', table.reason),
    ...scopedPolicies('ccc_access_invitations_scope', table),
  ],
);

/** Secret-free invitation credential state. Raw proof material exists only at delivery/redeem. */
const counterpartyInvitationClaimProofs = commerceCustomerContextSchema.table.withRLS(
  'counterparty_invitation_claim_proofs',
  {
    counterpartyInvitationClaimProofId: uuid('counterparty_invitation_claim_proof_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    attestationReference: text('attestation_reference'),
    claimantPrincipalId: uuid('claimant_principal_id'),
    /**
     * What Communications last proved about this proof's Communication Request, as the owner's outcome observer read it from
     * the published outcome feed (#1405 INV-COM-12): never a guess, absent until it was read once.
     */
    communicationOutcome: text('communication_outcome'),
    /** The closed codes behind that outcome (a decision reason, a message status or recovery code), comma separated. */
    communicationOutcomeCodes: text('communication_outcome_codes'),
    communicationOutcomeObservedAt: timestamp('communication_outcome_observed_at', { withTimezone: true }),
    consumeActionInvocationId: uuid('consume_action_invocation_id'),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    /**
     * Which rule admitted the delivery contact at Create or Resend (#1405, owner decision 2026-12-02): a portal
     * administrator's contact is tied to the Counterparty's company (`COMPANY_TIE`), a staff inviter's is one they may read
     * (`PARTY_READ`). The release asks the tie again of every proof but a `PARTY_READ` one. Rows before it were all
     * tie-admitted. `B2B_APPROVAL` (#2493) is a tied contact invited by the approval of a B2B registration.
     */
    contactRule: text('contact_rule').default('COMPANY_TIE').notNull(),
    counterpartyResourceId: text('counterparty_resource_id').notNull(),
    createdAt: createdAt(),
    deliveryAttemptCount: smallint('delivery_attempt_count').default(0).notNull(),
    deliveryMethod: text('delivery_method').notNull(),
    deliveryReference: text('delivery_reference').notNull(),
    deliveryStagedAt: timestamp('delivery_staged_at', { withTimezone: true }),
    deliveryState: text('delivery_state').default('PENDING').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    intendedPermissionCodes: jsonb('intended_permission_codes').$type<readonly string[]>().notNull(),
    invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
    invitationId: uuid('invitation_id').notNull(),
    inviterPrincipalId: uuid('inviter_principal_id').notNull(),
    issueActionInvocationId: uuid('issue_action_invocation_id').notNull(),
    lifecycle: text('lifecycle').default('ISSUED').notNull(),
    proofReference: text('proof_reference').notNull(),
    proofVersion: text('proof_version').default('commerce-invitation-proof.v1').notNull(),
    /**
     * The address the released message of this proof went to, as a digest keyed by the raw proof (never the address):
     * it lets a signed-in customer's own verified address be compared with it once the secret is presented, and nobody
     * without the secret can test an address against it. Written once at the first release; absent until then.
     */
    recipientDigest: text('recipient_digest'),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
    /** The proof sealed by the owner, written once with `STAGED`; absent only on rows staged before it existed. */
    sealedDeliveryMaterial: text('sealed_delivery_material'),
    secretDigest: text('secret_digest').notNull(),
    storefrontResourceId: text('storefront_resource_id'),
  },
  (table) => [
    scopeIdentity('ccc_invitation_claim_proofs_scope_id_uk', table, table.counterpartyInvitationClaimProofId),
    unique('ccc_invitation_claim_proofs_reference_uk').on(table.tenantId, table.legalEntityId, table.proofReference),
    unique('ccc_invitation_claim_proofs_attestation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.attestationReference,
    ),
    unique('ccc_invitation_claim_proofs_issue_action_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.invitationId,
      table.issueActionInvocationId,
    ),
    uniqueIndex('ccc_invitation_claim_proofs_current_uk')
      .on(table.tenantId, table.legalEntityId, table.invitationId)
      .where(sql`${table.lifecycle} in ('ISSUED', 'VERIFIED')`),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.invitationId],
      foreignColumns: [
        counterpartyAccessInvitations.tenantId,
        counterpartyAccessInvitations.legalEntityId,
        counterpartyAccessInvitations.counterpartyAccessInvitationId,
      ],
      name: 'ccc_invitation_claim_proofs_invitation_fk',
    }).onDelete('restrict'),
    trimmed('ccc_invitation_claim_proofs_counterparty_ck', table.counterpartyResourceId),
    optionalTrimmed('ccc_invitation_claim_proofs_storefront_ck', table.storefrontResourceId),
    trimmed('ccc_invitation_claim_proofs_reference_ck', table.proofReference),
    check('ccc_invitation_claim_proofs_digest_ck', sql`${table.secretDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      'ccc_invitation_claim_proofs_sealed_ck',
      sql`${table.sealedDeliveryMaterial} is null or (${table.deliveryState} = 'STAGED' and ${table.sealedDeliveryMaterial} ~ '^v1[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+$')`,
    ),
    check('ccc_invitation_claim_proofs_version_ck', sql`${table.proofVersion} = 'commerce-invitation-proof.v1'`),
    check(
      'ccc_invitation_claim_proofs_contact_rule_ck',
      sql`${table.contactRule} in ('COMPANY_TIE', 'PARTY_READ', 'B2B_APPROVAL')`,
    ),
    check(
      'ccc_invitation_claim_proofs_recipient_ck',
      sql`${table.recipientDigest} is null or (${table.deliveryState} = 'STAGED' and ${table.recipientDigest} ~ '^[0-9a-f]{64}$')`,
    ),
    check(
      'ccc_invitation_claim_proofs_communication_outcome_ck',
      sql`(${table.communicationOutcome} is null and ${table.communicationOutcomeCodes} is null and ${table.communicationOutcomeObservedAt} is null) or (${table.communicationOutcome} is not null and ${table.communicationOutcome} in ('SENT', 'NOT_SENT', 'FAILED', 'PENDING', 'UNCERTAIN', 'NOT_SUBMITTED') and ${table.communicationOutcomeObservedAt} is not null and (${table.communicationOutcomeCodes} is null or ${table.communicationOutcomeCodes} ~ '^[A-Za-z][A-Za-z0-9_]{0,79}(,[A-Za-z][A-Za-z0-9_]{0,79}){0,31}$'))`,
    ),
    check(
      'ccc_invitation_claim_proofs_lifecycle_ck',
      sql`${table.lifecycle} in ('ISSUED', 'VERIFIED', 'CONSUMED', 'REVOKED', 'EXPIRED')`,
    ),
    check(
      'ccc_invitation_claim_proofs_delivery_ck',
      sql`${table.deliveryState} in ('PENDING', 'STAGED', 'FAILED') and ${table.deliveryAttemptCount} between 0 and 32767 and ((${table.deliveryState} = 'PENDING' and ${table.deliveryStagedAt} is null) or (${table.deliveryState} = 'STAGED' and ${table.deliveryStagedAt} is not null) or (${table.deliveryState} = 'FAILED' and ${table.deliveryStagedAt} is null))`,
    ),
    check(
      'ccc_invitation_claim_proofs_delivery_method_ck',
      sql`${table.deliveryMethod} in ('VERIFIED_CONTACT_POINT', 'APPROVED_RECIPIENT_DISCOVERY')`,
    ),
    trimmed('ccc_invitation_claim_proofs_delivery_ref_ck', table.deliveryReference),
    check(
      'ccc_invitation_claim_proofs_permissions_ck',
      sql`jsonb_typeof(${table.intendedPermissionCodes}) = 'array' and jsonb_array_length(${table.intendedPermissionCodes}) between 1 and 64`,
    ),
    check(
      'ccc_invitation_claim_proofs_claimant_ck',
      sql`(${table.lifecycle} = 'ISSUED' and ${table.claimantPrincipalId} is null and ${table.redeemedAt} is null) or (${table.lifecycle} in ('VERIFIED', 'CONSUMED') and ${table.claimantPrincipalId} is not null and ${table.redeemedAt} is not null) or (${table.lifecycle} in ('REVOKED', 'EXPIRED'))`,
    ),
    check(
      'ccc_invitation_claim_proofs_consumption_ck',
      sql`(${table.lifecycle} = 'CONSUMED' and ${table.consumeActionInvocationId} is not null and ${table.attestationReference} is not null and ${table.consumedAt} is not null and ${table.invalidatedAt} is null) or (${table.lifecycle} <> 'CONSUMED' and ${table.consumeActionInvocationId} is null and ${table.attestationReference} is null and ${table.consumedAt} is null)`,
    ),
    check(
      'ccc_invitation_claim_proofs_invalidation_ck',
      sql`(${table.lifecycle} in ('REVOKED', 'EXPIRED') and ${table.invalidatedAt} is not null) or (${table.lifecycle} not in ('REVOKED', 'EXPIRED') and ${table.invalidatedAt} is null)`,
    ),
    check('ccc_invitation_claim_proofs_expiry_ck', sql`${table.expiresAt} > ${table.createdAt}`),
    optionalTrimmed('ccc_invitation_claim_proofs_attestation_ck', table.attestationReference),
    ...scopedPolicies('ccc_invitation_claim_proofs_scope', table),
  ],
);

/** Durable claimant-specific throttling for both secret redemption and claim consumption. */
const counterpartyInvitationClaimAttempts = commerceCustomerContextSchema.table.withRLS(
  'counterparty_invitation_claim_attempts',
  {
    counterpartyInvitationClaimAttemptId: uuid('counterparty_invitation_claim_attempt_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    attemptCount: smallint('attempt_count').default(0).notNull(),
    blockedUntil: timestamp('blocked_until', { withTimezone: true }),
    claimantPrincipalId: uuid('claimant_principal_id').notNull(),
    invitationId: uuid('invitation_id').notNull(),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }).notNull(),
    lastOutcome: text('last_outcome').notNull(),
    windowStartedAt: timestamp('window_started_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    scopeIdentity('ccc_invitation_claim_attempts_scope_id_uk', table, table.counterpartyInvitationClaimAttemptId),
    unique('ccc_invitation_claim_attempts_claimant_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.invitationId,
      table.claimantPrincipalId,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.invitationId],
      foreignColumns: [
        counterpartyAccessInvitations.tenantId,
        counterpartyAccessInvitations.legalEntityId,
        counterpartyAccessInvitations.counterpartyAccessInvitationId,
      ],
      name: 'ccc_invitation_claim_attempts_invitation_fk',
    }).onDelete('restrict'),
    check('ccc_invitation_claim_attempts_count_ck', sql`${table.attemptCount} between 0 and 32767`),
    check(
      'ccc_invitation_claim_attempts_window_ck',
      sql`${table.lastAttemptAt} >= ${table.windowStartedAt} and (${table.blockedUntil} is null or ${table.blockedUntil} >= ${table.lastAttemptAt})`,
    ),
    check(
      'ccc_invitation_claim_attempts_outcome_ck',
      sql`${table.lastOutcome} in ('INVALID', 'RATE_LIMITED', 'REDEEMED', 'CONSUMED')`,
    ),
    ...scopedPolicies('ccc_invitation_claim_attempts_scope', table),
  ],
);

const accessMutationJournal = commerceCustomerContextSchema.table.withRLS(
  'access_mutation_journal',
  {
    accessMutationId: uuid('access_mutation_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    counterpartyPurchasingProfileId: uuid('counterparty_purchasing_profile_id').notNull(),
    mutationKind: text('mutation_kind').notNull(),
    resourceId: uuid('resource_id').notNull(),
    revision: integer('revision').notNull(),
    safeFacts: jsonb('safe_facts').$type<DatabaseJsonObject>().notNull(),
    subjectPrincipalId: uuid('subject_principal_id'),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_access_journal_scope_id_uk', table, table.accessMutationId),
    unique('ccc_access_journal_action_uk').on(
      table.tenantId,
      table.actionInvocationId,
      table.mutationKind,
      table.resourceId,
    ),
    foreignKey({
      columns: [table.tenantId, table.counterpartyPurchasingProfileId],
      foreignColumns: [
        counterpartyPurchasingProfiles.tenantId,
        counterpartyPurchasingProfiles.counterpartyPurchasingProfileId,
      ],
      name: 'ccc_access_journal_profile_fk',
    }).onDelete('restrict'),
    check(
      'ccc_access_journal_kind_ck',
      sql`${table.mutationKind} in ('BOOTSTRAP_ADMIN', 'GRANT', 'REVOKE', 'INVITE', 'RESEND_INVITE', 'CLAIM_INVITE', 'CLAIM_REJECTED', 'CLAIM_EXPIRED', 'REVOKE_INVITE')`,
    ),
    check(
      'ccc_access_journal_facts_ck',
      sql`jsonb_typeof(${table.safeFacts}) = 'object' and octet_length(${table.safeFacts}::text) <= 8192`,
    ),
    positiveRevision('ccc_access_journal_revision_ck', table.revision),
    optionalTrimmed('ccc_access_journal_reason_ck', table.reason),
    ...scopedPolicies('ccc_access_journal_scope', table),
  ],
);

export const marketBootstrapPolicyRevisions = commerceCustomerContextSchema.table.withRLS(
  'market_bootstrap_policy_revisions',
  {
    ...policyRevisionColumns(),
    defaultChannelId: text('default_channel_id').notNull(),
    defaultCommerceMarketId: text('default_commerce_market_id').notNull(),
    defaultSellingLegalEntityId: uuid('default_selling_legal_entity_id').notNull(),
  },
  (table) => [
    ...policyRevisionConstraints('ccc_market_bootstrap_policy', table),
    check(
      'ccc_market_bootstrap_policy_selector_ck',
      sql`${table.scopeKind} in ('SELLER', 'CHANNEL_SELLER', 'STOREFRONT_CHANNEL_SELLER') and ${table.commerceMarketId} is null`,
    ),
    trimmed('ccc_market_bootstrap_policy_default_market_ck', table.defaultCommerceMarketId),
    trimmed('ccc_market_bootstrap_policy_default_channel_ck', table.defaultChannelId),
    check(
      'ccc_market_bootstrap_policy_default_seller_ck',
      sql`${table.defaultSellingLegalEntityId} = ${table.legalEntityId}`,
    ),
    check(
      'ccc_market_bootstrap_policy_default_scope_ck',
      sql`(${table.scopeKind} = 'SELLER') or (${table.scopeKind} in ('CHANNEL_SELLER', 'STOREFRONT_CHANNEL_SELLER') and ${table.defaultChannelId} = ${table.channelId})`,
    ),
  ],
);

/** Tenant-readable, administration-metadata-free bootstrap candidates for pre-seller discovery. */
export const marketBootstrapPolicyCandidateRevisions = commerceCustomerContextSchema.table.withRLS(
  'market_bootstrap_policy_candidate_revisions',
  {
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    channelId: text('channel_id'),
    defaultChannelId: text('default_channel_id').notNull(),
    defaultCommerceMarketId: text('default_commerce_market_id').notNull(),
    effectiveFrom: effectiveFrom(),
    effectiveTo: effectiveTo(),
    lifecycle: text('lifecycle').notNull(),
    policyRevisionId: uuid('policy_revision_id').primaryKey(),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    scopeKind: text('scope_kind').notNull(),
    sellingLegalEntityId: uuid('selling_legal_entity_id').notNull(),
    storefrontId: text('storefront_id'),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('ccc_market_bootstrap_candidates_scope_id_uk').on(
      table.tenantId,
      table.sellingLegalEntityId,
      table.policyRevisionId,
    ),
    foreignKey({
      columns: [table.tenantId, table.sellingLegalEntityId, table.policyRevisionId],
      foreignColumns: [
        marketBootstrapPolicyRevisions.tenantId,
        marketBootstrapPolicyRevisions.legalEntityId,
        marketBootstrapPolicyRevisions.policyRevisionId,
      ],
      name: 'ccc_market_bootstrap_candidates_revision_fk',
    }).onDelete('restrict'),
    check(
      'ccc_market_bootstrap_candidates_scope_ck',
      sql`(${table.scopeKind} = 'SELLER' and ${table.channelId} is null and ${table.storefrontId} is null) or (${table.scopeKind} = 'CHANNEL_SELLER' and ${table.channelId} is not null and ${table.storefrontId} is null) or (${table.scopeKind} = 'STOREFRONT_CHANNEL_SELLER' and ${table.channelId} is not null and ${table.storefrontId} is not null)`,
    ),
    check(
      'ccc_market_bootstrap_candidates_lifecycle_ck',
      sql`${table.lifecycle} in ('SCHEDULED', 'ACTIVE', 'RETIRED')`,
    ),
    halfOpenPeriod('ccc_market_bootstrap_candidates_period_ck', table),
    check(
      'ccc_market_bootstrap_candidates_activation_ck',
      sql`(${table.activatedAt} is null or (${table.activatedAt} >= ${table.effectiveFrom} and (${table.effectiveTo} is null or ${table.activatedAt} < ${table.effectiveTo}))) and (${table.retiredAt} is null or (${table.activatedAt} is not null and ${table.retiredAt} >= ${table.activatedAt} and (${table.effectiveTo} is null or ${table.retiredAt} <= ${table.effectiveTo})))`,
    ),
    optionalTrimmed('ccc_market_bootstrap_candidates_channel_ck', table.channelId),
    optionalTrimmed('ccc_market_bootstrap_candidates_storefront_ck', table.storefrontId),
    trimmed('ccc_market_bootstrap_candidates_default_channel_ck', table.defaultChannelId),
    trimmed('ccc_market_bootstrap_candidates_default_market_ck', table.defaultCommerceMarketId),
    check(
      'ccc_market_bootstrap_candidates_default_scope_ck',
      sql`(${table.scopeKind} = 'SELLER') or (${table.scopeKind} in ('CHANNEL_SELLER', 'STOREFRONT_CHANNEL_SELLER') and ${table.defaultChannelId} = ${table.channelId})`,
    ),
    ...tenantScopedPolicies('ccc_market_bootstrap_candidates_rls', table),
  ],
);

/** Per-seller completeness evidence for the tenant-safe bootstrap candidate projection. */
export const marketBootstrapPolicyCandidateGenerations = commerceCustomerContextSchema.table.withRLS(
  'market_bootstrap_policy_candidate_generations',
  {
    declaredScopeRef: text('declared_scope_ref').notNull(),
    generation: bigint('generation', { mode: 'number' }).notNull(),
    nextApplicabilityBoundary: timestamp('next_applicability_boundary', { withTimezone: true }),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    ownerRevision: text('owner_revision').notNull(),
    predicateRef: text('predicate_ref').notNull(),
    sellingLegalEntityId: uuid('selling_legal_entity_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('ccc_market_bootstrap_candidate_generations_owner_uk').on(table.tenantId, table.sellingLegalEntityId),
    check('ccc_market_bootstrap_candidate_generations_generation_ck', sql`${table.generation} > 0`),
    check(
      'ccc_market_bootstrap_candidate_generations_owner_revision_ck',
      sql`${table.ownerRevision} = 'MARKET_BOOTSTRAP:' || ${table.tenantId}::text || ':' || ${table.sellingLegalEntityId}::text || ':' || ${table.generation}::text`,
    ),
    check(
      'ccc_market_bootstrap_candidate_generations_predicate_ck',
      sql`${table.predicateRef} = 'commerce.customer-context.policy.market_bootstrap.current:' || ${table.tenantId}::text || ':' || ${table.sellingLegalEntityId}::text`,
    ),
    check(
      'ccc_market_bootstrap_candidate_generations_scope_ck',
      sql`${table.declaredScopeRef} = 'commerce.customer-context.policy.market_bootstrap.all:' || ${table.tenantId}::text || ':' || ${table.sellingLegalEntityId}::text`,
    ),
    check(
      'ccc_market_bootstrap_candidate_generations_boundary_ck',
      sql`${table.nextApplicabilityBoundary} is null or ${table.nextApplicabilityBoundary} > ${table.observedAt}`,
    ),
    ...tenantScopedPolicies('ccc_market_bootstrap_candidate_generations_rls', table),
  ],
);

export const purchaseCurrencyPolicyRevisions = commerceCustomerContextSchema.table.withRLS(
  'purchase_currency_policy_revisions',
  {
    ...policyRevisionColumns(),
    currencyCode: text('currency_code'),
    ruleKind: text('rule_kind').notNull(),
  },
  (table) => [
    ...policyRevisionConstraints('ccc_purchase_currency_policy', table),
    check(
      'ccc_purchase_currency_policy_field_scope_ck',
      sql`${table.scopeKind} in ('SELLER', 'CHANNEL_SELLER', 'MARKET_CHANNEL_SELLER', 'STOREFRONT_MARKET_CHANNEL_SELLER')`,
    ),
    check(
      'ccc_purchase_currency_policy_value_ck',
      sql`${table.ruleKind} in ('ALLOWED_CURRENCY_CONSTRAINT', 'DEFAULT_CURRENCY') and ${table.currencyCode} ~ '^[A-Z]{3}$'`,
    ),
  ],
);

export const paymentTermPolicyRevisions = commerceCustomerContextSchema.table.withRLS(
  'payment_term_policy_revisions',
  {
    ...policyRevisionColumns(),
    enabled: boolean('enabled'),
    paymentTermResourceId: text('payment_term_resource_id'),
    ruleKind: text('rule_kind').notNull(),
  },
  (table) => [
    ...policyRevisionConstraints('ccc_payment_term_policy', table),
    check(
      'ccc_payment_term_policy_field_scope_ck',
      sql`${table.scopeKind} in ('SELLER', 'CHANNEL_SELLER', 'MARKET_CHANNEL_SELLER', 'STOREFRONT_MARKET_CHANNEL_SELLER')`,
    ),
    check(
      'ccc_payment_term_policy_value_ck',
      sql`(${table.ruleKind} in ('APPLICABLE_PAYMENT_TERM_CONSTRAINT', 'FALLBACK_PAYMENT_TERM') and ${table.paymentTermResourceId} is not null and ${table.enabled} is null) or (${table.ruleKind} = 'EXPLICIT_PAYMENT_TERM_CHOICE_POLICY' and ${table.paymentTermResourceId} is null and ${table.enabled} is not null)`,
    ),
    optionalTrimmed('ccc_payment_term_policy_resource_ck', table.paymentTermResourceId),
  ],
);

export const commerceQuantityRuleRevisions = commerceCustomerContextSchema.table.withRLS(
  'commerce_quantity_rule_revisions',
  {
    ...policyRevisionColumns(),
    audience: text('audience'),
    maximum: text('maximum'),
    minimum: text('minimum'),
    multiple: text('multiple'),
    quantityTargetDivisibilityRevision: integer('quantity_target_divisibility_revision'),
    quantityTargetModuleId: text('quantity_target_module_id'),
    quantityTargetResourceId: text('quantity_target_resource_id'),
    quantityTargetResourceType: text('quantity_target_resource_type'),
    quantityTargetTenantId: uuid('quantity_target_tenant_id'),
    quantityUnitModuleId: text('quantity_unit_module_id').notNull(),
    quantityUnitResourceId: text('quantity_unit_resource_id').notNull(),
    quantityUnitResourceType: text('quantity_unit_resource_type').notNull(),
    quantityUnitRuleRevision: integer('quantity_unit_rule_revision'),
    quantityUnitTenantId: uuid('quantity_unit_tenant_id').notNull(),
    restrictionKind: text('restriction_kind').notNull(),
    ruleKind: text('rule_kind').notNull(),
    selectorKind: text('selector_kind').notNull(),
    selectorResourceId: text('selector_resource_id'),
    selectorResourceModuleId: text('selector_resource_module_id'),
    selectorResourceType: text('selector_resource_type'),
    selectorTenantId: uuid('selector_tenant_id'),
  },
  (table) => [
    ...policyRevisionConstraints('ccc_quantity_rule', table),
    check(
      'ccc_quantity_rule_field_scope_ck',
      sql`${table.scopeKind} in ('CHANNEL_SELLER', 'MARKET_CHANNEL_SELLER', 'STOREFRONT_MARKET_CHANNEL_SELLER')`,
    ),
    check(
      'ccc_quantity_rule_selector_ck',
      sql`(${table.selectorKind} = 'ALL' and ${table.selectorResourceModuleId} is null and ${table.selectorResourceType} is null and ${table.selectorResourceId} is null and ${table.selectorTenantId} is null) or (${table.selectorKind} = 'PRODUCT' and ${table.selectorResourceModuleId} = 'commerce.catalog' and ${table.selectorResourceType} = 'commerce.catalog.product' and ${table.selectorResourceId} is not null and ${table.selectorTenantId} = ${table.tenantId}) or (${table.selectorKind} = 'VARIANT' and ${table.selectorResourceModuleId} = 'commerce.catalog' and ${table.selectorResourceType} = 'commerce.catalog.variant' and ${table.selectorResourceId} is not null and ${table.selectorTenantId} = ${table.tenantId}) or (${table.selectorKind} = 'PACKAGE_OPTION' and ${table.selectorResourceModuleId} = 'commerce.catalog' and ${table.selectorResourceType} = 'commerce.catalog.package-definition' and ${table.selectorResourceId} is not null and ${table.selectorTenantId} = ${table.tenantId})`,
    ),
    check('ccc_quantity_rule_audience_ck', sql`${table.audience} in ('SHARED', 'ASSIGNMENT_ONLY')`),
    check('ccc_quantity_rule_kind_ck', sql`${table.ruleKind} in ('REPLACEABLE_ENVELOPE', 'NON_RELAXABLE_CONSTRAINT')`),
    check(
      'ccc_quantity_rule_basis_ck',
      sql`${table.quantityUnitModuleId} = 'commerce.catalog' and ${table.quantityUnitResourceType} = 'commerce.catalog.product-unit' and ${table.quantityUnitTenantId} = ${table.tenantId} and ((${table.quantityTargetModuleId} is null and ${table.quantityTargetResourceType} is null and ${table.quantityTargetResourceId} is null and ${table.quantityTargetTenantId} is null and ${table.quantityTargetDivisibilityRevision} is null and ${table.quantityUnitRuleRevision} is null) or (${table.quantityTargetModuleId} is not null and ${table.quantityTargetResourceType} is not null and ${table.quantityTargetResourceId} is not null and ${table.quantityTargetTenantId} is not null and ${table.quantityTargetDivisibilityRevision} is not null and ${table.quantityUnitRuleRevision} is not null and ${table.quantityTargetModuleId} = 'commerce.catalog' and ${table.quantityTargetResourceType} in ('commerce.catalog.variant', 'commerce.catalog.package-definition') and ${table.quantityTargetTenantId} = ${table.tenantId} and ${table.quantityTargetDivisibilityRevision} between 1 and 2147483647 and ${table.quantityUnitRuleRevision} between 1 and 2147483647))`,
    ),
    check(
      'ccc_quantity_rule_restriction_ck',
      sql`(${table.restrictionKind} = 'NO_COMMERCIAL_QUANTITY_RESTRICTION' and ${table.minimum} is null and ${table.maximum} is null and ${table.multiple} is null) or (${table.restrictionKind} = 'BOUNDED' and (${table.minimum} is null or (length(${table.minimum}) <= 80 and ${table.minimum} ~ '^(?:[1-9][0-9]*(?:[.][0-9]+)?|0[.]0*[1-9][0-9]*)$')) and (${table.maximum} is null or (length(${table.maximum}) <= 80 and ${table.maximum} ~ '^(?:[1-9][0-9]*(?:[.][0-9]+)?|0[.]0*[1-9][0-9]*)$')) and (${table.multiple} is null or (length(${table.multiple}) <= 80 and ${table.multiple} ~ '^(?:[1-9][0-9]*(?:[.][0-9]+)?|0[.]0*[1-9][0-9]*)$')) and (${table.minimum} is not null or ${table.maximum} is not null or ${table.multiple} is not null) and (${table.minimum} is null or ${table.maximum} is null or ${table.maximum}::numeric >= ${table.minimum}::numeric))`,
    ),
    optionalTrimmed('ccc_quantity_rule_selector_resource_ck', table.selectorResourceId),
    trimmed('ccc_quantity_rule_target_resource_ck', table.quantityTargetResourceId),
    trimmed('ccc_quantity_rule_unit_resource_ck', table.quantityUnitResourceId),
  ],
);

export const commerceQuantityRuleAssignments = commerceCustomerContextSchema.table.withRLS(
  'commerce_quantity_rule_assignments',
  {
    quantityRuleAssignmentId: uuid('quantity_rule_assignment_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    applicableFrom: timestamp('applicable_from', { withTimezone: true }),
    applicableTo: timestamp('applicable_to', { withTimezone: true }),
    effectiveFrom: effectiveFrom(),
    effectiveTo: effectiveTo(),
    idempotencyKey: text('idempotency_key').notNull(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    policyRevisionId: uuid('policy_revision_id').notNull(),
    profileKind: text('profile_kind').notNull(),
    profileResourceId: text('profile_resource_id').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_quantity_rule_assignments_scope_id_uk', table, table.quantityRuleAssignmentId),
    unique('ccc_quantity_rule_assignments_idempotency_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.idempotencyKey,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.policyRevisionId],
      foreignColumns: [
        commerceQuantityRuleRevisions.tenantId,
        commerceQuantityRuleRevisions.legalEntityId,
        commerceQuantityRuleRevisions.policyRevisionId,
      ],
      name: 'ccc_quantity_rule_assignments_revision_fk',
    }).onDelete('restrict'),
    check('ccc_quantity_rule_assignments_profile_ck', sql`${table.profileKind} in ('RETAIL', 'COUNTERPARTY')`),
    check('ccc_quantity_rule_assignments_lifecycle_ck', sql`${table.lifecycle} in ('SCHEDULED', 'ACTIVE', 'RETIRED')`),
    halfOpenPeriod('ccc_quantity_rule_assignments_period_ck', table),
    check(
      'ccc_quantity_rule_assignments_applicability_ck',
      sql`(${table.lifecycle} <> 'ACTIVE' or ${table.applicableFrom} is not null) and ((${table.applicableFrom} is null and ${table.applicableTo} is null) or (${table.applicableFrom} >= ${table.effectiveFrom} and (${table.effectiveTo} is null or ${table.applicableFrom} < ${table.effectiveTo}) and (${table.applicableTo} is null or (${table.applicableTo} > ${table.applicableFrom} and (${table.effectiveTo} is null or ${table.applicableTo} <= ${table.effectiveTo})))))`,
    ),
    trimmed('ccc_quantity_rule_assignments_profile_resource_ck', table.profileResourceId),
    trimmed('ccc_quantity_rule_assignments_idempotency_ck', table.idempotencyKey),
    optionalTrimmed('ccc_quantity_rule_assignments_reason_ck', table.reason),
    ...scopedPolicies('ccc_quantity_rule_assignments_rls', table),
  ],
);

export const customerCommercePolicyCompletenessGenerations = commerceCustomerContextSchema.table.withRLS(
  'customer_commerce_policy_completeness_generations',
  {
    customerCommercePolicyCompletenessGenerationId: uuid('customer_commerce_policy_completeness_generation_id')
      .defaultRandom()
      .primaryKey(),
    ...scopeColumns(),
    fieldFamily: text('field_family').notNull(),
    generation: bigint('generation', { mode: 'number' }).notNull(),
    nextApplicabilityBoundary: timestamp('next_applicability_boundary', { withTimezone: true }),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    ownerRevision: text('owner_revision').notNull(),
    predicateRef: text('predicate_ref').notNull(),
    stateMetadata: jsonb('state_metadata')
      .$type<DatabaseJsonObject>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
  },
  (table) => [
    scopeIdentity('ccc_policy_generations_scope_id_uk', table, table.customerCommercePolicyCompletenessGenerationId),
    unique('ccc_policy_generations_family_uk').on(table.tenantId, table.legalEntityId, table.fieldFamily),
    check(
      'ccc_policy_generations_family_ck',
      sql`${table.fieldFamily} in ('MARKET_BOOTSTRAP', 'PURCHASE_CURRENCY', 'PAYMENT_TERM', 'COMMERCE_QUANTITY_RULE', 'COMMERCE_QUANTITY_ASSIGNMENT')`,
    ),
    check('ccc_policy_generations_generation_ck', sql`${table.generation} > 0`),
    check(
      'ccc_policy_generations_owner_revision_ck',
      sql`${table.ownerRevision} = ${table.fieldFamily} || ':' || ${table.generation}::text`,
    ),
    check(
      'ccc_policy_generations_predicate_family_ck',
      sql`(${table.fieldFamily} = 'MARKET_BOOTSTRAP' and ${table.predicateRef} = 'commerce.customer-context.policy.market_bootstrap.current') or (${table.fieldFamily} = 'PURCHASE_CURRENCY' and ${table.predicateRef} = 'commerce.customer-context.policy.purchase_currency.current') or (${table.fieldFamily} = 'PAYMENT_TERM' and ${table.predicateRef} = 'commerce.customer-context.policy.payment_term.current') or (${table.fieldFamily} = 'COMMERCE_QUANTITY_RULE' and ${table.predicateRef} = 'commerce.customer-context.policy.commerce_quantity_rule.current') or (${table.fieldFamily} = 'COMMERCE_QUANTITY_ASSIGNMENT' and ${table.predicateRef} = 'commerce.customer-context.policy.commerce_quantity_assignment.current')`,
    ),
    check(
      'ccc_policy_generations_boundary_ck',
      sql`${table.nextApplicabilityBoundary} is null or ${table.nextApplicabilityBoundary} > ${table.observedAt}`,
    ),
    check('ccc_policy_generations_metadata_ck', sql`jsonb_typeof(${table.stateMetadata}) = 'object'`),
    trimmed('ccc_policy_generations_predicate_ck', table.predicateRef),
    trimmed('ccc_policy_generations_revision_ck', table.ownerRevision),
    ...scopedPolicies('ccc_policy_generations_rls', table),
  ],
);

const purchaseLimitColumns = () => ({
  amount: numeric('amount', { precision: 38, scale: 9 }),
  currencyCode: text('currency_code'),
  policyKind: text('policy_kind').notNull(),
});

const purchaseLimitConstraint = (
  name: string,
  table: Readonly<Record<'amount' | 'currencyCode' | 'policyKind', AnyPgColumn>>,
) =>
  check(
    name,
    sql`(${table.policyKind} in ('UNLIMITED', 'CLEARED') and ${table.amount} is null and ${table.currencyCode} is null) or (${table.policyKind} = 'MONETARY_LIMIT' and ${table.amount} is not null and ${table.amount} >= 0 and ${table.currencyCode} ~ '^[A-Z]{3}$')`,
  );

export const counterpartyPurchaseLimitDefaults = commerceCustomerContextSchema.table.withRLS(
  'counterparty_purchase_limit_defaults',
  {
    counterpartyPurchaseLimitDefaultId: uuid('counterparty_purchase_limit_default_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    counterpartyPurchasingProfileId: uuid('counterparty_purchasing_profile_id').notNull(),
    ...purchaseLimitColumns(),
    isCurrent: boolean('is_current').default(true).notNull(),
    revision: integer('revision').notNull(),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_limit_defaults_scope_id_uk', table, table.counterpartyPurchaseLimitDefaultId),
    unique('ccc_limit_defaults_profile_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.counterpartyPurchasingProfileId,
      table.revision,
    ),
    uniqueIndex('ccc_limit_defaults_current_uk')
      .on(table.tenantId, table.legalEntityId, table.counterpartyPurchasingProfileId)
      .where(sql`${table.isCurrent}`),
    foreignKey({
      columns: [table.tenantId, table.counterpartyPurchasingProfileId],
      foreignColumns: [
        counterpartyPurchasingProfiles.tenantId,
        counterpartyPurchasingProfiles.counterpartyPurchasingProfileId,
      ],
      name: 'ccc_limit_defaults_profile_fk',
    }).onDelete('restrict'),
    purchaseLimitConstraint('ccc_limit_defaults_value_ck', table),
    check(
      'ccc_limit_defaults_current_ck',
      sql`(${table.isCurrent} and ${table.supersededAt} is null) or (not ${table.isCurrent} and ${table.supersededAt} is not null)`,
    ),
    positiveRevision('ccc_limit_defaults_revision_ck', table.revision),
    optionalTrimmed('ccc_limit_defaults_reason_ck', table.reason),
    ...scopedPolicies('ccc_limit_defaults_scope', table),
  ],
);

export const principalPurchaseLimitOverrides = commerceCustomerContextSchema.table.withRLS(
  'principal_purchase_limit_overrides',
  {
    principalPurchaseLimitOverrideId: uuid('principal_purchase_limit_override_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    counterpartyPurchasingProfileId: uuid('counterparty_purchasing_profile_id').notNull(),
    principalId: uuid('principal_id').notNull(),
    ...purchaseLimitColumns(),
    isCurrent: boolean('is_current').default(true).notNull(),
    revision: integer('revision').notNull(),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_limit_overrides_scope_id_uk', table, table.principalPurchaseLimitOverrideId),
    unique('ccc_limit_overrides_pair_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.counterpartyPurchasingProfileId,
      table.principalId,
      table.revision,
    ),
    uniqueIndex('ccc_limit_overrides_current_uk')
      .on(table.tenantId, table.legalEntityId, table.counterpartyPurchasingProfileId, table.principalId)
      .where(sql`${table.isCurrent}`),
    foreignKey({
      columns: [table.tenantId, table.counterpartyPurchasingProfileId],
      foreignColumns: [
        counterpartyPurchasingProfiles.tenantId,
        counterpartyPurchasingProfiles.counterpartyPurchasingProfileId,
      ],
      name: 'ccc_limit_overrides_profile_fk',
    }).onDelete('restrict'),
    purchaseLimitConstraint('ccc_limit_overrides_value_ck', table),
    check(
      'ccc_limit_overrides_current_ck',
      sql`(${table.isCurrent} and ${table.supersededAt} is null) or (not ${table.isCurrent} and ${table.supersededAt} is not null)`,
    ),
    positiveRevision('ccc_limit_overrides_revision_ck', table.revision),
    optionalTrimmed('ccc_limit_overrides_reason_ck', table.reason),
    ...scopedPolicies('ccc_limit_overrides_scope', table),
  ],
);

/** Immutable, hash-addressed Purchase Proposal Revision snapshots. */
export const purchaseProposalRevisions = commerceCustomerContextSchema.table.withRLS(
  'purchase_proposal_revisions',
  {
    purchaseProposalRevisionId: uuid('purchase_proposal_revision_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    approvalEvaluation: text('approval_evaluation').notNull(),
    buyerPrincipalId: uuid('buyer_principal_id').notNull(),
    canonicalHash: text('canonical_hash').notNull(),
    canonicalizationVersion: text('canonicalization_version').notNull(),
    counterpartyResourceRef: text('counterparty_resource_ref').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    profileResourceRef: text('profile_resource_ref').notNull(),
    proposalRevisionResourceId: text('proposal_revision_resource_id').notNull(),
    proposalSequence: integer('proposal_sequence').notNull(),
    proposalSnapshot: jsonb('proposal_snapshot').$type<DatabaseJsonObject>().notNull(),
    revision: integer('revision').notNull(),
    sourceRevisionVector: jsonb('source_revision_vector').$type<readonly DatabaseJsonObject[]>().notNull(),
    state: text('state').default('CURRENT').notNull(),
    storefrontId: text('storefront_id').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_purchase_proposals_scope_id_uk', table, table.purchaseProposalRevisionId),
    unique('ccc_purchase_proposals_resource_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.proposalRevisionResourceId,
      table.revision,
    ),
    unique('ccc_purchase_proposals_hash_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.proposalRevisionResourceId,
      table.canonicalHash,
    ),
    unique('ccc_purchase_proposals_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    uniqueIndex('ccc_purchase_proposals_current_resource_uk')
      .on(table.tenantId, table.legalEntityId, table.proposalRevisionResourceId)
      .where(sql`${table.state} = 'CURRENT'`),
    uniqueIndex('ccc_purchase_proposals_current_cart_revision_uk')
      .on(
        table.tenantId,
        table.legalEntityId,
        sql`(${table.proposalSnapshot}->'sourceCart'->'cartRef'->>'moduleId')`,
        sql`(${table.proposalSnapshot}->'sourceCart'->'cartRef'->>'resourceType')`,
        sql`(${table.proposalSnapshot}->'sourceCart'->'cartRef'->>'resourceId')`,
        sql`(${table.proposalSnapshot}->'sourceCart'->'cartRef'->>'tenantId')`,
        sql`(${table.proposalSnapshot}->'sourceCart'->>'revision')`,
      )
      .where(sql`${table.state} = 'CURRENT'`),
    check('ccc_purchase_proposals_revision_ck', sql`${table.revision} > 0 and ${table.proposalSequence} > 0`),
    check(
      'ccc_purchase_proposals_snapshot_ck',
      sql`jsonb_typeof(${table.proposalSnapshot}) = 'object' and jsonb_typeof(${table.sourceRevisionVector}) = 'array'`,
    ),
    check('ccc_purchase_proposals_hash_ck', sql`${table.canonicalHash} ~ '^[a-f0-9]{64}$'`),
    check('ccc_purchase_proposals_state_ck', sql`${table.state} in ('CURRENT', 'SUPERSEDED', 'CONSUMED', 'CANCELLED')`),
    check(
      'ccc_purchase_proposals_approval_ck',
      sql`${table.approvalEvaluation} in ('APPROVAL_REQUIRED', 'WITHIN_LIMIT')`,
    ),
    trimmed('ccc_purchase_proposals_resource_ck', table.proposalRevisionResourceId),
    trimmed('ccc_purchase_proposals_counterparty_ref_ck', table.counterpartyResourceRef),
    trimmed('ccc_purchase_proposals_profile_ref_ck', table.profileResourceRef),
    trimmed('ccc_purchase_proposals_storefront_ck', table.storefrontId),
    trimmed('ccc_purchase_proposals_idempotency_ck', table.idempotencyKey),
    ...scopedPolicies('ccc_purchase_proposals_scope', table),
  ],
);

/** Versioned hierarchy policy snapshots. Rows are never updated after route capture. */
export const approvalHierarchies = commerceCustomerContextSchema.table.withRLS(
  'approval_hierarchies',
  {
    approvalHierarchyId: uuid('approval_hierarchy_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    counterpartyResourceRef: text('counterparty_resource_ref').notNull(),
    effectiveFrom: effectiveFrom(),
    effectiveTo: effectiveTo(),
    hierarchyResourceId: text('hierarchy_resource_id').notNull(),
    hierarchySnapshot: jsonb('hierarchy_snapshot').$type<DatabaseJsonObject>().notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    maximumAmount: numeric('maximum_amount', { precision: 38, scale: 9 }),
    maximumCurrencyCode: text('maximum_currency_code'),
    minimumAmount: numeric('minimum_amount', { precision: 38, scale: 9 }).notNull(),
    minimumCurrencyCode: text('minimum_currency_code').notNull(),
    ownerPrincipalId: uuid('owner_principal_id').notNull(),
    revision: integer('revision').notNull(),
    selfApprovalPolicy: text('self_approval_policy').notNull(),
    storefrontId: text('storefront_id'),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_approval_hierarchies_scope_id_uk', table, table.approvalHierarchyId),
    unique('ccc_approval_hierarchies_resource_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.hierarchyResourceId,
      table.revision,
    ),
    unique('ccc_approval_hierarchies_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    check('ccc_approval_hierarchies_revision_ck', sql`${table.revision} > 0`),
    check('ccc_approval_hierarchies_snapshot_ck', sql`jsonb_typeof(${table.hierarchySnapshot}) = 'object'`),
    check('ccc_approval_hierarchies_self_policy_ck', sql`${table.selfApprovalPolicy} in ('DENY', 'ALLOW')`),
    check(
      'ccc_approval_hierarchies_currency_ck',
      sql`${table.minimumCurrencyCode} ~ '^[A-Z]{3}$' and (${table.maximumCurrencyCode} is null or ${table.maximumCurrencyCode} ~ '^[A-Z]{3}$')`,
    ),
    check(
      'ccc_approval_hierarchies_range_ck',
      sql`${table.maximumAmount} is null or (${table.maximumCurrencyCode} = ${table.minimumCurrencyCode} and ${table.maximumAmount} >= ${table.minimumAmount})`,
    ),
    halfOpenPeriod('ccc_approval_hierarchies_period_ck', table),
    trimmed('ccc_approval_hierarchies_resource_ck', table.hierarchyResourceId),
    trimmed('ccc_approval_hierarchies_counterparty_ref_ck', table.counterpartyResourceRef),
    trimmed('ccc_approval_hierarchies_idempotency_ck', table.idempotencyKey),
    optionalTrimmed('ccc_approval_hierarchies_storefront_ck', table.storefrontId),
    ...scopedPolicies('ccc_approval_hierarchies_scope', table),
  ],
);

/** Captured route and level evidence; reroutes append a new immutable route row. */
export const approvalRoutes = commerceCustomerContextSchema.table.withRLS(
  'approval_routes',
  {
    approvalRouteId: uuid('approval_route_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    capturedAt: timestamp('captured_at', { withTimezone: true }).notNull(),
    currentLevelOrder: integer('current_level_order').notNull(),
    hierarchyResourceId: text('hierarchy_resource_id').notNull(),
    hierarchyRevision: integer('hierarchy_revision').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    proposalRevisionResourceId: text('proposal_revision_resource_id').notNull(),
    requestResourceId: text('request_resource_id').notNull(),
    rerouteReason: text('reroute_reason'),
    routeResourceId: text('route_resource_id').notNull(),
    routeSnapshot: jsonb('route_snapshot').$type<DatabaseJsonObject>().notNull(),
    status: text('status').default('PENDING').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_approval_routes_scope_id_uk', table, table.approvalRouteId),
    unique('ccc_approval_routes_resource_uk').on(table.tenantId, table.legalEntityId, table.routeResourceId),
    unique('ccc_approval_routes_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    check('ccc_approval_routes_snapshot_ck', sql`jsonb_typeof(${table.routeSnapshot}) = 'object'`),
    check('ccc_approval_routes_level_ck', sql`${table.hierarchyRevision} > 0 and ${table.currentLevelOrder} > 0`),
    check(
      'ccc_approval_routes_status_ck',
      sql`${table.status} in ('PENDING', 'APPROVED', 'REROUTE_REQUIRED', 'SUPERSEDED')`,
    ),
    trimmed('ccc_approval_routes_resource_ck', table.routeResourceId),
    trimmed('ccc_approval_routes_request_ck', table.requestResourceId),
    trimmed('ccc_approval_routes_proposal_ck', table.proposalRevisionResourceId),
    trimmed('ccc_approval_routes_hierarchy_ck', table.hierarchyResourceId),
    trimmed('ccc_approval_routes_idempotency_ck', table.idempotencyKey),
    optionalTrimmed('ccc_approval_routes_reason_ck', table.rerouteReason),
    ...scopedPolicies('ccc_approval_routes_scope', table),
  ],
);

/** Durable request aggregate with CAS revision and idempotency key. */
export const purchaseApprovalRequests = commerceCustomerContextSchema.table.withRLS(
  'purchase_approval_requests',
  {
    purchaseApprovalRequestId: uuid('purchase_approval_request_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    committedOrderRef: jsonb('committed_order_ref').$type<DatabaseJsonObject>(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    consumptionCommitmentId: text('consumption_commitment_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    lastDecisionResourceId: text('last_decision_resource_id'),
    proposalRevisionResourceId: text('proposal_revision_resource_id').notNull(),
    requestResourceId: text('request_resource_id').notNull(),
    requestRevision: integer('request_revision').default(1).notNull(),
    requestSnapshot: jsonb('request_snapshot').$type<DatabaseJsonObject>().notNull(),
    routeResourceId: text('route_resource_id').notNull(),
    status: text('status').default('PENDING').notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_approval_requests_scope_id_uk', table, table.purchaseApprovalRequestId),
    unique('ccc_approval_requests_resource_uk').on(table.tenantId, table.legalEntityId, table.requestResourceId),
    unique('ccc_approval_requests_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    uniqueIndex('ccc_approval_requests_active_proposal_uk')
      .on(table.tenantId, table.legalEntityId, table.proposalRevisionResourceId)
      .where(sql`${table.status} in ('PENDING', 'APPROVED')`),
    check('ccc_approval_requests_revision_ck', sql`${table.requestRevision} > 0`),
    check('ccc_approval_requests_snapshot_ck', sql`jsonb_typeof(${table.requestSnapshot}) = 'object'`),
    check(
      'ccc_approval_requests_status_ck',
      sql`${table.status} in ('PENDING', 'APPROVED', 'RETURNED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'SUPERSEDED', 'CONSUMED')`,
    ),
    check(
      'ccc_approval_requests_consumed_ck',
      sql`(${table.status} = 'CONSUMED' and ${table.consumedAt} is not null and ${table.committedOrderRef} is not null and ${table.consumptionCommitmentId} is not null) or (${table.status} <> 'CONSUMED' and ${table.consumedAt} is null and ${table.committedOrderRef} is null and ${table.consumptionCommitmentId} is null)`,
    ),
    trimmed('ccc_approval_requests_resource_ck', table.requestResourceId),
    trimmed('ccc_approval_requests_proposal_ck', table.proposalRevisionResourceId),
    trimmed('ccc_approval_requests_route_ck', table.routeResourceId),
    trimmed('ccc_approval_requests_idempotency_ck', table.idempotencyKey),
    ...scopedPolicies('ccc_approval_requests_scope', table),
  ],
);

/** Append-only decision evidence; request CAS is enforced by the owner routine. */
export const approvalDecisions = commerceCustomerContextSchema.table.withRLS(
  'approval_decisions',
  {
    approvalDecisionId: uuid('approval_decision_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    decision: text('decision').notNull(),
    decisionResourceId: text('decision_resource_id').notNull(),
    decisionSnapshot: jsonb('decision_snapshot').$type<DatabaseJsonObject>().notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    levelOrder: integer('level_order').notNull(),
    proposalRevisionResourceId: text('proposal_revision_resource_id').notNull(),
    requestResourceId: text('request_resource_id').notNull(),
    requestRevision: integer('request_revision').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_approval_decisions_scope_id_uk', table, table.approvalDecisionId),
    unique('ccc_approval_decisions_resource_uk').on(table.tenantId, table.legalEntityId, table.decisionResourceId),
    unique('ccc_approval_decisions_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    check('ccc_approval_decisions_kind_ck', sql`${table.decision} in ('APPROVE', 'RETURN', 'REJECT')`),
    check('ccc_approval_decisions_level_ck', sql`${table.levelOrder} > 0 and ${table.requestRevision} > 0`),
    check('ccc_approval_decisions_snapshot_ck', sql`jsonb_typeof(${table.decisionSnapshot}) = 'object'`),
    optionalTrimmed('ccc_approval_decisions_reason_ck', table.reason),
    trimmed('ccc_approval_decisions_resource_ck', table.decisionResourceId),
    trimmed('ccc_approval_decisions_request_ck', table.requestResourceId),
    trimmed('ccc_approval_decisions_proposal_ck', table.proposalRevisionResourceId),
    trimmed('ccc_approval_decisions_idempotency_ck', table.idempotencyKey),
    ...scopedPolicies('ccc_approval_decisions_scope', table),
  ],
);

/** Durable, bounded owner confirmations handed to the order handoff gate. */
export const approvalRevalidations = commerceCustomerContextSchema.table.withRLS(
  'approval_revalidations',
  {
    approvalRevalidationId: uuid('approval_revalidation_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    checkedAt: timestamp('checked_at', { withTimezone: true }).notNull(),
    evidence: jsonb('evidence').$type<DatabaseJsonObject>().notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    proposalHash: text('proposal_hash').notNull(),
    proposalRevisionResourceId: text('proposal_revision_resource_id').notNull(),
    requestResourceId: text('request_resource_id').notNull(),
    revalidationResourceId: text('revalidation_resource_id').notNull(),
    status: text('status').notNull(),
    validUntil: timestamp('valid_until', { withTimezone: true }).notNull(),
    ...operationAttribution(),
  },
  (table) => [
    scopeIdentity('ccc_approval_revalidations_scope_id_uk', table, table.approvalRevalidationId),
    unique('ccc_approval_revalidations_resource_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.revalidationResourceId,
    ),
    unique('ccc_approval_revalidations_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    check(
      'ccc_approval_revalidations_status_ck',
      sql`${table.status} in ('APPROVAL_VALID', 'ALREADY_CONSUMED', 'INVALID')`,
    ),
    check('ccc_approval_revalidations_hash_ck', sql`${table.proposalHash} ~ '^[a-f0-9]{64}$'`),
    check('ccc_approval_revalidations_evidence_ck', sql`jsonb_typeof(${table.evidence}) = 'object'`),
    check('ccc_approval_revalidations_period_ck', sql`${table.validUntil} > ${table.checkedAt}`),
    trimmed('ccc_approval_revalidations_resource_ck', table.revalidationResourceId),
    trimmed('ccc_approval_revalidations_request_ck', table.requestResourceId),
    trimmed('ccc_approval_revalidations_proposal_ck', table.proposalRevisionResourceId),
    trimmed('ccc_approval_revalidations_idempotency_ck', table.idempotencyKey),
    ...scopedPolicies('ccc_approval_revalidations_scope', table),
  ],
);

/** Immutable owner receipt committed atomically with the exact Privacy Measure effect. */
export const privacyMeasureExecutions = commerceCustomerContextSchema.table.withRLS(
  'privacy_measure_executions',
  {
    outcomeId: uuid('outcome_id').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    handoff: jsonb('handoff').$type<PrivacyMeasureHandoff>().notNull(),
    handoffFingerprint: text('handoff_fingerprint').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    measureId: text('measure_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    outcome: jsonb('outcome').$type<OwnerExecutionOutcome>().notNull(),
    owningCapability: text('owning_capability').notNull(),
    recordedAt: recordedAt(),
    sourceDecisionRef: text('source_decision_ref').notNull(),
    sourceDecisionRevision: integer('source_decision_revision').notNull(),
    taskId: text('task_id').notNull(),
  },
  (table) => [
    scopeIdentity('ccc_privacy_measure_executions_scope_outcome_uk', table, table.outcomeId),
    unique('ccc_privacy_measure_executions_idempotency_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.idempotencyKey,
    ),
    unique('ccc_privacy_measure_executions_measure_owner_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.measureId,
      table.owningCapability,
    ),
    positiveRevision('ccc_privacy_measure_executions_revision_ck', table.sourceDecisionRevision),
    check('ccc_privacy_measure_executions_handoff_ck', sql`jsonb_typeof(${table.handoff}) = 'object'`),
    check('ccc_privacy_measure_executions_outcome_ck', sql`jsonb_typeof(${table.outcome}) = 'object'`),
    check('ccc_privacy_measure_executions_fingerprint_ck', sql`${table.handoffFingerprint} ~ '^[a-f0-9]{64}$'`),
    ...scopedPolicies('ccc_privacy_measure_executions_scope', table),
  ],
);

export const purchaseProposalBases = commerceCustomerContextSchema.table.withRLS(
  'purchase_proposal_bases',
  {
    ...scopeColumns(),
    basisId: uuid('basis_id').notNull(),
    buyerPrincipalId: uuid('buyer_principal_id').notNull(),
    encodedBasis: jsonb('encoded_basis').notNull(),
    inputHash: text('input_hash').notNull(),
    intentKey: text('intent_key').notNull(),
    ...operationAttribution(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.basisId], name: 'ccc_proposal_bases_pk' }),
    unique('ccc_proposal_bases_intent_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.buyerPrincipalId,
      table.intentKey,
    ),
    ...scopedPolicies('ccc_proposal_bases', table),
  ],
);

export const customerGroupDefinitionSourceRoutes = commerceCustomerContextSchema.table.withRLS(
  'customer_group_definition_source_routes',
  {
    ...scopeColumns(),
    active: boolean('active').default(false).notNull(),
    generation: integer('generation').default(1).notNull(),
    issuer: text('issuer').notNull(),
    mappingRevision: text('mapping_revision'),
    namespace: text('namespace').notNull(),
    principalId: uuid('principal_id').notNull(),
    routeId: text('route_id').notNull(),
    routeRevision: text('route_revision').notNull(),
    sourceReaderPrincipalIds: uuid('source_reader_principal_ids')
      .array()
      .default(sql`ARRAY[]::uuid[]`)
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.routeId],
      name: 'ccc_group_def_source_routes_pk',
    }),
    positiveRevision('ccc_group_def_source_route_generation_ck', table.generation),
    check(
      'ccc_group_def_source_readers_ck',
      sql`cardinality(${table.sourceReaderPrincipalIds}) <= 32 and array_position(${table.sourceReaderPrincipalIds}, null) is null`,
    ),
    optionalTrimmed('ccc_group_def_source_route_mapping_ck', table.mappingRevision),
    trimmed('ccc_group_def_source_route_id_ck', table.routeId),
    trimmed('ccc_group_def_source_route_revision_ck', table.routeRevision),
    trimmed('ccc_group_def_source_route_issuer_ck', table.issuer),
    trimmed('ccc_group_def_source_route_namespace_ck', table.namespace),
    ...scopedPolicies('ccc_group_def_source_routes_scope', table),
  ],
);
export const customerGroupDefinitionSourceBindings = commerceCustomerContextSchema.table.withRLS(
  'customer_group_definition_source_bindings',
  {
    ...scopeColumns(),
    customerGroupId: uuid('customer_group_id').notNull(),
    issuer: text('issuer').notNull(),
    namespace: text('namespace').notNull(),
    recordId: text('record_id').notNull(),
    sourceCode: text('source_code').notNull(),
    sourceIntent: jsonb('source_intent').$type<DatabaseJsonObject>().notNull(),
    sourceOrder: integer('source_order').notNull(),
    sourceRevision: text('source_revision').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.issuer, table.namespace, table.recordId],
      name: 'ccc_group_def_source_bindings_pk',
    }),
    unique('ccc_group_def_source_binding_group_uk').on(table.tenantId, table.legalEntityId, table.customerGroupId),
    unique('ccc_group_def_source_binding_code_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.issuer,
      table.namespace,
      table.sourceCode,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.customerGroupId],
      foreignColumns: [customerGroups.tenantId, customerGroups.legalEntityId, customerGroups.customerGroupId],
      name: 'ccc_group_def_source_binding_group_fk',
    }).onDelete('restrict'),
    check('ccc_group_def_source_order_ck', sql`${table.sourceOrder} >= 0`),
    trimmed('ccc_group_def_source_binding_issuer_ck', table.issuer),
    trimmed('ccc_group_def_source_binding_namespace_ck', table.namespace),
    trimmed('ccc_group_def_source_binding_record_ck', table.recordId),
    trimmed('ccc_group_def_source_binding_code_ck', table.sourceCode),
    trimmed('ccc_group_def_source_binding_revision_ck', table.sourceRevision),
    ...scopedPolicies('ccc_group_def_source_bindings_scope', table),
  ],
);
export const customerGroupDefinitionSourceReceipts = commerceCustomerContextSchema.table.withRLS(
  'customer_group_definition_source_receipts',
  {
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    effectId: text('effect_id').notNull(),
    intent: jsonb('intent').$type<DatabaseJsonObject>().notNull(),
    issuer: text('issuer').notNull(),
    namespace: text('namespace').notNull(),
    recordedAt: recordedAt(),
    result: jsonb('result').$type<DatabaseJsonObject>().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.issuer, table.namespace, table.effectId],
      name: 'ccc_group_def_source_receipts_pk',
    }),
    trimmed('ccc_group_def_source_receipt_issuer_ck', table.issuer),
    trimmed('ccc_group_def_source_receipt_namespace_ck', table.namespace),
    trimmed('ccc_group_def_source_receipt_effect_ck', table.effectId),
    ...scopedPolicies('ccc_group_def_source_receipts_scope', table),
  ],
);

export const customerProfileSourceRoutes = commerceCustomerContextSchema.table.withRLS(
  'customer_profile_source_routes',
  {
    ...scopeColumns(),
    active: boolean('active').default(false).notNull(),
    generation: integer('generation').default(1).notNull(),
    issuer: text('issuer').notNull(),
    mappingRevision: text('mapping_revision').notNull(),
    namespace: text('namespace').notNull(),
    principalId: uuid('principal_id').notNull(),
    recordType: text('record_type').notNull(),
    routeId: text('route_id').notNull(),
    routeRevision: text('route_revision').notNull(),
    sourceReaderPrincipalIds: uuid('source_reader_principal_ids')
      .array()
      .default(sql`ARRAY[]::uuid[]`)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.routeId], name: 'ccc_profile_source_routes_pk' }),
    positiveRevision('ccc_profile_source_route_generation_ck', table.generation),
    check(
      'ccc_profile_source_readers_ck',
      sql`cardinality(${table.sourceReaderPrincipalIds}) <= 32 and array_position(${table.sourceReaderPrincipalIds}, null) is null`,
    ),
    trimmed('ccc_profile_source_route_id_ck', table.routeId),
    trimmed('ccc_profile_source_route_revision_ck', table.routeRevision),
    trimmed('ccc_profile_source_mapping_revision_ck', table.mappingRevision),
    trimmed('ccc_profile_source_route_issuer_ck', table.issuer),
    trimmed('ccc_profile_source_route_namespace_ck', table.namespace),
    trimmed('ccc_profile_source_record_type_ck', table.recordType),
    ...scopedPolicies('ccc_profile_source_routes_scope', table),
  ],
);
export const customerProfileSourceBindings = commerceCustomerContextSchema.table.withRLS(
  'customer_profile_source_bindings',
  {
    customerProfileId: uuid('customer_profile_id').notNull(),
    issuer: text('issuer').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    namespace: text('namespace').notNull(),
    partyResourceId: text('party_resource_id').notNull(),
    partyResourceRevision: text('party_resource_revision'),
    profileKind: text('profile_kind').notNull(),
    recordedAt: recordedAt(),
    recordId: text('record_id').notNull(),
    recordType: text('record_type').notNull(),
    sourceIntent: jsonb('source_intent').$type<DatabaseJsonObject>().notNull(),
    sourceOccurrenceId: text('source_occurrence_id').notNull(),
    sourceOrder: integer('source_order').notNull(),
    sourceRevision: text('source_revision').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.issuer, table.namespace, table.recordType, table.recordId],
      name: 'ccc_profile_source_bindings_pk',
    }),
    foreignKey({
      columns: [table.tenantId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.customerProfileId],
      name: 'ccc_profile_source_binding_profile_fk',
    }).onDelete('restrict'),
    // The owner proof of one profile reads every binding of that profile.
    index('ccc_profile_source_bindings_profile_idx').on(table.tenantId, table.legalEntityId, table.customerProfileId),
    check('ccc_profile_source_binding_kind_ck', sql`${table.profileKind} in ('RETAIL','COUNTERPARTY')`),
    check('ccc_profile_source_binding_order_ck', sql`${table.sourceOrder} >= 0`),
    trimmed('ccc_profile_source_binding_issuer_ck', table.issuer),
    trimmed('ccc_profile_source_binding_namespace_ck', table.namespace),
    trimmed('ccc_profile_source_binding_type_ck', table.recordType),
    trimmed('ccc_profile_source_binding_record_ck', table.recordId),
    ...tenantScopedPolicies('ccc_profile_source_bindings_scope', table),
  ],
);
export const customerProfileSourceReceipts = commerceCustomerContextSchema.table.withRLS(
  'customer_profile_source_receipts',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    effectId: text('effect_id').notNull(),
    intent: jsonb('intent').$type<DatabaseJsonObject>().notNull(),
    issuer: text('issuer').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    namespace: text('namespace').notNull(),
    ownerEvidence: jsonb('owner_evidence').$type<DatabaseJsonObject>(),
    profileKind: text('profile_kind').notNull(),
    recordedAt: recordedAt(),
    recordId: text('record_id').notNull(),
    recordType: text('record_type').notNull(),
    result: jsonb('result').$type<DatabaseJsonObject>().notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.issuer, table.namespace, table.recordType, table.effectId],
      name: 'ccc_profile_source_receipts_pk',
    }),
    foreignKey({
      columns: [table.tenantId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.customerProfileId],
      name: 'ccc_profile_source_receipt_profile_fk',
    }).onDelete('restrict'),
    ...tenantScopedPolicies('ccc_profile_source_receipts_scope', table),
  ],
);

export const customerPriceGroupAssignmentReceipts = commerceCustomerContextSchema.table.withRLS(
  'customer_price_group_assignment_receipts',
  {
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actionKey: text('action_key').notNull(),
    principalId: uuid('principal_id').notNull(),
    receipt: jsonb('receipt').$type<DatabaseJsonObject>().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.actionInvocationId],
      name: 'ccc_price_assignment_receipts_pk',
    }),
    check(
      'ccc_price_assignment_receipts_action_ck',
      sql`${table.actionKey} in ('commerce.customer-context.assign-customer-price-group','commerce.customer-context.assign-counterparty-price-group')`,
    ),
    check('ccc_price_assignment_receipts_json_ck', sql`jsonb_typeof(${table.receipt})='object'`),
    ...scopedPolicies('ccc_price_assignment_receipts_scope', table),
  ],
);

/** IČO belongs to the exact profile; Counterparty identity remains Tenant-global. */
export const customerProfileIcoTargetInventory = commerceCustomerContextSchema.table.withRLS(
  'customer_profile_ico_target_inventory',
  {
    customerProfileId: uuid('customer_profile_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    lifecycle: text('lifecycle').notNull(),
    profileKind: text('profile_kind').notNull(),
    revision: integer('revision').notNull(),
    subjectResourceId: text('subject_resource_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.customerProfileId], name: 'ccc_profile_ico_target_inventory_pk' }),
    foreignKey({
      columns: [table.tenantId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.customerProfileId],
      name: 'ccc_profile_ico_target_inventory_fk',
    }).onDelete('cascade'),
    ...tenantScopedPolicies('ccc_profile_ico_target_inventory', table),
  ],
);

export const customerProfileIcoAssertions = commerceCustomerContextSchema.table.withRLS(
  'customer_profile_ico_assertions',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    assertion: jsonb('assertion').$type<DatabaseJsonObject>().notNull(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    effectId: text('effect_id').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    intent: jsonb('intent').$type<DatabaseJsonObject>().notNull(),
    isCurrent: boolean('is_current').notNull(),
    normalizedValue: text('normalized_value'),
    recordedAt: recordedAt(),
    revision: integer('revision').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.customerProfileId, table.revision],
      name: 'ccc_profile_ico_assertions_pk',
    }),
    unique('ccc_profile_ico_effect_uk').on(table.tenantId, table.effectId),
    uniqueIndex('ccc_profile_ico_current_uk')
      .on(table.tenantId, table.customerProfileId)
      .where(sql`${table.isCurrent}`),
    foreignKey({
      columns: [table.tenantId, table.customerProfileId],
      foreignColumns: [customerProfiles.tenantId, customerProfiles.customerProfileId],
      name: 'ccc_profile_ico_profile_fk',
    }).onDelete('restrict'),
    check('ccc_profile_ico_value_ck', sql`${table.normalizedValue} is null or ${table.normalizedValue} ~ '^[0-9]{8}$'`),
    check(
      'ccc_profile_ico_current_ck',
      sql`not ${table.isCurrent} or (${table.normalizedValue} is not null and ${table.effectiveTo} is null)`,
    ),
    positiveRevision('ccc_profile_ico_revision_ck', table.revision),
    ...tenantScopedPolicies('ccc_profile_ico', table),
  ],
);

export const customerProfileIcoAuthority = commerceCustomerContextSchema.table.withRLS(
  'customer_profile_ico_authority',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    inventoryVersion: text('inventory_version').notNull(),
    partyFenceId: text('party_fence_id').notNull(),
    phase: text('phase').notNull(),
    plan: jsonb('plan').$type<DatabaseJsonObject>().notNull(),
    planId: text('plan_id').notNull(),
    recordedAt: recordedAt(),
    revision: integer('revision').default(1).notNull(),
    tenantId: uuid('tenant_id').primaryKey(),
  },
  (table) => [
    positiveRevision('ccc_profile_ico_authority_revision_ck', table.revision),
    check('ccc_profile_ico_authority_phase_ck', sql`${table.phase} in ('STAGING', 'COMMERCE')`),
    ...tenantScopedPolicies('ccc_profile_ico_authority', table),
  ],
);

export const savedAddressSourceRoutes = commerceCustomerContextSchema.table.withRLS(
  'saved_address_source_routes',
  {
    ...scopeColumns(),
    active: boolean('active').default(false).notNull(),
    generation: integer('generation').default(1).notNull(),
    issuer: text('issuer').notNull(),
    mappingRevision: text('mapping_revision').notNull(),
    namespace: text('namespace').notNull(),
    principalId: uuid('principal_id').notNull(),
    recordType: text('record_type').notNull(),
    routeRef: text('route_ref').notNull(),
    routeRevision: text('route_revision').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.routeRef],
      name: 'ccc_saved_address_source_routes_pk',
    }),
    positiveRevision('ccc_saved_address_source_route_generation_ck', table.generation),
    trimmed('ccc_saved_address_source_route_ref_ck', table.routeRef),
    trimmed('ccc_saved_address_source_route_revision_ck', table.routeRevision),
    trimmed('ccc_saved_address_source_route_mapping_ck', table.mappingRevision),
    trimmed('ccc_saved_address_source_route_issuer_ck', table.issuer),
    trimmed('ccc_saved_address_source_route_namespace_ck', table.namespace),
    trimmed('ccc_saved_address_source_route_type_ck', table.recordType),
    ...scopedPolicies('ccc_saved_address_source_routes_scope', table),
  ],
);

/**
 * Append-only audit record of every Commerce source route generation: the stored route document before and
 * after the change, with the acting principal, Action invocation and reason. No source authorization reads it.
 */
export const customerSourceRouteHistory = commerceCustomerContextSchema.table.withRLS(
  'customer_source_route_history',
  {
    ...scopeColumns(),
    actingPrincipalId: uuid('acting_principal_id').notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    currentRoute: jsonb('current_route').$type<DatabaseJsonObject>().notNull(),
    generation: integer('generation').notNull(),
    previousRoute: jsonb('previous_route').$type<DatabaseJsonObject>(),
    reason: text('reason').notNull(),
    recordedAt: recordedAt(),
    routeId: text('route_id').notNull(),
    routeKind: text('route_kind').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.routeKind, table.routeId, table.generation],
      name: 'ccc_source_route_history_pk',
    }),
    unique('ccc_source_route_history_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    check(
      'ccc_source_route_history_kind_ck',
      sql`${table.routeKind} in ('PROFILE', 'GROUP_DEFINITION', 'MEMBERSHIP', 'SAVED_ADDRESS')`,
    ),
    check(
      'ccc_source_route_history_document_ck',
      sql`jsonb_typeof(${table.currentRoute}) = 'object' and (${table.previousRoute} is null or jsonb_typeof(${table.previousRoute}) = 'object')`,
    ),
    positiveRevision('ccc_source_route_history_generation_ck', table.generation),
    trimmed('ccc_source_route_history_route_ck', table.routeId),
    trimmed('ccc_source_route_history_reason_ck', table.reason),
    ...scopedPolicies('ccc_source_route_history_scope', table),
  ],
);
export const savedAddressSourceBindings = commerceCustomerContextSchema.table.withRLS(
  'saved_address_source_bindings',
  {
    ...scopeColumns(),
    customerProfileId: uuid('customer_profile_id').notNull(),
    issuer: text('issuer').notNull(),
    namespace: text('namespace').notNull(),
    recordId: text('record_id').notNull(),
    recordType: text('record_type').notNull(),
    savedAddressId: uuid('saved_address_id').notNull(),
    sourceOrder: integer('source_order').notNull(),
    sourceRevision: text('source_revision').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.tenantId,
        table.legalEntityId,
        table.issuer,
        table.namespace,
        table.recordType,
        table.recordId,
        table.customerProfileId,
      ],
      name: 'ccc_saved_address_source_bindings_pk',
    }),
    unique('ccc_saved_address_source_binding_native_uk').on(table.tenantId, table.legalEntityId, table.savedAddressId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.savedAddressId],
      foreignColumns: [savedAddresses.tenantId, savedAddresses.legalEntityId, savedAddresses.savedAddressId],
      name: 'ccc_saved_address_source_binding_native_fk',
    }).onDelete('restrict'),
    check('ccc_saved_address_source_binding_order_ck', sql`${table.sourceOrder} >= 0`),
    trimmed('ccc_saved_address_source_binding_issuer_ck', table.issuer),
    trimmed('ccc_saved_address_source_binding_namespace_ck', table.namespace),
    trimmed('ccc_saved_address_source_binding_type_ck', table.recordType),
    trimmed('ccc_saved_address_source_binding_record_ck', table.recordId),
    trimmed('ccc_saved_address_source_binding_revision_ck', table.sourceRevision),
    ...scopedPolicies('ccc_saved_address_source_bindings_scope', table),
  ],
);
export const savedAddressSourceReceipts = commerceCustomerContextSchema.table.withRLS(
  'saved_address_source_receipts',
  {
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actionKey: text('action_key').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    effectId: text('effect_id').notNull(),
    issuer: text('issuer').notNull(),
    namespace: text('namespace').notNull(),
    recordedAt: recordedAt(),
    recordedAuthContextRef: text('recorded_auth_context_ref').notNull(),
    requestHash: text('request_hash').notNull(),
    result: jsonb('result').$type<DatabaseJsonObject>().notNull(),
    source: jsonb('source').$type<DatabaseJsonObject>().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.issuer, table.namespace, table.effectId],
      name: 'ccc_saved_address_source_receipts_pk',
    }),
    unique('ccc_saved_address_source_receipt_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    // The first source ADD can itself have reused a manual address, whose last writer is not the source.
    index('ccc_saved_address_source_first_add_idx')
      .on(
        table.tenantId,
        table.legalEntityId,
        sql`(${table.result} #>> '{savedAddressRef,resourceId}')`,
        table.recordedAt,
        table.actionInvocationId,
      )
      .where(sql`${table.actionKey} = 'commerce.customer-context.add-saved-address'`),
    check('ccc_saved_address_source_receipt_hash_ck', sql`${table.requestHash} ~ '^[0-9a-f]{64}$'`),
    trimmed('ccc_saved_address_source_receipt_issuer_ck', table.issuer),
    trimmed('ccc_saved_address_source_receipt_namespace_ck', table.namespace),
    trimmed('ccc_saved_address_source_receipt_effect_ck', table.effectId),
    trimmed('ccc_saved_address_source_receipt_action_ck', table.actionKey),
    trimmed('ccc_saved_address_source_receipt_context_ck', table.recordedAuthContextRef),
    ...scopedPolicies('ccc_saved_address_source_receipts_scope', table),
  ],
);

export const customerProfileIcoMigrationHistory = commerceCustomerContextSchema.table.withRLS(
  'customer_profile_ico_migration_history',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    archivedAt: timestamp('archived_at', { withTimezone: true }).defaultNow().notNull(),
    inventoryVersion: text('inventory_version').notNull(),
    partyFenceId: text('party_fence_id').notNull(),
    phase: text('phase').notNull(),
    plan: jsonb('plan').$type<DatabaseJsonObject>().notNull(),
    planId: text('plan_id').notNull(),
    recordedAt: recordedAt(),
    revision: integer('revision').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.revision], name: 'ccc_profile_ico_migration_history_pk' }),
    positiveRevision('ccc_profile_ico_migration_history_revision_ck', table.revision),
    check('ccc_profile_ico_migration_history_phase_ck', sql`${table.phase} in ('STAGING','COMMERCE')`),
    ...tenantScopedPolicies('ccc_profile_ico_migration_history_scope', table),
  ],
);

const commerceCustomerContextDatabaseSchema = {
  accessMutationJournal,
  addressBookReconciliationReceipts,
  approvalDecisions,
  approvalHierarchies,
  approvalRevalidations,
  approvalRoutes,
  commerceQuantityRuleAssignments,
  commerceQuantityRuleRevisions,
  counterpartyAccessInvitations,
  counterpartyCommerceAccessGrants,
  counterpartyInvitationClaimAttempts,
  counterpartyInvitationClaimProofs,
  counterpartyPurchaseLimitDefaults,
  counterpartyPurchasingProfiles,
  customerAddressDefaults,
  customerCommercePolicyCompletenessGenerations,
  customerConsentReceipts,
  customerGroupDefinitionSourceBindings,
  customerGroupDefinitionSourceReceipts,
  customerGroupDefinitionSourceRoutes,
  customerGroupLifecyclePeriods,
  customerGroupMemberships,
  customerGroupMembershipSnapshotProofs,
  customerGroupMembershipSourceReceipts,
  customerGroupMembershipSourceRoutes,
  customerGroupRevisions,
  customerGroups,
  customerPaymentTermEntitlements,
  customerPaymentTermPreferences,
  customerPriceGroupAssignmentReceipts,
  customerPriceGroupAssignments,
  customerProfileAliases,
  customerProfileIcoAssertions,
  customerProfileIcoAuthority,
  customerProfileIcoMigrationHistory,
  customerProfileIcoTargetInventory,
  customerProfileLifecycleHistory,
  customerProfiles,
  customerProfileSourceBindings,
  customerProfileSourceReceipts,
  customerProfileSourceRoutes,
  customerSettingRevisions,
  customerSourceRouteHistory,
  demoNewsletterChoices,
  gatewayAssertionRedemptions,
  guestRetailAttributions,
  guestSessions,
  marketBootstrapPolicyCandidateGenerations,
  marketBootstrapPolicyCandidateRevisions,
  marketBootstrapPolicyRevisions,
  marketRetirementReservations,
  partyMergeProfileObservations,
  paymentTermPolicyRevisions,
  paymentTermRetirementReservations,
  portalEnrollmentAttempts,
  portalEnrollmentOwnerOperations,
  principalPurchaseLimitOverrides,
  privacyMeasureExecutions,
  profileReconciliationCaseMembers,
  profileReconciliationCases,
  profileReconciliationOwnerOutcomes,
  purchaseApprovalRequests,
  purchaseCandidateEvidence,
  purchaseCurrencyPolicyRevisions,
  purchaseProposalBases,
  purchaseProposalRevisions,
  retailCustomerProfiles,
  retailPortalPermissionGrantTransitions,
  retailPortalProfileBindingHistory,
  retailPortalProfileBindings,
  savedAddresses,
  savedAddressSourceBindings,
  savedAddressSourceReceipts,
  savedAddressSourceRoutes,
} as const;

export const COMMERCE_CUSTOMER_CONTEXT_TABLES = [
  customerProfileIcoMigrationHistory,
  savedAddressSourceRoutes,
  customerSourceRouteHistory,
  savedAddressSourceBindings,
  savedAddressSourceReceipts,
  customerPriceGroupAssignmentReceipts,
  customerProfileSourceReceipts,
  customerProfileSourceBindings,
  customerProfileSourceRoutes,
  customerProfileIcoTargetInventory,
  customerGroupDefinitionSourceReceipts,
  customerGroupDefinitionSourceBindings,
  customerGroupDefinitionSourceRoutes,
  customerProfileIcoAssertions,
  customerProfileIcoAuthority,
  purchaseProposalBases,
  gatewayAssertionRedemptions,
  accessMutationJournal,
  addressBookReconciliationReceipts,
  customerConsentReceipts,
  demoNewsletterChoices,
  portalEnrollmentAttempts,
  portalEnrollmentOwnerOperations,
  counterpartyAccessInvitations,
  counterpartyCommerceAccessGrants,
  counterpartyInvitationClaimAttempts,
  counterpartyInvitationClaimProofs,
  counterpartyPurchaseLimitDefaults,
  counterpartyPurchasingProfiles,
  commerceQuantityRuleAssignments,
  commerceQuantityRuleRevisions,
  customerAddressDefaults,
  customerCommercePolicyCompletenessGenerations,
  customerGroupMemberships,
  customerGroupMembershipSnapshotProofs,
  customerGroupMembershipSourceRoutes,
  customerGroupMembershipSourceReceipts,
  customerGroupLifecyclePeriods,
  customerGroupRevisions,
  customerGroups,
  customerPaymentTermEntitlements,
  customerPaymentTermPreferences,
  paymentTermRetirementReservations,
  paymentTermPolicyRevisions,
  customerPriceGroupAssignments,
  customerProfileAliases,
  customerProfileLifecycleHistory,
  customerProfiles,
  customerSettingRevisions,
  guestRetailAttributions,
  guestSessions,
  purchaseCandidateEvidence,
  marketBootstrapPolicyCandidateGenerations,
  marketBootstrapPolicyCandidateRevisions,
  marketRetirementReservations,
  partyMergeProfileObservations,
  principalPurchaseLimitOverrides,
  purchaseCurrencyPolicyRevisions,
  purchaseProposalRevisions,
  approvalHierarchies,
  approvalRoutes,
  purchaseApprovalRequests,
  approvalDecisions,
  approvalRevalidations,
  profileReconciliationCaseMembers,
  profileReconciliationCases,
  profileReconciliationOwnerOutcomes,
  privacyMeasureExecutions,
  retailCustomerProfiles,
  retailPortalProfileBindingHistory,
  retailPortalProfileBindings,
  retailPortalPermissionGrantTransitions,
  savedAddresses,
  marketBootstrapPolicyRevisions,
] as const;

/** Relational Queries v2 entry point for the owner-local database. */
export const commerceCustomerContextRelations = defineRelations(commerceCustomerContextDatabaseSchema);
