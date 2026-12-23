import { tenantRlsPolicies } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import {
  bigint,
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
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { LANE_RECLAMATION_FAILURES } from './lane-reclamation-failures.ts';
import { RUN_STALL_CODES, RUN_STALL_OWNERS } from './run-stall.ts';

export const COMMERCE_SEARCH_SCHEMA_NAME = 'commerce_search';

export const commerceSearchSchema = pgSchema(COMMERCE_SEARCH_SCHEMA_NAME);

/** Technical replay evidence consumed before a Tenant is admitted. No customer data is stored. */
export const gatewayAssertionRedemptions = commerceSearchSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
  },
  (table) => [
    unique('commerce_search_gateway_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('commerce_search_gateway_redemptions_expiry_idx').on(table.expiresAt),
  ],
);

const LEXICON = 'LEXICON';
const MERCHANDISING = 'MERCHANDISING';
const OPTIONS = 'OPTIONS';
const READY = 'READY';
const SECTION_KINDS = [OPTIONS, LEXICON, MERCHANDISING] as const;
const EDITED_SECTIONS = [...SECTION_KINDS, 'DEFAULTS_ADOPTION'] as const;
const VALIDATION_OUTCOMES = [READY, 'BLOCKED'] as const;
const ACTIVATION_OPERATIONS = ['ACTIVATE', 'ROLLBACK', 'RESET', 'ADOPT_DEFAULTS'] as const;

/** The Storefront Registry application ID contract (`StorefrontApplicationIdSchema`), as a PostgreSQL pattern. */
export const STOREFRONT_APP_ID_SQL_PATTERN = '^[a-z0-9]+(-[a-z0-9]+)*$';
export const STOREFRONT_APP_ID_MAX_LENGTH = 100;

const actionInvocationId = () => uuid('action_invocation_id').notNull();
const principalId = () => uuid('principal_id').notNull();
const recordedAt = () => timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull();
const tenantId = () => uuid('tenant_id').notNull();
/** A stored constant: it lets a composite foreign key pin a property of the referenced row. */
const constantText = <const Value extends string>(name: string, value: Value) =>
  text(name)
    .$type<Value>()
    .generatedAlwaysAs(sql.raw(`'${value}'`))
    .notNull();

const quotedList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');
const isOneOf = (column: AnyPgColumn, values: readonly string[]) => sql`${column} in (${sql.raw(quotedList(values))})`;
const isSha256Hex = (column: AnyPgColumn) => sql`${column} ~ '^[a-f0-9]{64}$'`;
/**
 * Exactly `{kind:'TENANT'}` or `{kind:'STOREFRONT', storefrontAppId}` with a Storefront Registry ID;
 * nothing else addresses a configuration layer. `is true` rejects every shape that evaluates to NULL.
 */
const isConfigurationTarget = (column: AnyPgColumn) =>
  sql`(${column} = '{"kind":"TENANT"}'::jsonb or (${column} = jsonb_build_object('kind', 'STOREFRONT', 'storefrontAppId', ${column}->>'storefrontAppId') and ${column}->>'storefrontAppId' ~ '${sql.raw(STOREFRONT_APP_ID_SQL_PATTERN)}' and length(${column}->>'storefrontAppId') <= ${sql.raw(String(STOREFRONT_APP_ID_MAX_LENGTH))})) is true`;

/** One mutable row per Tenant: the compare-and-set counters of drafts and of the effective generation. */
export const configurationHeads = commerceSearchSchema.table.withRLS(
  'configuration_heads',
  {
    activeGeneration: integer('active_generation').default(0).notNull(),
    draftVersion: integer('draft_version').default(0).notNull(),
    initialDefaultsVersion: text('initial_defaults_version').default('ontos-commerce-search-defaults-v1').notNull(),
    tenantId: uuid('tenant_id').primaryKey(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check(
      'commerce_search_configuration_heads_counters_ck',
      sql`${table.activeGeneration} >= 0 and ${table.draftVersion} >= 0`,
    ),
    ...tenantRlsPolicies('commerce_search_configuration_heads_tenant', table.tenantId),
  ],
);

/**
 * Immutable section bodies addressed by kind and content. A save writes only the section that
 * changed. The kind is part of the address, so equal bodies of two kinds are two rows.
 */
export const configurationSections = commerceSearchSchema.table.withRLS(
  'configuration_sections',
  {
    body: jsonb('body').notNull(),
    fingerprint: text('fingerprint').notNull(),
    kind: text('kind').$type<(typeof SECTION_KINDS)[number]>().notNull(),
    recordedAt: recordedAt(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.kind, table.fingerprint],
      name: 'commerce_search_configuration_sections_pk',
    }),
    check('commerce_search_configuration_sections_body_ck', sql`jsonb_typeof(${table.body}) = 'object'`),
    check('commerce_search_configuration_sections_fingerprint_ck', isSha256Hex(table.fingerprint)),
    check('commerce_search_configuration_sections_kind_ck', isOneOf(table.kind, SECTION_KINDS)),
    ...tenantRlsPolicies('commerce_search_configuration_sections_tenant', table.tenantId),
  ],
);

/**
 * Immutable revisions of the one Tenant document: three section fingerprints plus the pinned
 * defaults version. The constant kind columns bind every slot to a section of its own kind.
 */
