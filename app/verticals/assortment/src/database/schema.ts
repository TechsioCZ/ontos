import { ASSORTMENT_REQUEST_IDENTITY, tenantLegalEntityRlsPolicies, tenantRlsPolicies } from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import type { Schema } from 'effect';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn, PgTableExtraConfigValue } from 'drizzle-orm/pg-core';

/** Private persistence schema. Other owners use generated Assortment contracts. */
export const ASSORTMENT_SCHEMA_NAME = 'assortment';

export const ASSORTMENT_TABLE_INVENTORY = [
  'assortment_stable_rules',
  'assortment_rule_revisions',
  'assortment_rule_retirement_facts',
  'assortment_applicability_bindings',
  'assortment_applicability_binding_end_facts',
  'assortment_closed_boundaries',
  'assortment_closed_boundary_end_facts',
  'assortment_admission_sets',
  'assortment_admission_set_entries',
  'assortment_collection_revisions',
  'assortment_decision_set_fences',
  'assortment_decision_evidence',
  'assortment_purchase_evidence_bindings',
  'assortment_commitment_confirmations',
  'assortment_guest_browse_contexts',
] as const;

export const DECISION_SET_FENCE_SOURCE_TABLES = [
  'assortment_stable_rules',
  'assortment_rule_revisions',
  'assortment_rule_retirement_facts',
  'assortment_applicability_bindings',
  'assortment_applicability_binding_end_facts',
  'assortment_closed_boundaries',
  'assortment_closed_boundary_end_facts',
  'assortment_admission_sets',
  'assortment_admission_set_entries',
  'assortment_collection_revisions',
] as const;

/** Sealed Guest discovery coverage: staged builds, page receipts, positive Product proofs and seals. */
export const GUEST_COVERAGE_TABLE_INVENTORY = [
  'guest_coverage_builds',
  'guest_coverage_pages',
  'guest_coverage_members',
  'guest_coverage_seals',
] as const;

export const assortmentSchema = pgSchema(ASSORTMENT_SCHEMA_NAME);

/** One-use assertion replay evidence written before the authenticated Tenant scope is installed. */
export const gatewayAssertionRedemptions = assortmentSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('assortment_gateway_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('assortment_gateway_redemptions_expiry_idx').on(table.expiresAt),
  ],
);

