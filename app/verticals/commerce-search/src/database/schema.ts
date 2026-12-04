import { tenantRlsPolicies } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import {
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
  uuid,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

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

/** Tenant business tables. Each one is under forced RLS on `tenant_id`. */
export const COMMERCE_SEARCH_TENANT_TABLES = [
  configurationActivations,
  configurationHeads,
  configurationRevisions,
  configurationSections,
  configurationValidations,
  lexiconRuleRetirements,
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
  { privileges: ['SELECT', 'INSERT', 'DELETE'], table: 'gateway_assertion_redemptions' },
  { privileges: ['SELECT', 'INSERT'], table: 'lexicon_rule_retirements' },
] as const;