export const configurationRevisions = commerceSearchSchema.table.withRLS(
  'configuration_revisions',
  {
    actionInvocationId: actionInvocationId(),
    basedOnRevisionId: uuid('based_on_revision_id'),
    businessDefaultsVersion: text('business_defaults_version').notNull(),
    editedSection: text('edited_section').$type<(typeof EDITED_SECTIONS)[number]>().notNull(),
    editedTarget: jsonb('edited_target').notNull(),
    fingerprint: text('fingerprint').notNull(),
    lexiconFingerprint: text('lexicon_fingerprint').notNull(),
    lexiconKind: constantText('lexicon_kind', LEXICON),
    merchandisingFingerprint: text('merchandising_fingerprint').notNull(),
    merchandisingKind: constantText('merchandising_kind', MERCHANDISING),
    optionsFingerprint: text('options_fingerprint').notNull(),
    optionsKind: constantText('options_kind', OPTIONS),
    principalId: principalId(),
    recordedAt: recordedAt(),
    revisionId: uuid('revision_id').defaultRandom().notNull(),
    revisionNumber: integer('revision_number').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.revisionId], name: 'commerce_search_configuration_revisions_pk' }),
    unique('commerce_search_configuration_revisions_content_uk').on(
      table.tenantId,
      table.revisionId,
      table.fingerprint,
    ),
    unique('commerce_search_configuration_revisions_invocation_uk').on(table.tenantId, table.actionInvocationId),
    unique('commerce_search_configuration_revisions_number_uk').on(table.tenantId, table.revisionNumber),
    foreignKey({
      columns: [table.tenantId, table.basedOnRevisionId],
      foreignColumns: [table.tenantId, table.revisionId],
      name: 'commerce_search_configuration_revisions_based_on_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.lexiconKind, table.lexiconFingerprint],
      foreignColumns: [configurationSections.tenantId, configurationSections.kind, configurationSections.fingerprint],
      name: 'commerce_search_configuration_revisions_lexicon_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.merchandisingKind, table.merchandisingFingerprint],
      foreignColumns: [configurationSections.tenantId, configurationSections.kind, configurationSections.fingerprint],
      name: 'commerce_search_configuration_revisions_merchandising_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.optionsKind, table.optionsFingerprint],
      foreignColumns: [configurationSections.tenantId, configurationSections.kind, configurationSections.fingerprint],
      name: 'commerce_search_configuration_revisions_options_fk',
    }).onDelete('restrict'),
    check(
      'commerce_search_configuration_revisions_defaults_ck',
      sql`${table.businessDefaultsVersion} = btrim(${table.businessDefaultsVersion}) and length(${table.businessDefaultsVersion}) between 1 and 200`,
    ),
    check('commerce_search_configuration_revisions_fingerprint_ck', isSha256Hex(table.fingerprint)),
    check('commerce_search_configuration_revisions_number_ck', sql`${table.revisionNumber} > 0`),
    check('commerce_search_configuration_revisions_section_ck', isOneOf(table.editedSection, EDITED_SECTIONS)),
    check('commerce_search_configuration_revisions_target_ck', isConfigurationTarget(table.editedTarget)),
    ...tenantRlsPolicies('commerce_search_configuration_revisions_tenant', table.tenantId),
  ],
);

/**
 * Immutable validation outcomes bound to one revision and its fingerprint, and to the generation
 * observed at validation. `recorded_at` is the insert instant, not the transaction start, so the
 * latest validation of a revision is the last one written; equal instants order by `validation_id`.
 */
export const configurationValidations = commerceSearchSchema.table.withRLS(
  'configuration_validations',
  {
    actionInvocationId: actionInvocationId(),
    basis: jsonb('basis').notNull(),
    basisFingerprint: text('basis_fingerprint').notNull(),
    observedGeneration: integer('observed_generation').notNull(),
    outcome: text('outcome').$type<(typeof VALIDATION_OUTCOMES)[number]>().notNull(),
    principalId: principalId(),
    problems: jsonb('problems').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    revisionFingerprint: text('revision_fingerprint').notNull(),
    revisionId: uuid('revision_id').notNull(),
    tenantId: tenantId(),
    validationId: uuid('validation_id').defaultRandom().notNull(),
    warnings: jsonb('warnings').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.validationId],
      name: 'commerce_search_configuration_validations_pk',
    }),
    unique('commerce_search_configuration_validations_invocation_uk').on(table.tenantId, table.actionInvocationId),
    unique('commerce_search_configuration_validations_outcome_uk').on(
      table.tenantId,
      table.validationId,
      table.revisionId,
      table.outcome,
    ),
    index('commerce_search_configuration_validations_revision_idx').on(
      table.tenantId,
      table.revisionId,
      table.recordedAt,
      table.validationId,
    ),
    foreignKey({
      columns: [table.tenantId, table.revisionId, table.revisionFingerprint],
      foreignColumns: [
        configurationRevisions.tenantId,
        configurationRevisions.revisionId,
        configurationRevisions.fingerprint,
      ],
      name: 'commerce_search_configuration_validations_revision_fk',
    }).onDelete('restrict'),
    check(
      'commerce_search_configuration_validations_basis_ck',
      sql`jsonb_typeof(${table.basis}) = 'object' and jsonb_typeof(${table.warnings}) = 'array'`,
    ),
    check('commerce_search_configuration_validations_fingerprint_ck', isSha256Hex(table.basisFingerprint)),
    check('commerce_search_configuration_validations_generation_ck', sql`${table.observedGeneration} >= 0`),
    check('commerce_search_configuration_validations_outcome_ck', isOneOf(table.outcome, VALIDATION_OUTCOMES)),
    check(
      'commerce_search_configuration_validations_problems_ck',
      sql`jsonb_typeof(${table.problems}) = 'array' and (${table.outcome} = 'BLOCKED') = (jsonb_array_length(${table.problems}) > 0)`,
    ),
    ...tenantRlsPolicies('commerce_search_configuration_validations_tenant', table.tenantId),
  ],
);