/** Only the migration identity enrolls finite internal fixture write capabilities. */
export const c14RuleFixturePermits = assortmentSchema.table.withRLS(
  'c14_rule_fixture_permits',
  {
    commandDigest: text('command_digest').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    permitDigest: text('permit_digest').primaryKey(),
    principalId: uuid('principal_id').notNull(),
    sourcePrincipalId: uuid('source_principal_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    check('assortment_c14_permits_command_digest_ck', sql`${table.commandDigest} ~ '^[0-9a-f]{64}$'`),
    check('assortment_c14_permits_permit_digest_ck', sql`${table.permitDigest} ~ '^[0-9a-f]{64}$'`),
  ],
);

const scopeColumns = () => ({
  tenantId: uuid('tenant_id').notNull(),
  legalEntityId: uuid('legal_entity_id').notNull(),
});

const scopeIdentity = (
  name: string,
  table: Readonly<Record<'tenantId' | 'legalEntityId', AnyPgColumn>>,
  id: AnyPgColumn,
) => unique(name).on(table.tenantId, table.legalEntityId, id);

const tenantIdentity = (name: string, table: Readonly<Record<'tenantId', AnyPgColumn>>, id: AnyPgColumn) =>
  unique(name).on(table.tenantId, id);

const attribution = () => ({
  actionInvocationId: uuid('action_invocation_id').notNull(),
  actorPrincipalId: uuid('actor_principal_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  provenanceRef: text('provenance_ref').notNull(),
  reason: text('reason').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
});

const trustedTenant = (table: Readonly<Record<'tenantId', AnyPgColumn>>) =>
  sql`${table.tenantId} = (select trust.current_tenant_id())`;
const trustedSeller = (table: Readonly<Record<'tenantId' | 'legalEntityId', AnyPgColumn>>) =>
  sql`${trustedTenant(table)} and ${table.legalEntityId} = (select trust.current_legal_entity_id())`;

const requestPolicies = (prefix: string, predicate: ReturnType<typeof trustedTenant>, insertPredicate = predicate) => [
  pgPolicy(`${prefix}_request_select`, { for: 'select', to: ASSORTMENT_REQUEST_IDENTITY.role, using: predicate }),
  pgPolicy(`${prefix}_request_insert`, {
    for: 'insert',
    to: ASSORTMENT_REQUEST_IDENTITY.role,
    withCheck: insertPredicate,
  }),
];

/**
 * The coverage verification routine runs as the owner under FORCE RLS; it sees only the calling Assortment request
 * session's own seller rows, and nothing for any other session.
 */
const verificationRoutinePolicy = (
  prefix: string,
  table: Readonly<Record<'tenantId' | 'legalEntityId', AnyPgColumn>>,
) =>
  pgPolicy(`${prefix}_verification_routine`, {
    for: 'select',
    to: 'public',
    using: sql`session_user = 'assortment_runtime' and ${trustedSeller(table)}`,
  });

// FORCE RLS applies to the lifecycle definer and its admission consistency trigger.
const lifecyclePolicies = (
  prefix: string,
  relation: (typeof ASSORTMENT_TABLE_INVENTORY)[number],
  scope: ReturnType<typeof trustedTenant>,
) => {
  const target = sql.raw(`'assortment.${relation}'::regclass`);
  const predicate = sql`session_user = 'assortment_runtime' and current_user <> session_user and current_user = (select pg_catalog.pg_get_userbyid(relowner) from pg_catalog.pg_class where oid = ${target}) and ${scope}`;
  const insert = pgPolicy(`${prefix}_lifecycle_insert`, { for: 'insert', to: 'public', withCheck: predicate });
  if (
    relation !== 'assortment_admission_sets' &&
    relation !== 'assortment_admission_set_entries' &&
    relation !== 'assortment_collection_revisions'
  ) {
    return [insert];
  }
  return [insert, pgPolicy(`${prefix}_lifecycle_select`, { for: 'select', to: 'public', using: predicate })];
};
/** The reserved names of the rules a source owns, written under a company by the source visibility Action. */
export const SOURCE_VISIBILITY_CODE_PREFIX = 'source-visibility.';
export const SOURCE_VISIBILITY_PROVENANCE_PREFIX = 'source-visibility:';

/**
 * Rules are Tenant facts and ordinary writers hold no company scope. The source visibility Action writes the rule and
 * its company Binding in one transaction, so it may also add its own reserved rules while a company scope is installed.
 */
const sourceVisibilityInsert = (
  prefix: string,
  table: Readonly<Record<'tenantId' | 'provenanceRef', AnyPgColumn>>,
  reservedRow: ReturnType<typeof trustedTenant>,
) =>
  pgPolicy(`${prefix}_source_visibility_insert`, {
    for: 'insert',
    to: ASSORTMENT_REQUEST_IDENTITY.role,
    withCheck: sql`${trustedTenant(table)}
      and (select trust.current_legal_entity_id()) is not null
      and starts_with(${table.provenanceRef}, 'source-visibility:')
      and ${reservedRow}`,
  });

const nonFixtureProvenance = (column: AnyPgColumn) => sql`not starts_with(${column}, 'internal-c14-assortment:')`;

const scopedPolicies = (
  prefix: string,
  table: Readonly<Record<'tenantId' | 'legalEntityId', AnyPgColumn>>,
  ordinaryGuard?: ReturnType<typeof trustedTenant>,
) => {
  const scope = trustedSeller(table);
  return [
    ...tenantLegalEntityRlsPolicies(prefix, table.tenantId, table.legalEntityId),
    ...requestPolicies(prefix, scope, ordinaryGuard === undefined ? scope : sql`${scope} and ${ordinaryGuard}`),
  ];
};

const tenantPolicies = (
  prefix: string,
  table: Readonly<Record<'tenantId', AnyPgColumn>>,
  ordinaryGuard?: ReturnType<typeof trustedTenant>,
) => {
  const scope = sql`${trustedTenant(table)} and (select trust.current_legal_entity_id()) is null`;
  return [
    ...tenantRlsPolicies(prefix, table.tenantId),
    ...requestPolicies(
      prefix,
      trustedTenant(table),
      ordinaryGuard === undefined ? scope : sql`${scope} and ${ordinaryGuard}`,
    ),
  ];
};

const fixtureRoutineInsert = (
  prefix: string,
  table: Readonly<Record<'tenantId' | 'provenanceRef', AnyPgColumn>>,
  legalEntityColumn?: AnyPgColumn,
) => {
  const legalEntityMatches =
    legalEntityColumn === undefined ? sql`true` : sql`${legalEntityColumn} = (select trust.current_legal_entity_id())`;
  return pgPolicy(`${prefix}_c14_fixture_insert`, {
    for: 'insert',
    to: 'public',
    withCheck: sql`current_user <> session_user
      and ${table.tenantId} = (select trust.current_tenant_id())
      and ${table.provenanceRef} ~ '^internal-c14-assortment:[0-9a-f]{64}$'
      and ${legalEntityMatches}`,
  });
};

const trimmed = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} = btrim(${column}) and length(${column}) between 1 and 1000`);

const positive = (name: string, column: AnyPgColumn) => check(name, sql`${column} > 0`);

/** Immutable governance shell. Retirement is represented by an append-only fact. */
export const stableRules = assortmentSchema.table.withRLS(
  'assortment_stable_rules',
  {
    stableRuleId: uuid('stable_rule_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    stableCode: text('stable_code').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    ...attribution(),
  },
  (table) => [
    tenantIdentity('assortment_stable_rules_scope_id_uk', table, table.stableRuleId),
    unique('assortment_stable_rules_code_uk').on(table.tenantId, table.stableCode),
    unique('assortment_stable_rules_idempotency_uk').on(table.tenantId, table.idempotencyKey),
    check('assortment_stable_rules_code_ck', sql`${table.stableCode} ~ '^[a-z][a-z0-9._-]{0,127}$'`),
    trimmed('assortment_stable_rules_provenance_ck', table.provenanceRef),
    ...tenantPolicies(
      'assortment_stable_rules_scope',
      table,
      sql`${table.stableCode} !~ '^symmy-[0-9a-f]{64}$' and ${nonFixtureProvenance(table.provenanceRef)}`,
    ),
    pgPolicy('assortment_stable_rules_request_lock', {
      for: 'update',
      to: ASSORTMENT_REQUEST_IDENTITY.role,
      using: trustedTenant(table),
      withCheck: sql`false`,
    }),
    fixtureRoutineInsert('assortment_stable_rules', table),
    sourceVisibilityInsert(
      'assortment_stable_rules',
      table,
      sql`starts_with(${table.stableCode}, 'source-visibility.')`,
    ),
  ],
);

/** Immutable ordinary policy meaning; it owns no scope or effective lifecycle. */
export const ruleRevisions = assortmentSchema.table.withRLS(
  'assortment_rule_revisions',
  {
    ruleRevisionId: uuid('rule_revision_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    stableRuleId: uuid('stable_rule_id').notNull(),
    revisionNumber: integer('revision_number').notNull(),
    purpose: text('purpose').notNull(),
    effect: text('effect').notNull(),
    selectorKind: text('selector_kind').notNull(),
    selectorTargetOwnerModuleId: text('selector_target_owner_module_id'),
    selectorTargetResourceId: text('selector_target_resource_id'),
    selectorTargetResourceType: text('selector_target_resource_type'),
    semanticFingerprint: text('semantic_fingerprint').notNull(),
    ...attribution(),
  },
  (table) => [
    tenantIdentity('assortment_rule_revisions_scope_id_uk', table, table.ruleRevisionId),
    unique('assortment_rule_revisions_stable_number_uk').on(table.tenantId, table.stableRuleId, table.revisionNumber),
    unique('assortment_rule_revisions_idempotency_uk').on(table.tenantId, table.idempotencyKey),
    foreignKey({
      columns: [table.tenantId, table.stableRuleId],
      foreignColumns: [stableRules.tenantId, stableRules.stableRuleId],
      name: 'assortment_rule_revisions_stable_rule_fk',
    }).onDelete('restrict'),
    index('assortment_rule_revisions_current_idx').on(table.tenantId, table.stableRuleId),
    positive('assortment_rule_revisions_number_ck', table.revisionNumber),
    check('assortment_rule_revisions_purpose_ck', sql`${table.purpose} in ('VISIBILITY', 'PURCHASE')`),
    check('assortment_rule_revisions_effect_ck', sql`${table.effect} in ('ALLOW', 'DENY')`),
    check(
      'assortment_rule_revisions_selector_ck',
      sql`${table.selectorKind} in ('ALL', 'CATEGORY', 'PRODUCT', 'VARIANT', 'PACKAGE_OPTION') and ((${table.selectorKind} = 'ALL' and ${table.selectorTargetOwnerModuleId} is null and ${table.selectorTargetResourceId} is null and ${table.selectorTargetResourceType} is null) or (${table.selectorKind} <> 'ALL' and ${table.selectorTargetResourceId} is not null and ${table.selectorTargetResourceType} is not null and (${table.selectorTargetOwnerModuleId} is null or ${table.selectorTargetOwnerModuleId} ~ '^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$')))`,
    ),
    check(
      'assortment_rule_revisions_purpose_selector_ck',
      sql`${table.purpose} = 'PURCHASE' or ${table.selectorKind} in ('ALL', 'CATEGORY', 'PRODUCT')`,
    ),
    check('assortment_rule_revisions_fingerprint_ck', sql`${table.semanticFingerprint} ~ '^[0-9a-f]{64}$'`),
    trimmed('assortment_rule_revisions_provenance_ck', table.provenanceRef),
    ...tenantPolicies('assortment_rule_revisions_scope', table, nonFixtureProvenance(table.provenanceRef)),
    fixtureRoutineInsert('assortment_rule_revisions', table),
    sourceVisibilityInsert(
      'assortment_rule_revisions',
      table,
      // The source creates a rule with its only revision; it never adds meaning to a rule somebody else holds.
      sql`${table.purpose} = 'VISIBILITY' and ${table.selectorKind} = 'PRODUCT' and ${table.revisionNumber} = 1
        and exists (select 1 from ${stableRules}
          where ${stableRules.tenantId} = ${table.tenantId}
            and ${stableRules.stableRuleId} = ${table.stableRuleId}
            and starts_with(${stableRules.stableCode}, 'source-visibility.'))`,
    ),
  ],
);

export const ruleRetirementFacts = assortmentSchema.table.withRLS(
  'assortment_rule_retirement_facts',
  {
    ruleRetirementFactId: uuid('rule_retirement_fact_id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    stableRuleId: uuid('stable_rule_id').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    ...attribution(),
  },
  (table) => [
    tenantIdentity('assortment_rule_retirement_facts_scope_id_uk', table, table.ruleRetirementFactId),
    unique('assortment_rule_retirement_facts_rule_uk').on(table.tenantId, table.stableRuleId),
    unique('assortment_rule_retirement_facts_idempotency_uk').on(table.tenantId, table.idempotencyKey),
    foreignKey({
      columns: [table.tenantId, table.stableRuleId],
      foreignColumns: [stableRules.tenantId, stableRules.stableRuleId],
      name: 'assortment_rule_retirement_facts_rule_fk',
    }).onDelete('restrict'),
    trimmed('assortment_rule_retirement_facts_provenance_ck', table.provenanceRef),
    ...tenantPolicies('assortment_rule_retirement_facts_scope', table),
    ...lifecyclePolicies(
      'assortment_rule_retirement_facts_scope',
      'assortment_rule_retirement_facts',
      sql`${trustedTenant(table)} and (select trust.current_legal_entity_id()) is null`,
    ),
  ],
);

/** Immutable ordinary applicability fact. Its period ends only through an End fact. */
export const applicabilityBindings = assortmentSchema.table.withRLS(
  'assortment_applicability_bindings',
  {
    applicabilityBindingId: uuid('applicability_binding_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    ruleRevisionId: uuid('rule_revision_id').notNull(),
    bindingKind: text('binding_kind').notNull(),
    fixtureScopeVersion: text('fixture_scope_version').$type<'C14_CANONICAL_V1'>(),
    customerGroupResourceId: text('customer_group_resource_id'),
    subjectKind: text('subject_kind'),
    subjectResourceId: text('subject_resource_id'),
    channelResourceId: text('channel_resource_id').notNull(),
    marketResourceId: text('market_resource_id'),
    storefrontResourceId: text('storefront_resource_id'),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    ...attribution(),
  },
  (table) => [
    scopeIdentity('assortment_bindings_scope_id_uk', table, table.applicabilityBindingId),
    unique('assortment_bindings_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    foreignKey({
      columns: [table.tenantId, table.ruleRevisionId],
      foreignColumns: [ruleRevisions.tenantId, ruleRevisions.ruleRevisionId],
      name: 'assortment_bindings_rule_revision_fk',
    }).onDelete('restrict'),
    index('assortment_bindings_current_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.bindingKind,
      table.channelResourceId,
      table.marketResourceId,
      table.storefrontResourceId,
      table.effectiveFrom,
    ),
    check('assortment_bindings_kind_ck', sql`${table.bindingKind} in ('SHARED', 'COMMERCE_CUSTOMER_GROUP', 'SUBJECT')`),
    check(
      'assortment_bindings_audience_ck',
      sql`(${table.bindingKind} = 'SHARED' and ${table.customerGroupResourceId} is null and ${table.subjectKind} is null and ${table.subjectResourceId} is null) or (${table.bindingKind} = 'COMMERCE_CUSTOMER_GROUP' and ${table.customerGroupResourceId} is not null and ${table.subjectKind} is null and ${table.subjectResourceId} is null) or (${table.bindingKind} = 'SUBJECT' and ${table.customerGroupResourceId} is null and ${table.subjectKind} in ('RETAIL_CUSTOMER_PROFILE', 'COUNTERPARTY') and ${table.subjectResourceId} is not null)`,
    ),
    trimmed('assortment_bindings_channel_ck', table.channelResourceId),
    check(
      'assortment_bindings_fixture_scope_version_ck',
      sql`${table.fixtureScopeVersion} is null or (
        ${table.fixtureScopeVersion} = 'C14_CANONICAL_V1'
        and ${table.bindingKind} = 'COMMERCE_CUSTOMER_GROUP'
        and ${table.channelResourceId} in ('B2C', 'B2B')
        and ${table.marketResourceId} is not null
        and ${table.storefrontResourceId} is not null
      )`,
    ),
    ...scopedPolicies(
      'assortment_bindings_scope',
      table,
      sql`${table.fixtureScopeVersion} is null and ${nonFixtureProvenance(table.provenanceRef)}`,
    ),
    fixtureRoutineInsert('assortment_bindings', table, table.legalEntityId),
  ],
);

export const applicabilityBindingEndFacts = assortmentSchema.table.withRLS(
  'assortment_applicability_binding_end_facts',
  {
    applicabilityBindingEndFactId: uuid('applicability_binding_end_fact_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    applicabilityBindingId: uuid('applicability_binding_id').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    ...attribution(),
  },
  (table) => [
    scopeIdentity('assortment_binding_end_facts_scope_id_uk', table, table.applicabilityBindingEndFactId),
    unique('assortment_binding_end_facts_binding_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.applicabilityBindingId,
    ),
    unique('assortment_binding_end_facts_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.applicabilityBindingId],
      foreignColumns: [
        applicabilityBindings.tenantId,
        applicabilityBindings.legalEntityId,
        applicabilityBindings.applicabilityBindingId,
      ],
      name: 'assortment_binding_end_facts_binding_fk',
    }).onDelete('restrict'),
    ...scopedPolicies('assortment_binding_end_facts_scope', table),
    ...lifecyclePolicies(
      'assortment_binding_end_facts_scope',
      'assortment_applicability_binding_end_facts',
      trustedSeller(table),
    ),
  ],
);

export const closedBoundaries = assortmentSchema.table.withRLS(
  'assortment_closed_boundaries',
  {
    closedBoundaryId: uuid('closed_boundary_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    subjectKind: text('subject_kind').notNull(),
    subjectResourceId: text('subject_resource_id').notNull(),
    purpose: text('purpose').notNull(),
    channelResourceId: text('channel_resource_id').notNull(),
    marketResourceId: text('market_resource_id'),
    storefrontResourceId: text('storefront_resource_id'),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    semanticFingerprint: text('semantic_fingerprint').notNull(),
    ...attribution(),
  },
  (table) => [
    scopeIdentity('assortment_closed_boundaries_scope_id_uk', table, table.closedBoundaryId),
    unique('assortment_closed_boundaries_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    index('assortment_closed_boundaries_current_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.subjectKind,
      table.subjectResourceId,
      table.purpose,
      table.channelResourceId,
      table.marketResourceId,
      table.storefrontResourceId,
      table.effectiveFrom,
    ),
    check(
      'assortment_closed_boundaries_subject_ck',
      sql`${table.subjectKind} in ('RETAIL_CUSTOMER_PROFILE', 'COUNTERPARTY') and ${table.subjectResourceId} = btrim(${table.subjectResourceId}) and length(${table.subjectResourceId}) > 0`,
    ),
    check('assortment_closed_boundaries_purpose_ck', sql`${table.purpose} in ('VISIBILITY', 'PURCHASE')`),
    trimmed('assortment_closed_boundaries_channel_ck', table.channelResourceId),
    ...scopedPolicies('assortment_closed_boundaries_scope', table),
    ...lifecyclePolicies('assortment_closed_boundaries_scope', 'assortment_closed_boundaries', trustedSeller(table)),
  ],
);

export const closedBoundaryEndFacts = assortmentSchema.table.withRLS(
  'assortment_closed_boundary_end_facts',
  {
    closedBoundaryEndFactId: uuid('closed_boundary_end_fact_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    closedBoundaryId: uuid('closed_boundary_id').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    basisFingerprint: text('basis_fingerprint').notNull(),
    ...attribution(),
  },
  (table) => [
    scopeIdentity('assortment_boundary_end_facts_scope_id_uk', table, table.closedBoundaryEndFactId),
    unique('assortment_boundary_end_facts_boundary_uk').on(table.tenantId, table.legalEntityId, table.closedBoundaryId),
    unique('assortment_boundary_end_facts_idempotency_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.idempotencyKey,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.closedBoundaryId],
      foreignColumns: [closedBoundaries.tenantId, closedBoundaries.legalEntityId, closedBoundaries.closedBoundaryId],
      name: 'assortment_boundary_end_facts_boundary_fk',
    }).onDelete('restrict'),
    ...scopedPolicies('assortment_boundary_end_facts_scope', table),
    ...lifecyclePolicies(
      'assortment_boundary_end_facts_scope',
      'assortment_closed_boundary_end_facts',
      trustedSeller(table),
    ),
  ],
);

export const collectionRevisions = assortmentSchema.table.withRLS(
  'assortment_collection_revisions',
  {
    collectionRevisionId: uuid('collection_revision_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    collectionKind: text('collection_kind').notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    purpose: text('purpose').notNull(),
    revision: integer('revision').notNull(),
    memberCount: integer('member_count').notNull(),
    completeness: text('completeness').notNull(),
    contentHash: text('content_hash').notNull(),
    ...attribution(),
  },
  (table) => [
    scopeIdentity('assortment_collection_revisions_scope_id_uk', table, table.collectionRevisionId),
    unique('assortment_collection_revisions_aggregate_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.collectionKind,
      table.aggregateId,
      table.revision,
    ),
    unique('assortment_collection_revisions_idempotency_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.idempotencyKey,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.aggregateId],
      foreignColumns: [closedBoundaries.tenantId, closedBoundaries.legalEntityId, closedBoundaries.closedBoundaryId],
      name: 'assortment_collection_revisions_boundary_fk',
    }).onDelete('restrict'),
    check('assortment_collection_revisions_kind_ck', sql`${table.collectionKind} = 'CLOSED_BOUNDARY_ADMISSION_SET'`),
    check('assortment_collection_revisions_purpose_ck', sql`${table.purpose} in ('VISIBILITY', 'PURCHASE')`),
    positive('assortment_collection_revisions_revision_ck', table.revision),
    check('assortment_collection_revisions_member_count_ck', sql`${table.memberCount} >= 0`),
    check('assortment_collection_revisions_completeness_ck', sql`${table.completeness} = 'COMPLETE'`),
    check('assortment_collection_revisions_hash_ck', sql`${table.contentHash} ~ '^[0-9a-f]{64}$'`),
    ...scopedPolicies('assortment_collection_revisions_scope', table),
    ...lifecyclePolicies(
      'assortment_collection_revisions_scope',
      'assortment_collection_revisions',
      trustedSeller(table),
    ),
  ],
);

/** Immutable complete Admission Set aggregate header. EMPTY is distinct from an ALL entry. */
export const admissionSets = assortmentSchema.table.withRLS(
  'assortment_admission_sets',
  {
    admissionSetId: uuid('admission_set_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    closedBoundaryId: uuid('closed_boundary_id').notNull(),
    purpose: text('purpose').notNull(),
    setKind: text('set_kind').notNull(),
    collectionRevisionId: uuid('collection_revision_id').notNull(),
    ...attribution(),
  },
  (table) => [
    scopeIdentity('assortment_admission_sets_scope_id_uk', table, table.admissionSetId),
    unique('assortment_admission_sets_boundary_uk').on(table.tenantId, table.legalEntityId, table.closedBoundaryId),
    unique('assortment_admission_sets_collection_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.collectionRevisionId,
    ),
    unique('assortment_admission_sets_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.closedBoundaryId],
      foreignColumns: [closedBoundaries.tenantId, closedBoundaries.legalEntityId, closedBoundaries.closedBoundaryId],
      name: 'assortment_admission_sets_boundary_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.collectionRevisionId],
      foreignColumns: [
        collectionRevisions.tenantId,
        collectionRevisions.legalEntityId,
        collectionRevisions.collectionRevisionId,
      ],
      name: 'assortment_admission_sets_collection_fk',
    }).onDelete('restrict'),
    check('assortment_admission_sets_purpose_ck', sql`${table.purpose} in ('VISIBILITY', 'PURCHASE')`),
    check('assortment_admission_sets_kind_ck', sql`${table.setKind} in ('EMPTY', 'ENTRIES')`),
    ...scopedPolicies('assortment_admission_sets_scope', table),
    ...lifecyclePolicies('assortment_admission_sets_scope', 'assortment_admission_sets', trustedSeller(table)),
  ],
);

export const admissionSetEntries = assortmentSchema.table.withRLS(
  'assortment_admission_set_entries',
  {
    admissionSetEntryId: uuid('admission_set_entry_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    admissionSetId: uuid('admission_set_id').notNull(),
    coverageKind: text('coverage_kind').notNull(),
    targetOwnerModuleId: text('target_owner_module_id'),
    targetResourceId: text('target_resource_id'),
    targetResourceType: text('target_resource_type'),
    ordinal: integer('ordinal').notNull(),
    ...attribution(),
  },
  (table) => [
    scopeIdentity('assortment_admission_entries_scope_id_uk', table, table.admissionSetEntryId),
    unique('assortment_admission_entries_position_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.admissionSetId,
      table.ordinal,
    ),
    unique('assortment_admission_entries_semantics_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.admissionSetId,
      table.coverageKind,
      table.targetResourceId,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.admissionSetId],
      foreignColumns: [admissionSets.tenantId, admissionSets.legalEntityId, admissionSets.admissionSetId],
      name: 'assortment_admission_entries_set_fk',
    }).onDelete('restrict'),
    check(
      'assortment_admission_entries_kind_ck',
      sql`${table.coverageKind} in ('ALL', 'CATEGORY', 'PRODUCT', 'VARIANT', 'PACKAGE_OPTION')`,
    ),
    check('assortment_admission_entries_ordinal_ck', sql`${table.ordinal} >= 0`),
    check(
      'assortment_admission_entries_target_ck',
      sql`(${table.coverageKind} = 'ALL' and ${table.targetOwnerModuleId} is null and ${table.targetResourceId} is null and ${table.targetResourceType} is null) or (${table.coverageKind} <> 'ALL' and ${table.targetResourceId} is not null and ${table.targetResourceType} is not null and (${table.targetOwnerModuleId} is null or ${table.targetOwnerModuleId} ~ '^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$'))`,
    ),
    ...scopedPolicies('assortment_admission_entries_scope', table),
    ...lifecyclePolicies(
      'assortment_admission_entries_scope',
      'assortment_admission_set_entries',
      trustedSeller(table),
    ),
  ],
);

/** Tenant-wide mutation fence used to invalidate complete Assortment query proofs. */
export const decisionSetFences = assortmentSchema.table.withRLS(
  'assortment_decision_set_fences',
  {
    generation: uuid('generation').defaultRandom().notNull(),
    tenantId: uuid('tenant_id').primaryKey(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => {
    const predicate = sql`${table.tenantId} = case when session_user = 'assortment_runtime' then (select trust.current_tenant_id()) else nullif(current_setting('ontos.tenant_id', true), '')::uuid end`;
    return [
      ...tenantRlsPolicies('assortment_decision_set_fences_scope', table.tenantId),
      // SECURITY DEFINER fence routines remain tenant-scoped under FORCE RLS; runtime has no raw table grants.
      pgPolicy('assortment_decision_set_fences_owner_routine', {
        for: 'all',
        to: 'public',
        using: predicate,
        withCheck: predicate,
      }),
    ];
  },
);

/** Immutable owner-local Decision Evidence; explanation reads bind by request fingerprint. */
export const decisionEvidence = assortmentSchema.table.withRLS(
  'assortment_decision_evidence',
  {
    decisionEvidenceId: uuid('decision_evidence_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    requestFingerprint: text('request_fingerprint').notNull(),
    outcome: text('outcome').notNull(),
    requestJson: jsonb('request_json').$type<Schema.Json>().notNull(),
    decisionJson: jsonb('decision_json').$type<Schema.Json>().notNull(),
    /** Identity of the decision facts apart from the operation time; set where equal facts share one record. */
    materialFingerprint: text('material_fingerprint'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    scopeIdentity('assortment_decision_evidence_scope_id_uk', table, table.decisionEvidenceId),
    unique('assortment_decision_evidence_material_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.materialFingerprint,
    ),
    check('assortment_decision_evidence_material_ck', sql`${table.materialFingerprint} ~ '^[0-9a-f]{64}$'`),
    index('assortment_decision_evidence_lookup_idx').on(table.tenantId, table.legalEntityId, table.requestFingerprint),
    check('assortment_decision_evidence_fingerprint_ck', sql`${table.requestFingerprint} ~ '^[0-9a-f]{64}$'`),
    check('assortment_decision_evidence_outcome_ck', sql`${table.outcome} in ('ELIGIBLE', 'INELIGIBLE')`),
    ...scopedPolicies('assortment_decision_evidence_scope', table),
  ],
);

/**
 * One issuance of a stored PURCHASE decision to one exact Cart candidate (E29 #1952). The decision evidence is shared by
 * equal facts; this row is what a consumer holds: its opaque id is the evidence reference, bound to the candidate digest
 * and to the verified purchase-purpose context it was issued on. Immutable; the context reference itself is never kept,
 * only its digest.
 */
export const purchaseEvidenceBindings = assortmentSchema.table.withRLS(
  'assortment_purchase_evidence_bindings',
  {
    purchaseEvidenceBindingId: uuid('purchase_evidence_binding_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    /** The top-level constituent's stored decision; a Set's required components are named in `componentEvidenceIds`. */
    decisionEvidenceId: uuid('decision_evidence_id').notNull(),
    componentEvidenceIds: jsonb('component_evidence_ids').$type<Schema.Json>().notNull(),
    /** The exact Selection the evidence was issued for, as Assortment states it: a Set whose own decision is undecided has no top-level decision to name it. */
    selection: jsonb('selection').$type<Schema.Json>().notNull(),
    /** The outcome issued: for a Set the conjunction of its constituents, which no single stored decision states. */
    outcome: text('outcome').notNull(),
    candidateDigest: text('candidate_digest').notNull(),
    contextDigest: text('context_digest').notNull(),
    operation: text('operation').notNull(),
    subjectKind: text('subject_kind').notNull(),
    subjectRef: text('subject_ref').notNull(),
    /** Whom the evidence was issued to: the Principal of the first hop, or the Guest's continuity evidence. */
    issuedToKind: text('issued_to_kind').notNull(),
    issuedToRef: text('issued_to_ref').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    validUntil: timestamp('valid_until', { withTimezone: true }).notNull(),
  },
  (table) => [
    scopeIdentity('assortment_purchase_evidence_bindings_scope_id_uk', table, table.purchaseEvidenceBindingId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.decisionEvidenceId],
      foreignColumns: [decisionEvidence.tenantId, decisionEvidence.legalEntityId, decisionEvidence.decisionEvidenceId],
      name: 'assortment_purchase_evidence_bindings_decision_fk',
    }).onDelete('restrict'),
    check('assortment_purchase_evidence_bindings_candidate_ck', sql`${table.candidateDigest} ~ '^[0-9a-f]{64}$'`),
    check('assortment_purchase_evidence_bindings_context_ck', sql`${table.contextDigest} ~ '^[0-9a-f]{64}$'`),
    check('assortment_purchase_evidence_bindings_outcome_ck', sql`${table.outcome} in ('ELIGIBLE', 'INELIGIBLE')`),
    check(
      'assortment_purchase_evidence_bindings_components_ck',
      sql`jsonb_typeof(${table.componentEvidenceIds}) = 'array'`,
    ),
    check('assortment_purchase_evidence_bindings_selection_ck', sql`jsonb_typeof(${table.selection}) = 'object'`),
    check('assortment_purchase_evidence_bindings_operation_ck', sql`${table.operation} in ('READ', 'PREPARE')`),
    check(
      'assortment_purchase_evidence_bindings_subject_ck',
      sql`${table.subjectKind} in ('GUEST', 'RETAIL_PROFILE', 'COUNTERPARTY')`,
    ),
    check('assortment_purchase_evidence_bindings_issued_to_ck', sql`${table.issuedToKind} in ('PRINCIPAL', 'GUEST')`),
    check('assortment_purchase_evidence_bindings_period_ck', sql`${table.validUntil} > ${table.issuedAt}`),
    ...scopedPolicies('assortment_purchase_evidence_bindings_scope', table),
  ],
);

/**
 * A signed-in customer's own admission of one Cart candidate (E29 Q2, ADR-0041): who asked, for which Tenant, company and
 * Storefront, for which candidate digest and context reference (its hash only). One row per key; asking again moves the
 * expiry. It is not a decision and carries no purchasing data. Like the replay ledger it is mutable by design, so it is
 * verified on its own and is not one of the immutable policy tables.
 */
export const purchaseAdmissions = assortmentSchema.table.withRLS(
  'assortment_purchase_admissions',
  {
    ...scopeColumns(),
    storefrontId: text('storefront_id').notNull(),
    principalId: uuid('principal_id').notNull(),
    candidateDigest: text('candidate_digest').notNull(),
    contextRefHash: text('context_ref_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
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
      name: 'assortment_purchase_admissions_pk',
    }),
    index('assortment_purchase_admissions_expiry_idx').on(table.expiresAt),
    check('assortment_purchase_admissions_candidate_ck', sql`${table.candidateDigest} ~ '^[0-9a-f]{64}$'`),
    check('assortment_purchase_admissions_context_ck', sql`${table.contextRefHash} ~ '^[0-9a-f]{64}$'`),
    check('assortment_purchase_admissions_storefront_ck', sql`length(${table.storefrontId}) between 1 and 200`),
    pgPolicy('assortment_purchase_admissions_request_select', {
      for: 'select',
      to: ASSORTMENT_REQUEST_IDENTITY.role,
      using: trustedSeller(table),
    }),
    pgPolicy('assortment_purchase_admissions_request_insert', {
      for: 'insert',
      to: ASSORTMENT_REQUEST_IDENTITY.role,
      withCheck: trustedSeller(table),
    }),
    pgPolicy('assortment_purchase_admissions_request_update', {
      for: 'update',
      to: ASSORTMENT_REQUEST_IDENTITY.role,
      using: trustedSeller(table),
      withCheck: trustedSeller(table),
    }),
  ],
);

/** Immutable Attempt-bound Assortment proof; expiry is terminal and rows are never updated. */
export const commitmentConfirmations = assortmentSchema.table.withRLS(
  'assortment_commitment_confirmations',
  {
    commitmentConfirmationId: uuid('commitment_confirmation_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    attemptModuleId: text('attempt_module_id').notNull(),
    attemptResourceId: text('attempt_resource_id').notNull(),
    attemptResourceType: text('attempt_resource_type').notNull(),
    prospectiveMeaningJson: jsonb('prospective_meaning_json').$type<Schema.Json>().notNull(),
    constituentFingerprint: text('constituent_fingerprint').notNull(),
    constituentJson: jsonb('constituent_json').$type<Schema.Json>().notNull(),
    candidateJson: jsonb('candidate_json').$type<Schema.Json>().notNull(),
    decisionEvidenceJson: jsonb('decision_evidence_json').$type<Schema.Json>().notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    scopeIdentity('assortment_commitment_confirmations_scope_id_uk', table, table.commitmentConfirmationId),
    unique('assortment_commitment_confirmations_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    index('assortment_commitment_confirmations_active_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.attemptModuleId,
      table.attemptResourceId,
      table.attemptResourceType,
      table.constituentFingerprint,
      table.expiresAt,
    ),
    check(
      'assortment_commitment_confirmations_attempt_module_ck',
      sql`${table.attemptModuleId} = btrim(${table.attemptModuleId}) and length(${table.attemptModuleId}) between 1 and 200`,
    ),
    check(
      'assortment_commitment_confirmations_attempt_id_ck',
      sql`${table.attemptResourceId} = btrim(${table.attemptResourceId}) and length(${table.attemptResourceId}) between 1 and 200`,
    ),
    check(
      'assortment_commitment_confirmations_attempt_type_ck',
      sql`${table.attemptResourceType} = btrim(${table.attemptResourceType}) and length(${table.attemptResourceType}) between 1 and 200`,
    ),
    check(
      'assortment_commitment_confirmations_fingerprint_ck',
      sql`${table.constituentFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'assortment_commitment_confirmations_validity_ck',
      sql`${table.expiresAt} > ${table.issuedAt} and ${table.expiresAt} <= ${table.issuedAt} + interval '30 seconds'`,
    ),
    ...scopedPolicies('assortment_commitment_confirmations_scope', table),
  ],
);