/**
 * Immutable linear generation chain. Every activation cites a READY validation of the revision it
 * activates. Its predecessor is the activation of the generation before it. A rollback is a new
 * activation that names an earlier activation as its source.
 */
export const configurationActivations = commerceSearchSchema.table.withRLS(
  'configuration_activations',
  {
    actionInvocationId: actionInvocationId(),
    activationId: uuid('activation_id').defaultRandom().notNull(),
    basisFingerprint: text('basis_fingerprint').notNull(),
    generation: integer('generation').notNull(),
    operation: text('operation').$type<(typeof ACTIVATION_OPERATIONS)[number]>().notNull(),
    previousActivationId: uuid('previous_activation_id'),
    previousGeneration: integer('previous_generation'),
    principalId: principalId(),
    recordedAt: recordedAt(),
    revisionId: uuid('revision_id').notNull(),
    sourceActivationId: uuid('source_activation_id'),
    sourceGeneration: integer('source_generation'),
    target: jsonb('target').notNull(),
    tenantId: tenantId(),
    validationId: uuid('validation_id').notNull(),
    validationOutcome: constantText('validation_outcome', READY),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.activationId],
      name: 'commerce_search_configuration_activations_pk',
    }),
    unique('commerce_search_configuration_activations_generation_uk').on(table.tenantId, table.generation),
    unique('commerce_search_configuration_activations_invocation_uk').on(table.tenantId, table.actionInvocationId),
    unique('commerce_search_configuration_activations_position_uk').on(
      table.tenantId,
      table.activationId,
      table.generation,
    ),
    unique('commerce_search_configuration_activations_receipt_uk').on(
      table.tenantId,
      table.activationId,
      table.actionInvocationId,
    ),
    foreignKey({
      columns: [table.tenantId, table.previousActivationId, table.previousGeneration],
      foreignColumns: [table.tenantId, table.activationId, table.generation],
      name: 'commerce_search_configuration_activations_previous_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.sourceActivationId, table.sourceGeneration],
      foreignColumns: [table.tenantId, table.activationId, table.generation],
      name: 'commerce_search_configuration_activations_source_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.validationId, table.revisionId, table.validationOutcome],
      foreignColumns: [
        configurationValidations.tenantId,
        configurationValidations.validationId,
        configurationValidations.revisionId,
        configurationValidations.outcome,
      ],
      name: 'commerce_search_configuration_activations_validation_fk',
    }).onDelete('restrict'),
    check(
      'commerce_search_configuration_activations_chain_ck',
      sql`${table.generation} > 0 and ((${table.generation} = 1 and ${table.previousActivationId} is null and ${table.previousGeneration} is null) or (${table.generation} > 1 and ${table.previousActivationId} is not null and ${table.previousGeneration} is not null and ${table.previousGeneration} = ${table.generation} - 1))`,
    ),
    check('commerce_search_configuration_activations_fingerprint_ck', isSha256Hex(table.basisFingerprint)),
    check('commerce_search_configuration_activations_operation_ck', isOneOf(table.operation, ACTIVATION_OPERATIONS)),
    check(
      'commerce_search_configuration_activations_source_ck',
      sql`(${table.operation} = 'ROLLBACK' and ${table.sourceActivationId} is not null and ${table.sourceGeneration} is not null and ${table.sourceGeneration} < ${table.generation}) or (${table.operation} <> 'ROLLBACK' and ${table.sourceActivationId} is null and ${table.sourceGeneration} is null)`,
    ),
    check('commerce_search_configuration_activations_target_ck', isConfigurationTarget(table.target)),
    ...tenantRlsPolicies('commerce_search_configuration_activations_tenant', table.tenantId),
  ],
);

/**
 * A retired Lexicon rule can never become effective again, also after a rollback. One activation
 * retires all its rules in its own transaction, so a retirement carries the invocation of exactly
 * that activation: the replay key is the activation's unique `(tenant_id, action_invocation_id)`.
 */
export const lexiconRuleRetirements = commerceSearchSchema.table.withRLS(
  'lexicon_rule_retirements',
  {
    actionInvocationId: actionInvocationId(),
    principalId: principalId(),
    recordedAt: recordedAt(),
    retiredInActivationId: uuid('retired_in_activation_id').notNull(),
    ruleId: text('rule_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.ruleId], name: 'commerce_search_lexicon_rule_retirements_pk' }),
    index('commerce_search_lexicon_rule_retirements_activation_idx').on(table.tenantId, table.retiredInActivationId),
    foreignKey({
      columns: [table.tenantId, table.retiredInActivationId, table.actionInvocationId],
      foreignColumns: [
        configurationActivations.tenantId,
        configurationActivations.activationId,
        configurationActivations.actionInvocationId,
      ],
      name: 'commerce_search_lexicon_rule_retirements_activation_fk',
    }).onDelete('restrict'),
    check(
      'commerce_search_lexicon_rule_retirements_rule_ck',
      sql`${table.ruleId} = btrim(${table.ruleId}) and length(${table.ruleId}) between 1 and 200`,
    ),
    ...tenantRlsPolicies('commerce_search_lexicon_rule_retirements_tenant', table.tenantId),
  ],
);

const ACTIVE = 'ACTIVE';
const RETIRED = 'RETIRED';
const RUNNING = 'RUNNING';
const SERVING = 'SERVING';
const VERIFIED = 'VERIFIED';
const nonRetiredLane = (column: AnyPgColumn) => sql`${column} <> '${sql.raw(RETIRED)}'`;
const runningRun = (column: AnyPgColumn) => sql`${column} = '${sql.raw(RUNNING)}'`;
const instant = (name: string) => timestamp(name, { withTimezone: true });
const counter = (name: string) =>
  bigint(name, { mode: 'bigint' })
    .default(sql`0`)
    .notNull();
const laneId = () => uuid('lane_id').notNull();
const runId = () => uuid('run_id').notNull();
const sellerId = () => uuid('selling_legal_entity_id').notNull();
const sliceId = () => uuid('slice_id').notNull();
const updatedAt = () => instant('updated_at').defaultNow().notNull();
const leaseExpiresAt = () => instant('lease_expires_at').notNull();
const leaseOwner = () => text('lease_owner').notNull();

const tenantScope = (column: AnyPgColumn) =>
  sql`${column} = nullif(current_setting('ontos.tenant_id', true), '')::uuid`;
const sellerScope = (tenant: AnyPgColumn, seller: AnyPgColumn) =>
  sql`${tenantScope(tenant)} and ${seller} = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`;
const projectionRead = (name: string, using: SQL) =>
  pgPolicy(`commerce_search_${name}_seller_select`, { as: 'permissive', for: 'select', to: 'ontos_runtime', using });
// The ancestor's own SELECT policy checks the rest of the seller-scoped path.
const projectionChildScope = (
  tenant: AnyPgColumn,
  parent: SQL,
  parentTenant: AnyPgColumn,
  parentId: AnyPgColumn,
  id: AnyPgColumn,
) =>
  sql`${tenantScope(tenant)} and exists (select 1 from ${parent} where ${parentTenant} = ${tenant} and ${parentId} = ${id})`;
// ECMAScript trim whitespace, including line terminators, without altering the stored ID.
const MARKET_EDGE_WHITESPACE = sql.raw(
  String.raw`U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff'`,
);

// PostgreSQL counts code points; the wire limit counts UTF-16 code units.
const SUPPLEMENTARY_CODE_POINT = sql.raw(String.raw`U&'[\+010000-\+10ffff]'`);

const REQUESTED = 'REQUESTED';
/** The owner groups a storefront's discovery answers beside its Products, each indexed in its own group units. */
export const DISCOVERY_GROUP_KINDS = ['CATEGORIES', 'CONTENT'] as const;

/**
 * One Core projection unit of a Category or Content group (D26): per Tenant, seller, storefront, language tag, group
 * and group profile. Markets and company slices of one storefront and language share it. Only the seller's lease-fenced
 * runner routines write it. `build` is the checkpoint of the rebuild in progress (`{}` before its first page); the
 * covered owner position (Catalog source epoch or Content change position), the time it was covered at and the next
 * Catalog effective edge are what catch-up continues from and what the storefront's staleness bound reads.
 */
export const discoveryGroupUnits = commerceSearchSchema.table.withRLS(
  'discovery_group_units',
  {
    analyzerIdentity: text('analyzer_identity').notNull(),
    build: jsonb('build'),
    /** A Content unit's page choice: the storefront's channel. None for a Category unit. */
    channel: text('channel'),
    coreActiveRevision: bigint('core_active_revision', { mode: 'bigint' }),
    coreInvalidationRevision: bigint('core_invalidation_revision', { mode: 'bigint' }),
    coveredAt: instant('covered_at'),
    coveredPosition: bigint('covered_position', { mode: 'bigint' }),
    groupKind: text('group_kind').notNull(),
    /**
     * Until when a validated or activated configuration holds the unit: the runner retires a unit the active
     * configuration does not ask for only once no slice points at it and this has passed (D26 section 4).
     */
    heldUntil: instant('held_until'),
    /** The Catalog source incarnation the unit was built from; a different one means a rebuild. */
    incarnation: text('incarnation'),
    languageTag: text('language_tag').notNull(),
    nextEdge: instant('next_edge'),
    profile: jsonb('profile').notNull(),
    profileFingerprint: text('profile_fingerprint').notNull(),
    sellingLegalEntityId: sellerId(),
    skippedCount: integer('skipped_count').default(0).notNull(),
    state: text('state').notNull(),
    storefrontAppId: text('storefront_app_id').notNull(),
    /**
     * A Content unit's page choice: the Storefront Registry registration the storefront's own determinations are read
     * for. None for a Category unit.
     */
    storefrontApplicationId: uuid('storefront_application_id'),
    tenantId: tenantId(),
    unitId: uuid('unit_id').notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.unitId], name: 'commerce_search_discovery_group_units_pk' }),
    uniqueIndex('commerce_search_discovery_group_units_non_retired_uk')
      .on(
        table.tenantId,
        table.sellingLegalEntityId,
        table.storefrontAppId,
        table.languageTag,
        table.groupKind,
        table.profileFingerprint,
      )
      .where(nonRetiredLane(table.state)),
    check('commerce_search_discovery_group_units_group_ck', isOneOf(table.groupKind, DISCOVERY_GROUP_KINDS)),
    check('commerce_search_discovery_group_units_state_ck', isOneOf(table.state, [REQUESTED, SERVING, RETIRED])),
    check('commerce_search_discovery_group_units_skipped_ck', sql`${table.skippedCount} >= 0`),
    check(
      'commerce_search_discovery_group_units_page_choice_ck',
      sql`(${table.channel} is null) = (${table.storefrontApplicationId} is null) and (${table.channel} is null or (${table.groupKind} = 'CONTENT' and ${table.channel} in ('B2C', 'B2B')))`,
    ),
    check(
      'commerce_search_discovery_group_units_serving_ck',
      sql`${table.state} <> '${sql.raw(SERVING)}' or (
        ${table.coreActiveRevision} is not null and ${table.coreActiveRevision} >= 0
        and ${table.coreInvalidationRevision} is not null and ${table.coreInvalidationRevision} >= 0
        and ${table.coveredPosition} is not null and ${table.coveredPosition} >= 0 and ${table.coveredAt} is not null
      )`,
    ),
    check(
      'commerce_search_discovery_group_units_storefront_ck',
      sql`${table.storefrontAppId} ~ '${sql.raw(STOREFRONT_APP_ID_SQL_PATTERN)}' and length(${table.storefrontAppId}) <= ${sql.raw(String(STOREFRONT_APP_ID_MAX_LENGTH))}`,
    ),
    check(
      'commerce_search_discovery_group_units_language_ck',
      sql`length(${table.languageTag}) between 2 and 35 and ${table.languageTag} = btrim(${table.languageTag}, ${MARKET_EDGE_WHITESPACE})`,
    ),
    projectionRead('discovery_group_units', sellerScope(table.tenantId, table.sellingLegalEntityId)),
  ],
);