const coverageBuildId = () => uuid('build_id').notNull();
/**
 * Ordinals, versions and counts are admitted by the coverage contract as JavaScript safe integers, so they are
 * stored as `bigint` and bounded by the largest safe integer: every admitted value is stored and every stored
 * value is read back exactly.
 */
const coverageNumber = (name: string) => bigint(name, { mode: 'number' }).notNull();
const coveragePageOrdinal = () => coverageNumber('page_ordinal');
const coverageCatalogBasis = () => text('catalog_basis').notNull();
const coverageRecordedAt = () => timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull();

/** The owner stamps every page, proof and seal of one set was decided on; compared for equality only. */
const coverageBases = () => ({
  classificationBasis: text('classification_basis').notNull(),
  policyEpoch: text('policy_epoch').notNull(),
  sliceBasisKey: text('slice_basis_key').notNull(),
});

/** Half-open owner interval: `valid_until` is the first instant that is no longer valid. */
const coverageValidity = () => ({
  validFrom: timestamp('valid_from', { withTimezone: true }).notNull(),
  validUntil: timestamp('valid_until', { withTimezone: true }).notNull(),
});

type CoverageBasesTable = Readonly<Record<'classificationBasis' | 'policyEpoch' | 'sliceBasisKey', AnyPgColumn>>;
type CoverageValidityTable = Readonly<Record<'validFrom' | 'validUntil', AnyPgColumn>>;