// Drizzle resolves the two foreign keys lazily, after both table definitions exist.
class DiscoverySliceTables {
  servingLaneKey(): [AnyPgColumn, AnyPgColumn, AnyPgColumn] {
    return [this.sliceLanes.tenantId, this.sliceLanes.sliceId, this.sliceLanes.laneId];
  }

  readonly discoverySlices = commerceSearchSchema.table.withRLS(
    'discovery_slices',
    {
      /** The Category group unit a serving slice reads beside its lane (D26); set only once that unit serves. */
      categoryUnitId: uuid('category_unit_id'),
      channel: text('channel').notNull(),
      /** The Content group unit a serving slice reads beside its lane (D26); set only once that unit serves. */
      contentUnitId: uuid('content_unit_id'),
      /** The one company (Party Registry Counterparty) a B2B slice is sealed for; none for the Guest slice. */
      counterpartyId: uuid('counterparty_id'),
      languageTag: text('language_tag').notNull(),
      marketId: text('market_id').notNull(),
      plannedFrom: jsonb('planned_from').notNull(),
      retiredAt: instant('retired_at'),
      sellingLegalEntityId: sellerId(),
      servingLaneId: uuid('serving_lane_id'),
      sliceId: sliceId(),
      state: text('state').notNull(),
      storefrontAppId: text('storefront_app_id').notNull(),
      subjectClass: text('subject_class').notNull(),
      tenantId: tenantId(),
      updatedAt: updatedAt(),
      versionCounter: counter('version_counter'),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.sliceId], name: 'commerce_search_discovery_slices_pk' }),
      unique('commerce_search_discovery_slices_natural_uk')
        .on(
          table.tenantId,
          table.storefrontAppId,
          table.marketId,
          table.channel,
          table.sellingLegalEntityId,
          table.languageTag,
          table.subjectClass,
          table.counterpartyId,
        )
        .nullsNotDistinct(),
      foreignKey({
        columns: [table.tenantId, table.sliceId, table.servingLaneId],
        foreignColumns: this.servingLaneKey(),
        name: 'commerce_search_discovery_slices_serving_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.categoryUnitId],
        foreignColumns: [discoveryGroupUnits.tenantId, discoveryGroupUnits.unitId],
        name: 'commerce_search_discovery_slices_category_unit_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.contentUnitId],
        foreignColumns: [discoveryGroupUnits.tenantId, discoveryGroupUnits.unitId],
        name: 'commerce_search_discovery_slices_content_unit_fk',
      }).onDelete('restrict'),
      check('commerce_search_discovery_slices_channel_ck', isOneOf(table.channel, ['B2C', 'B2B'])),
      check('commerce_search_discovery_slices_subject_ck', isOneOf(table.subjectClass, ['GUEST', 'COUNTERPARTY'])),
      // The Guest slice is B2C and names no company; a company slice is B2B and names exactly one.
      check(
        'commerce_search_discovery_slices_audience_ck',
        sql`(${table.channel} = 'B2C' and ${table.subjectClass} = 'GUEST' and ${table.counterpartyId} is null)
        or (${table.channel} = 'B2B' and ${table.subjectClass} = 'COUNTERPARTY' and ${table.counterpartyId} is not null)`,
      ),
      check(
        'commerce_search_discovery_slices_state_ck',
        isOneOf(table.state, ['PLANNED', 'BUILDING', ACTIVE, RETIRED]),
      ),
      check('commerce_search_discovery_slices_version_ck', sql`${table.versionCounter} >= 0`),
      check(
        'commerce_search_discovery_slices_active_lane_ck',
        sql`not (${isOneOf(table.state, [ACTIVE])}) or ${table.servingLaneId} is not null`,
      ),
      check(
        'commerce_search_discovery_slices_retired_lane_ck',
        sql`${nonRetiredLane(table.state)} or ${table.servingLaneId} is null`,
      ),
      check(
        'commerce_search_discovery_slices_retired_at_ck',
        sql`(${isOneOf(table.state, [RETIRED])}) = (${table.retiredAt} is not null)`,
      ),
      check(
        'commerce_search_discovery_slices_storefront_ck',
        sql`${table.storefrontAppId} ~ '${sql.raw(STOREFRONT_APP_ID_SQL_PATTERN)}' and length(${table.storefrontAppId}) <= ${sql.raw(String(STOREFRONT_APP_ID_MAX_LENGTH))}`,
      ),
      check(
        'commerce_search_discovery_slices_language_ck',
        sql`length(${table.languageTag}) between 2 and 35 and ${table.languageTag} = btrim(${table.languageTag}, ${MARKET_EDGE_WHITESPACE})`,
      ),
      check(
        'commerce_search_discovery_slices_market_ck',
        sql`length(${table.marketId}) + regexp_count(${table.marketId}, ${SUPPLEMENTARY_CODE_POINT}) between 1 and 300 and ${table.marketId} = btrim(${table.marketId}, ${MARKET_EDGE_WHITESPACE})`,
      ),
      projectionRead('discovery_slices', sellerScope(table.tenantId, table.sellingLegalEntityId)),
    ],
  );

  readonly sliceLanes = commerceSearchSchema.table.withRLS(
    'slice_lanes',
    {
      analyzerIdentity: text('analyzer_identity'),
      attributeRoleBindings: jsonb('attribute_role_bindings').$type<Readonly<Record<string, string>>>().notNull(),
      catalogBasis: jsonb('catalog_basis'),
      classificationBasis: text('classification_basis'),
      coreActiveRevision: bigint('core_active_revision', { mode: 'bigint' }),
      coreInvalidationRevision: bigint('core_invalidation_revision', { mode: 'bigint' }),
      coverageDigest: text('coverage_digest'),
      coverageSetId: uuid('coverage_set_id'),
      laneId: laneId(),
      policyEpoch: text('policy_epoch'),
      profileFingerprint: text('profile_fingerprint').notNull(),
      /** Failed reclamation steps of the retired lane in a row; any step that works clears them. */
      reclaimFailedAttempts: integer('reclaim_failed_attempts').default(0).notNull(),
      /** The last failed reclamation step, one of `LANE_RECLAMATION_FAILURES`; set while attempts are counted. */
      reclaimFailure: text('reclaim_failure'),
      /** Before this instant the runner does not read the failing lane again: its backoff. */
      reclaimRetryAt: instant('reclaim_retry_at'),
      /**
       * The physical removal of a retired lane's Core unit: the reserved empty generation that replaces every row of
       * the unit, then `EMPTY_ACTIVE` while the old generations are deleted in batches, then `RECLAIMED`, which also
       * deletes the lane's runs and run pages (their cursors name the Products the company could see).
       */
      reclamation: jsonb('reclamation'),
      releaseDeadline: instant('release_deadline'),
      sealRevision: counter('seal_revision'),
      sliceBasisKey: text('slice_basis_key'),
      sliceId: sliceId(),
      state: text('state').notNull(),
      /**
       * The publication the runner seals next, staged before its Core commit: a read that finds Core already at the
       * successor's revisions serves it, so no read falls between the Core commit and the seal.
       */
      successor: jsonb('successor'),
      tenantId: tenantId(),
      validFrom: instant('valid_from'),
      validUntil: instant('valid_until'),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.laneId], name: 'commerce_search_slice_lanes_pk' }),
      unique('commerce_search_slice_lanes_slice_lane_uk').on(table.tenantId, table.sliceId, table.laneId),
      uniqueIndex('commerce_search_slice_lanes_non_retired_uk')
        .on(table.tenantId, table.sliceId, table.profileFingerprint, table.attributeRoleBindings)
        .where(nonRetiredLane(table.state)),
      foreignKey({
        columns: [table.tenantId, table.sliceId],
        foreignColumns: [this.discoverySlices.tenantId, this.discoverySlices.sliceId],
        name: 'commerce_search_slice_lanes_slice_fk',
      }).onDelete('restrict'),
      // Every retired lane not reclaimed yet. The runner reclaims only those of retired slices; the superseded lanes of
      // live slices and the lanes a seller recovery retired stay in the index for good, so it grows with them.
      index('commerce_search_slice_lanes_reclaim_idx')
        .on(table.tenantId, table.sliceId)
        .where(
          sql`${table.state} = '${sql.raw(RETIRED)}' and (${table.reclamation} ->> 'state') is distinct from 'RECLAIMED'`,
        ),
      check('commerce_search_slice_lanes_state_ck', isOneOf(table.state, ['REQUESTED', VERIFIED, SERVING, RETIRED])),
      check(
        'commerce_search_slice_lanes_reclamation_ck',
        sql`${table.reclamation} is null or (${table.state} = '${sql.raw(RETIRED)}' and jsonb_typeof(${table.reclamation}) = 'object')`,
      ),
      check(
        'commerce_search_slice_lanes_reclaim_attempts_ck',
        sql`(${table.reclaimFailedAttempts} = 0 and ${table.reclaimFailure} is null and ${table.reclaimRetryAt} is null) or (
        ${table.reclaimFailedAttempts} > 0 and ${isOneOf(table.reclaimFailure, LANE_RECLAMATION_FAILURES)}
        and ${table.reclaimRetryAt} is not null and ${table.state} = '${sql.raw(RETIRED)}')`,
      ),
      check('commerce_search_slice_lanes_revision_ck', sql`${table.sealRevision} >= 0`),
      check(
        'commerce_search_slice_lanes_serving_stamps_ck',
        sql`(${table.coreActiveRevision} is null and ${table.coreInvalidationRevision} is null
        and ${table.releaseDeadline} is null and not (${isOneOf(table.state, [VERIFIED, SERVING])})) or (
        ${table.state} <> 'REQUESTED'
        and ${table.coreActiveRevision} is not null and ${table.coreActiveRevision} >= 0
        and ${table.coreInvalidationRevision} is not null and ${table.coreInvalidationRevision} >= 0
        and ${table.analyzerIdentity} is not null and ${table.catalogBasis} is not null
        and ${table.classificationBasis} is not null and ${table.coverageDigest} is not null
        and ${table.coverageSetId} is not null and ${table.policyEpoch} is not null
        and ${table.sliceBasisKey} is not null and ${table.validFrom} is not null
        and ${table.validUntil} is not null and ${table.validFrom} < ${table.validUntil}
      )`,
      ),
      check(
        'commerce_search_slice_lanes_attribute_role_bindings_ck',
        sql`case when jsonb_typeof(${table.attributeRoleBindings}) = 'object' then
        jsonb_array_length(jsonb_path_query_array(${table.attributeRoleBindings}, '$.keyvalue()')) <= 32
        and not jsonb_path_exists(${table.attributeRoleBindings}, '$.keyvalue() ? (!(@.key like_regex "^a[.][0-9a-f]{12}$") || @.value.type() != "string" || !(@.value like_regex "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"))')
        else false end`,
      ),
      projectionRead(
        'slice_lanes',
        projectionChildScope(
          table.tenantId,
          sql`${this.discoverySlices}`,
          this.discoverySlices.tenantId,
          this.discoverySlices.sliceId,
          table.sliceId,
        ),
      ),
    ],
  );
}

export const { discoverySlices, sliceLanes } = new DiscoverySliceTables();

export const sliceRuns = commerceSearchSchema.table.withRLS(
  'slice_runs',
  {
    documentsStaged: integer('documents_staged').default(0).notNull(),
    generationKey: uuid('generation_key').notNull(),
    laneId: laneId(),
    leaseExpiresAt: leaseExpiresAt(),
    leaseOwner: leaseOwner(),
    ownerCursor: jsonb('owner_cursor'),
    pagesStaged: integer('pages_staged').default(0).notNull(),
    rebuildVersion: bigint('rebuild_version', { mode: 'bigint' }).notNull(),
    recoveryEpoch: bigint('recovery_epoch', { mode: 'bigint' }).notNull(),
    runId: runId(),
    /**
     * The current stall of a RUNNING run (#1697 section D): failed attempts in a row since its last staged page, the
     * class and owner of the last failure and when it happened. Written only by the run's lease owner, cleared by its
     * next staged page and by every end of the run. Staff evidence alone: no storefront read selects it.
     */
    stallAttempts: integer('stall_attempts'),
    stallCode: text('stall_code'),
    stalledAt: instant('stalled_at'),
    stallOwner: text('stall_owner'),
    startedAt: instant('started_at').defaultNow().notNull(),
    status: text('status').notNull(),
    tenantId: tenantId(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.runId], name: 'commerce_search_slice_runs_pk' }),
    uniqueIndex('commerce_search_slice_runs_running_uk')
      .on(table.tenantId, table.laneId)
      .where(runningRun(table.status)),
    foreignKey({
      columns: [table.tenantId, table.laneId],
      foreignColumns: [sliceLanes.tenantId, sliceLanes.laneId],
      name: 'commerce_search_slice_runs_lane_fk',
    }).onDelete('restrict'),
    check('commerce_search_slice_runs_status_ck', isOneOf(table.status, [RUNNING, 'ACTIVATED', 'ABANDONED'])),
    check(
      'commerce_search_slice_runs_progress_ck',
      sql`${table.rebuildVersion} >= 0 and ${table.pagesStaged} >= 0 and ${table.documentsStaged} >= 0`,
    ),
    check(
      'commerce_search_slice_runs_stall_ck',
      sql`(${table.stallAttempts} is null and ${table.stallCode} is null and ${table.stallOwner} is null
        and ${table.stalledAt} is null) or (${table.status} = '${sql.raw(RUNNING)}' and ${table.stallAttempts} > 0
        and ${isOneOf(table.stallCode, RUN_STALL_CODES)} and ${table.stalledAt} is not null
        and (${table.stallOwner} is null or ${isOneOf(table.stallOwner, RUN_STALL_OWNERS)}))`,
    ),
    projectionRead(
      'slice_runs',
      projectionChildScope(table.tenantId, sql`${sliceLanes}`, sliceLanes.tenantId, sliceLanes.laneId, table.laneId),
    ),
  ],
);