const coverageBasisChecks = (prefix: string, table: CoverageBasesTable & CoverageValidityTable) => [
  trimmed(`${prefix}_classification_basis_ck`, table.classificationBasis),
  trimmed(`${prefix}_policy_epoch_ck`, table.policyEpoch),
  trimmed(`${prefix}_slice_basis_key_ck`, table.sliceBasisKey),
  check(`${prefix}_validity_ck`, sql`${table.validUntil} > ${table.validFrom}`),
];

const coverageDigest = (name: string, column: AnyPgColumn) => check(name, sql`${column} ~ '^v1-[0-9a-f]{64}$'`);

const coverageOrdinal = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} between 0 and 9007199254740991`);
const coverageCount = (name: string, column: AnyPgColumn) => check(name, sql`${column} between 1 and 9007199254740991`);

/**
 * What PostgreSQL reports for the request policies of a Guest coverage table (`pg_get_expr`, pretty, whitespace
 * collapsed): the tenant and the selling Legal Entity must both match. The live verifier compares the deployed
 * `USING` and `WITH CHECK` expressions with exactly this text.
 */
export const GUEST_COVERAGE_SCOPE_PREDICATE =
  'tenant_id = (( SELECT trust.current_tenant_id() AS current_tenant_id)) AND legal_entity_id = (( SELECT trust.current_legal_entity_id() AS current_legal_entity_id))';

/** The coverage tables the live verification routine reads as their owner, each through one select policy. */
export const GUEST_COVERAGE_VERIFICATION_TABLES = [
  'guest_coverage_builds',
  'guest_coverage_members',
  'guest_coverage_seals',
] as const;

/** The deployed `USING` text of those policies: only the request session, only its own seller's rows. */
export const GUEST_COVERAGE_VERIFICATION_PREDICATE = `SESSION_USER = 'assortment_runtime'::name AND ${GUEST_COVERAGE_SCOPE_PREDICATE}`;

/**
 * Builds and seals reference each other, so the two tables are declared together. Each constraint list states
 * its type so that neither table's type depends on the other's constraints.
 */
const guestCoverageSets = {
  /**
   * One staged build of a Guest coverage set for an exact slice, or one catch-up (PATCH) over a sealed set.
   * The row is written once at BEGIN and never changes: a build is sealed exactly when its seal row exists.
   * A catch-up names the seal it continues by identity and digest; that seal exists in the same tenant and
   * selling Legal Entity, so a seal of another seller can never be continued
   * (`guest_coverage_builds_previous_seal_fk`, onto `guest_coverage_seals_scope_digest_uk`).
   * The build names the Storefront Application it was proven for twice: by its slug and by the Registry UUID
   * of the owner material. The UUID has no default and no foreign key: Registry owns it.
   * The audience is the channel: a B2C build is the public Guest of the slice and names no Counterparty, a B2B build
   * is the set of exactly one Party Registry Counterparty (no foreign key either: Party Registry owns it).
   */
  builds: assortmentSchema.table.withRLS(
    'guest_coverage_builds',
    {
      buildId: uuid('build_id').primaryKey(),
      ...scopeColumns(),
      buildKind: text('build_kind').notNull(),
      buildVersion: coverageNumber('build_version'),
      catalogBasis: coverageCatalogBasis(),
      channel: text('channel').notNull(),
      languageTag: text('language_tag').notNull(),
      marketId: text('market_id').notNull(),
      storefrontAppId: text('storefront_app_id').notNull(),
      storefrontApplicationId: uuid('storefront_application_id').notNull(),
      counterpartyId: uuid('counterparty_id'),
      sliceBasisKey: text('slice_basis_key').notNull(),
      previousSetId: uuid('previous_set_id'),
      previousDigest: text('previous_digest'),
      recordedAt: coverageRecordedAt(),
    },
    (table): PgTableExtraConfigValue[] => [
      scopeIdentity('guest_coverage_builds_scope_id_uk', table, table.buildId),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId, table.previousSetId, table.previousDigest],
        foreignColumns: [
          guestCoverageSets.seals.tenantId,
          guestCoverageSets.seals.legalEntityId,
          guestCoverageSets.seals.setId,
          guestCoverageSets.seals.digest,
        ],
        name: 'guest_coverage_builds_previous_seal_fk',
      }).onDelete('restrict'),
      check(
        'guest_coverage_builds_kind_ck',
        sql`(${table.buildKind} = 'COVER' and ${table.previousSetId} is null and ${table.previousDigest} is null) or (${table.buildKind} = 'PATCH' and ${table.previousSetId} is not null and ${table.previousDigest} is not null and ${table.previousDigest} ~ '^v1-[0-9a-f]{64}$')`,
      ),
      coverageCount('guest_coverage_builds_version_ck', table.buildVersion),
      check(
        'guest_coverage_builds_audience_ck',
        sql`(${table.channel} = 'B2C' and ${table.counterpartyId} is null) or (${table.channel} = 'B2B' and ${table.counterpartyId} is not null)`,
      ),
      trimmed('guest_coverage_builds_catalog_basis_ck', table.catalogBasis),
      trimmed('guest_coverage_builds_language_tag_ck', table.languageTag),
      trimmed('guest_coverage_builds_market_ck', table.marketId),
      trimmed('guest_coverage_builds_storefront_ck', table.storefrontAppId),
      trimmed('guest_coverage_builds_slice_basis_key_ck', table.sliceBasisKey),
      ...requestPolicies('guest_coverage_builds_scope', trustedSeller(table)),
      verificationRoutinePolicy('guest_coverage_builds_scope', table),
    ],
  ),
  /**
   * The immutable owner seal of one build: the set identity, its digest, the bases it was proven on and the one
   * interval on which every page and proof holds. A build has at most one seal and a seal is never rewritten.
   */
  seals: assortmentSchema.table.withRLS(
    'guest_coverage_seals',
    {
      setId: uuid('set_id').primaryKey(),
      ...scopeColumns(),
      buildId: coverageBuildId(),
      digest: text('digest').notNull(),
      catalogBasis: coverageCatalogBasis(),
      ...coverageBases(),
      ...coverageValidity(),
      pageCount: coverageNumber('page_count'),
      memberCount: coverageNumber('member_count'),
      sealedAt: timestamp('sealed_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table): PgTableExtraConfigValue[] => [
      scopeIdentity('guest_coverage_seals_scope_id_uk', table, table.setId),
      unique('guest_coverage_seals_scope_digest_uk').on(table.tenantId, table.legalEntityId, table.setId, table.digest),
      unique('guest_coverage_seals_build_uk').on(table.buildId),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId, table.buildId],
        foreignColumns: [
          guestCoverageSets.builds.tenantId,
          guestCoverageSets.builds.legalEntityId,
          guestCoverageSets.builds.buildId,
        ],
        name: 'guest_coverage_seals_build_fk',
      }).onDelete('restrict'),
      coverageDigest('guest_coverage_seals_digest_ck', table.digest),
      trimmed('guest_coverage_seals_catalog_basis_ck', table.catalogBasis),
      ...coverageBasisChecks('guest_coverage_seals', table),
      coverageCount('guest_coverage_seals_page_count_ck', table.pageCount),
      coverageOrdinal('guest_coverage_seals_member_count_ck', table.memberCount),
      ...requestPolicies('guest_coverage_seals_scope', trustedSeller(table)),
      verificationRoutinePolicy('guest_coverage_seals_scope', table),
    ],
  ),
};

export const guestCoverageBuilds = guestCoverageSets.builds;
export const guestCoverageSeals = guestCoverageSets.seals;

/**
 * Append-only receipt of one staged page. A cover page records the Catalog inventory interval it covers, also
 * when it proved no Product; a catch-up part records the changed Products it examined instead of an interval.
 * An empty Catalog is the terminal root receipt: ordinal zero, no endpoint, no changed Products, no member.
 * The changed Products of a part are real identities, never NULL; the owner admits each Product once per part
 * (the request contract rejects a repeated Product), which a CHECK constraint cannot state.
 */
export const guestCoveragePages = assortmentSchema.table.withRLS(
  'guest_coverage_pages',
  {
    buildId: coverageBuildId(),
    pageOrdinal: coveragePageOrdinal(),
    ...scopeColumns(),
    catalogBasis: coverageCatalogBasis(),
    ...coverageBases(),
    ...coverageValidity(),
    afterProductId: uuid('after_product_id'),
    throughProductId: uuid('through_product_id'),
    terminal: boolean('terminal').notNull(),
    changedProductIds: uuid('changed_product_ids').array(),
    requestDigest: text('request_digest').notNull(),
    positivesDigest: text('positives_digest').notNull(),
    recordedAt: coverageRecordedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.buildId, table.pageOrdinal], name: 'guest_coverage_pages_pk' }),
    unique('guest_coverage_pages_scope_id_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.buildId,
      table.pageOrdinal,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.buildId],
      foreignColumns: [guestCoverageBuilds.tenantId, guestCoverageBuilds.legalEntityId, guestCoverageBuilds.buildId],
      name: 'guest_coverage_pages_build_fk',
    }).onDelete('restrict'),
    coverageOrdinal('guest_coverage_pages_ordinal_ck', table.pageOrdinal),
    check(
      'guest_coverage_pages_interval_ck',
      sql`(${table.changedProductIds} is not null and cardinality(${table.changedProductIds}) <= 30 and array_position(${table.changedProductIds}, null) is null and ${table.afterProductId} is null and ${table.throughProductId} is null) or (${table.changedProductIds} is null and (${table.pageOrdinal} = 0) = (${table.afterProductId} is null) and ((${table.throughProductId} is null and ${table.terminal}) or (${table.throughProductId} is not null and (${table.afterProductId} is null or ${table.afterProductId} < ${table.throughProductId}))))`,
    ),
    trimmed('guest_coverage_pages_catalog_basis_ck', table.catalogBasis),
    ...coverageBasisChecks('guest_coverage_pages', table),
    coverageDigest('guest_coverage_pages_request_digest_ck', table.requestDigest),
    coverageDigest('guest_coverage_pages_positives_digest_ck', table.positivesDigest),
    ...requestPolicies('guest_coverage_pages_scope', trustedSeller(table)),
  ],
);

/**
 * One exact positive Product proof of one build. `product_ref` is the Catalog Product identity and
 * `coverage_ref` the Assortment proof bound to exactly that Product in exactly that build. A Product without
 * a row is an internal omission, never a stated DENY.
 *
 * The proof identity is text, so it has one spelling only: the lowercase uuid text PostgreSQL emits for the
 * build and the Product. A proof derived from any other spelling of the same build is not stored.
 */
export const guestCoverageMembers = assortmentSchema.table.withRLS(
  'guest_coverage_members',
  {
    buildId: coverageBuildId(),
    productRef: uuid('product_ref').notNull(),
    ...scopeColumns(),
    pageOrdinal: coveragePageOrdinal(),
    coverageRef: text('coverage_ref').notNull(),
    ...coverageBases(),
    ...coverageValidity(),
    recordedAt: coverageRecordedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.buildId, table.productRef], name: 'guest_coverage_members_pk' }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.buildId, table.pageOrdinal],
      foreignColumns: [
        guestCoveragePages.tenantId,
        guestCoveragePages.legalEntityId,
        guestCoveragePages.buildId,
        guestCoveragePages.pageOrdinal,
      ],
      name: 'guest_coverage_members_page_fk',
    }).onDelete('restrict'),
    check(
      'guest_coverage_members_coverage_ref_ck',
      sql`${table.coverageRef} = ${table.buildId}::text || ':' || ${table.productRef}::text`,
    ),
    ...coverageBasisChecks('guest_coverage_members', table),
    ...requestPolicies('guest_coverage_members_scope', trustedSeller(table)),
    verificationRoutinePolicy('guest_coverage_members_scope', table),
  ],
);

/**
 * Immutable Assortment-issued Guest Purchase Context of one anonymous browse: the owner facts it verified, never a
 * visitor. The id is derived from the facts, so repeated browsing under unchanged facts adds no row.
 */
export const guestBrowseContexts = assortmentSchema.table.withRLS(
  'assortment_guest_browse_contexts',
  {
    guestBrowseContextId: text('guest_browse_context_id').notNull(),
    ...scopeColumns(),
    channelResourceId: text('channel_resource_id').notNull(),
    marketAssociationRevision: integer('market_association_revision').notNull(),
    marketDefinitionRevisionResourceId: text('market_definition_revision_resource_id').notNull(),
    marketOwnerRevision: text('market_owner_revision').notNull(),
    marketResourceId: text('market_resource_id').notNull(),
    storefrontAppId: text('storefront_app_id').notNull(),
    storefrontOwnerRevision: text('storefront_owner_revision').notNull(),
    storefrontResourceId: text('storefront_resource_id').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.legalEntityId, table.guestBrowseContextId],
      name: 'assortment_guest_browse_contexts_pk',
    }),
    check('assortment_guest_browse_contexts_id_ck', sql`${table.guestBrowseContextId} ~ '^v1-[0-9a-f]{64}$'`),
    check('assortment_guest_browse_contexts_channel_ck', sql`${table.channelResourceId} = 'B2C'`),
    check('assortment_guest_browse_contexts_association_ck', sql`${table.marketAssociationRevision} > 0`),
    // Reached only through its owner routines: the released shared-runtime policies, no request-role policy.
    ...tenantLegalEntityRlsPolicies('assortment_guest_browse_contexts_scope', table.tenantId, table.legalEntityId),
  ],
);

const databaseSchema = {
  admissionSetEntries,
  admissionSets,
  applicabilityBindingEndFacts,
  applicabilityBindings,
  closedBoundaries,
  closedBoundaryEndFacts,
  collectionRevisions,
  commitmentConfirmations,
  decisionSetFences,
  decisionEvidence,
  gatewayAssertionRedemptions,
  guestBrowseContexts,
  guestCoverageBuilds,
  guestCoverageMembers,
  guestCoveragePages,
  guestCoverageSeals,
  purchaseAdmissions,
  purchaseEvidenceBindings,
  ruleRetirementFacts,
  ruleRevisions,
  stableRules,
} as const;

export const ASSORTMENT_TABLES = [
  stableRules,
  ruleRevisions,
  ruleRetirementFacts,
  applicabilityBindings,
  applicabilityBindingEndFacts,
  closedBoundaries,
  closedBoundaryEndFacts,
  admissionSets,
  admissionSetEntries,
  collectionRevisions,
  decisionSetFences,
  decisionEvidence,
  purchaseEvidenceBindings,
  commitmentConfirmations,
  guestBrowseContexts,
] as const;

export const GUEST_COVERAGE_TABLES = [
  guestCoverageBuilds,
  guestCoveragePages,
  guestCoverageMembers,
  guestCoverageSeals,
] as const;

export const assortmentRelations = defineRelations(databaseSchema);