export const sliceRunPages = commerceSearchSchema.table.withRLS(
  'slice_run_pages',
  {
    cursorAfter: jsonb('cursor_after'),
    documentCount: integer('document_count').notNull(),
    fingerprint: text('fingerprint').notNull(),
    pageIndex: integer('page_index').notNull(),
    runId: runId(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.runId, table.pageIndex], name: 'commerce_search_slice_run_pages_pk' }),
    foreignKey({
      columns: [table.tenantId, table.runId],
      foreignColumns: [sliceRuns.tenantId, sliceRuns.runId],
      name: 'commerce_search_slice_run_pages_run_fk',
    }).onDelete('restrict'),
    check('commerce_search_slice_run_pages_counts_ck', sql`${table.pageIndex} >= 0 and ${table.documentCount} >= 0`),
    projectionRead(
      'slice_run_pages',
      projectionChildScope(table.tenantId, sql`${sliceRuns}`, sliceRuns.tenantId, sliceRuns.runId, table.runId),
    ),
  ],
);

export const projectionRunners = commerceSearchSchema.table.withRLS(
  'projection_runners',
  {
    /**
     * Every tuple (storefront, Market, language) an ENROLL of the seller was acknowledged for, whether or not a slice
     * exists for it: the reconciliation pass re-decides the companies of each one, so a company of a B2B-only
     * storefront, or one enrolled after the ENROLL, still gets its slice.
     */
    discoveryTuples: jsonb('discovery_tuples')
      .default(sql`'[]'::jsonb`)
      .notNull(),
    heartbeatAt: instant('heartbeat_at').notNull(),
    leaseExpiresAt: leaseExpiresAt(),
    leaseOwner: leaseOwner(),
    nextReconcileAt: instant('next_reconcile_at'),
    /** Counts accepted owner notices; a reconciliation pass is current only for the generation it observed. */
    noticeGeneration: bigint('notice_generation', { mode: 'bigint' }).default(0n).notNull(),
    reconcilePass: jsonb('reconcile_pass'),
    recoveryEpoch: bigint('recovery_epoch', { mode: 'bigint' }).default(0n).notNull(),
    requested: jsonb('requested')
      .default(sql`'[]'::jsonb`)
      .notNull(),
    sellingLegalEntityId: sellerId(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.sellingLegalEntityId],
      name: 'commerce_search_projection_runners_pk',
    }),
    projectionRead('projection_runners', sellerScope(table.tenantId, table.sellingLegalEntityId)),
  ],
);

/** Tenant business tables. Each one is under forced RLS on `tenant_id`. */
export const COMMERCE_SEARCH_TENANT_TABLES = [
  configurationActivations,
  configurationHeads,
  configurationRevisions,
  configurationSections,
  configurationValidations,
  discoveryGroupUnits,
  discoverySlices,
  lexiconRuleRetirements,
  projectionRunners,
  sliceLanes,
  sliceRunPages,
  sliceRuns,
] as const;

/**
 * Exact table privileges of `ontos_runtime`. `commerce_search` is not a blanket schema, so every
 * table is granted by name in its migration. Immutable history gets no UPDATE; nothing business
 * gets DELETE.
 */
export const COMMERCE_SEARCH_RUNTIME_TABLE_PRIVILEGES = [
  { privileges: ['SELECT', 'INSERT'], table: 'configuration_activations' },
  { privileges: ['SELECT', 'INSERT', 'UPDATE'], table: 'configuration_heads' },
  { privileges: ['SELECT', 'INSERT'], table: 'configuration_revisions' },
  { privileges: ['SELECT', 'INSERT'], table: 'configuration_sections' },
  { privileges: ['SELECT', 'INSERT'], table: 'configuration_validations' },
  { privileges: ['SELECT'], table: 'discovery_group_units' },
  { privileges: ['SELECT'], table: 'discovery_slices' },
  { privileges: ['SELECT', 'INSERT', 'DELETE'], table: 'gateway_assertion_redemptions' },
  { privileges: ['SELECT', 'INSERT'], table: 'lexicon_rule_retirements' },
  { privileges: ['SELECT'], table: 'projection_runners' },
  { privileges: ['SELECT'], table: 'slice_lanes' },
  { privileges: ['SELECT'], table: 'slice_run_pages' },
  { privileges: ['SELECT'], table: 'slice_runs' },
] as const;
