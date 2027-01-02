import { CONTENT_DOCUMENT_FORMAT_VERSION } from '@app/content-contracts/document';
import { tenantRlsPolicies } from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Schema } from 'effect';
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
  uuid,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/** Private Content persistence schema. Other owners use the published Content contracts. */
export const CONTENT_SCHEMA_NAME = 'content';

export const CONTENT_TABLE_INVENTORY = [
  'content',
  'content_variant',
  'content_revision',
  'publication_event',
  'use_selection',
  'selection_event',
  'external_host',
  'external_host_event',
  'change_position',
  'content_change',
] as const;

export const contentSchema = pgSchema(CONTENT_SCHEMA_NAME);

/** One-use assertion replay evidence written before the authenticated Tenant scope is installed. */
export const gatewayAssertionRedemptions = contentSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('content_gateway_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('content_gateway_redemptions_expiry_idx').on(table.expiresAt),
  ],
);

const tenantId = () => uuid('tenant_id').notNull();
const entityId = () => uuid('id').defaultRandom().notNull();
const recordedAt = (name = 'recorded_at') => timestamp(name, { withTimezone: true }).defaultNow().notNull();
const changePositionColumn = () => bigint('change_position', { mode: 'number' }).notNull();

const quoted = (value: string) => `'${value}'`;
const oneOf = (name: string, column: AnyPgColumn, values: readonly string[]) =>
  check(name, sql`${column} in (${sql.raw(values.map(quoted).join(', '))})`);

const slug = (name: string, column: AnyPgColumn, maximum: number) =>
  check(
    name,
    sql`${column} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(${column}) between 1 and ${sql.raw(String(maximum))}`,
  );

const languageTag = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} ~ '^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$' and length(${column}) between 2 and 64`);

/** The canonical, comparable form a host is stored in; the published URL schema produces it. */
const canonicalHost = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} ~ '^[a-z0-9_-]+([.][a-z0-9_-]+)*$' and length(${column}) between 1 and 253`);

/**
 * A subject key is the reversible `resourceType|resourceId` of a subject. No subject is the empty key, so unique keys
 * and comparisons never meet NULL.
 */
const reversibleSubjectKey = (name: string, column: AnyPgColumn) =>
  check(name, sql`(${column} = '' or ${column} ~ '^[^|]+[|].+$') and length(${column}) <= 500`);

interface ScopeColumns {
  readonly channel: AnyPgColumn;
  readonly kind: AnyPgColumn;
  readonly storefrontAppId: AnyPgColumn;
}

/** `TENANT`, `CHANNEL(channel)` or `STOREFRONT(storefrontAppId, channel)`; used by variant scopes and targets alike. */
const exactScope = ({ channel, kind, storefrontAppId }: ScopeColumns): SQL =>
  sql`case ${kind}
    when 'TENANT' then ${channel} is null and ${storefrontAppId} is null
    when 'CHANNEL' then coalesce(${channel} in ('B2C', 'B2B'), false) and ${storefrontAppId} is null
    when 'STOREFRONT' then coalesce(${channel} in ('B2C', 'B2B'), false) and coalesce(${storefrontAppId} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(${storefrontAppId}) <= 100, false)
    else false
  end`;

/**
 * A determination of a Storefront target is made for one registration of its application id, the Storefront owner's own
 * identity of it; the other targets have none. An id registered again is another registration.
 */
const storefrontRegistration = (name: string, storefrontAppId: AnyPgColumn, storefrontApplicationId: AnyPgColumn) =>
  check(name, sql`(${storefrontAppId} is null) = (${storefrontApplicationId} is null)`);

/** Stable Content identity. Kind and subject never change; only the internal name does. */
export const contents = contentSchema.table.withRLS(
  'content',
  {
    createdAt: recordedAt('created_at'),
    createdByPrincipalId: uuid('created_by_principal_id').notNull(),
    id: entityId(),
    internalName: text('internal_name').notNull(),
    kind: text('kind').notNull(),
    subject: jsonb('subject').$type<Schema.JsonObject>(),
    subjectKey: text('subject_key').notNull().default(''),
    tenantId: tenantId(),
    version: integer('version').notNull().default(1),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'content_pk' }),
    oneOf('content_kind_ck', table.kind, [
      'PAGE',
      'ARTICLE',
      'SERVICE_PAGE',
      'LEGAL_PAGE',
      'NAMED_BLOCK',
      'BANNER',
      'MARKETING_COPY',
      'COLLECTION',
    ]),
    check('content_subject_by_kind_ck', sql`(${table.kind} = 'MARKETING_COPY') = (${table.subject} is not null)`),
    check(
      'content_subject_ck',
      sql`(${table.subjectKey} = '') = (${table.subject} is null) and (${table.subject} is null or jsonb_typeof(${table.subject}) = 'object')`,
    ),
    reversibleSubjectKey('content_subject_key_ck', table.subjectKey),
    check(
      'content_internal_name_ck',
      sql`${table.internalName} = btrim(${table.internalName}) and length(${table.internalName}) between 1 and 300`,
    ),
    check('content_version_ck', sql`${table.version} >= 1`),
    ...tenantRlsPolicies('content_tenant', table.tenantId),
  ],
);

/**
 * One language and scope of a Content. The two pointers name a revision of this same variant: the head is the latest
 * saved revision, the published one is the Current revision readers see. A variant and its revisions reference each
 * other, so the two pointer foreign keys live in the custom migration and the owner verifier proves them.
 */
export const contentVariants = contentSchema.table.withRLS(
  'content_variant',
  {
    channel: text('channel'),
    contentId: uuid('content_id').notNull(),
    draftSlug: text('draft_slug'),
    headRevisionId: uuid('head_revision_id'),
    id: entityId(),
    language: text('language').notNull(),
    publicationState: text('publication_state').notNull().default('NEVER_PUBLISHED'),
    publicationVersion: integer('publication_version').notNull().default(0),
    publishedRevisionId: uuid('published_revision_id'),
    scopeKind: text('scope_kind').notNull(),
    storefrontAppId: text('storefront_app_id'),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'content_variant_pk' }),
    unique('content_variant_scope_uk')
      .on(table.tenantId, table.contentId, table.language, table.scopeKind, table.channel, table.storefrontAppId)
      .nullsNotDistinct(),
    foreignKey({
      columns: [table.tenantId, table.contentId],
      foreignColumns: [contents.tenantId, contents.id],
      name: 'content_variant_content_fk',
    }).onDelete('restrict'),
    languageTag('content_variant_language_ck', table.language),
    check(
      'content_variant_scope_ck',
      exactScope({ channel: table.channel, kind: table.scopeKind, storefrontAppId: table.storefrontAppId }),
    ),
    oneOf('content_variant_state_ck', table.publicationState, ['NEVER_PUBLISHED', 'PUBLISHED', 'WITHDRAWN']),
    check(
      'content_variant_publication_ck',
      sql`(${table.publicationState} = 'PUBLISHED') = (${table.publishedRevisionId} is not null) and (${table.publicationState} = 'NEVER_PUBLISHED') = (${table.publicationVersion} = 0) and ${table.publicationVersion} >= 0`,
    ),
    ...tenantRlsPolicies('content_variant_tenant', table.tenantId),
  ],
);

/** An immutable saved revision. The editorial note is private and belongs to no public projection. */
export const contentRevisions = contentSchema.table.withRLS(
  'content_revision',
  {
    authorPrincipalId: uuid('author_principal_id').notNull(),
    baseRevisionId: uuid('base_revision_id'),
    createdAt: recordedAt('created_at'),
    document: jsonb('document').$type<Schema.JsonObject>().notNull(),
    documentFormatVersion: integer('document_format_version').notNull().default(CONTENT_DOCUMENT_FORMAT_VERSION),
    editorialNote: text('editorial_note'),
    id: entityId(),
    sequence: integer('sequence').notNull(),
    tenantId: tenantId(),
    variantId: uuid('variant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'content_revision_pk' }),
    unique('content_revision_variant_id_uk').on(table.tenantId, table.variantId, table.id),
    unique('content_revision_sequence_uk').on(table.tenantId, table.variantId, table.sequence),
    foreignKey({
      columns: [table.tenantId, table.variantId],
      foreignColumns: [contentVariants.tenantId, contentVariants.id],
      name: 'content_revision_variant_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.variantId, table.baseRevisionId],
      foreignColumns: [table.tenantId, table.variantId, table.id],
      name: 'content_revision_base_fk',
    }).onDelete('restrict'),
    check(
      'content_revision_sequence_ck',
      sql`${table.sequence} >= 1 and (${table.sequence} = 1) = (${table.baseRevisionId} is null) and (${table.baseRevisionId} is null or ${table.baseRevisionId} <> ${table.id})`,
    ),
    index('content_revision_search_title_idx').using(
      'gin',
      sql`array_to_tsvector(content.search_title_tokens(${table.document} ->> 'title'))`,
    ),
    check('content_revision_document_ck', sql`jsonb_typeof(${table.document}) = 'object'`),
    check('content_revision_format_version_ck', sql`${table.documentFormatVersion} >= 1`),
    ...tenantRlsPolicies('content_revision_tenant', table.tenantId),
  ],
);

/** The change feed's per-Tenant counter. Its row lock is held to commit, so position order is commit order. */
export const changePositions = contentSchema.table.withRLS(
  'change_position',
  {
    position: bigint('position', { mode: 'number' }).notNull(),
    tenantId: uuid('tenant_id').primaryKey(),
  },
  (table) => [
    check('change_position_positive_ck', sql`${table.position} >= 1`),
    ...tenantRlsPolicies('change_position_tenant', table.tenantId),
  ],
);

/** Append-only feed of every feed-visible fact: ids and keys only, never text. */
export const contentChanges = contentSchema.table.withRLS(
  'content_change',
  {
    channel: text('channel'),
    contentId: uuid('content_id'),
    host: text('host'),
    kind: text('kind').notNull(),
    language: text('language'),
    position: bigint('position', { mode: 'number' }).notNull(),
    previousVariantId: uuid('previous_variant_id'),
    recordedAt: recordedAt(),
    revisionId: uuid('revision_id'),
    storefrontAppId: text('storefront_app_id'),
    storefrontApplicationId: uuid('storefront_application_id'),
    subjectKey: text('subject_key'),
    targetKind: text('target_kind'),
    tenantId: tenantId(),
    useKey: text('use_key'),
    variantId: uuid('variant_id'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.position], name: 'content_change_pk' }),
    foreignKey({
      columns: [table.tenantId, table.contentId],
      foreignColumns: [contents.tenantId, contents.id],
      name: 'content_change_content_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.variantId],
      foreignColumns: [contentVariants.tenantId, contentVariants.id],
      name: 'content_change_variant_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.previousVariantId],
      foreignColumns: [contentVariants.tenantId, contentVariants.id],
      name: 'content_change_previous_variant_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.variantId, table.revisionId],
      foreignColumns: [contentRevisions.tenantId, contentRevisions.variantId, contentRevisions.id],
      name: 'content_change_revision_fk',
    }).onDelete('restrict'),
    check('content_change_position_ck', sql`${table.position} >= 1`),
    // Each kind names what a consumer needs to invalidate; the CASE keeps an unknown kind from passing as NULL.
    check(
      'content_change_kind_ck',
      sql`case
        when ${table.kind} in ('PUBLICATION_CHANGED', 'REFERENCE_BINDING_CHANGED') then
          ${table.contentId} is not null and ${table.variantId} is not null and ${table.revisionId} is not null
          and ${table.useKey} is null and ${table.host} is null
        when ${table.kind} = 'SELECTION_CHANGED' then
          ${table.useKey} is not null and ${table.language} is not null and ${table.targetKind} is not null
          and ${table.revisionId} is null and ${table.host} is null
        when ${table.kind} = 'EXTERNAL_DOMAIN_CHANGED' then
          ${table.host} is not null and ${table.contentId} is null and ${table.variantId} is null
          and ${table.previousVariantId} is null and ${table.revisionId} is null and ${table.useKey} is null
          and ${table.language} is null and ${table.targetKind} is null
        else false
      end`,
    ),
    check(
      'content_change_target_ck',
      sql`case
        when ${table.targetKind} is null then ${table.channel} is null and ${table.storefrontAppId} is null
        else ${exactScope({ channel: table.channel, kind: table.targetKind, storefrontAppId: table.storefrontAppId })}
      end`,
    ),
    storefrontRegistration(
      'content_change_storefront_registration_ck',
      table.storefrontAppId,
      table.storefrontApplicationId,
    ),
    languageTag('content_change_language_ck', table.language),
    slug('content_change_use_key_ck', table.useKey, 120),
    canonicalHost('content_change_host_ck', table.host),
    reversibleSubjectKey('content_change_subject_key_ck', table.subjectKey),
    // A change names a subject key exactly when it names a use; the empty key means the use has no subject.
    check('content_change_subject_use_ck', sql`(${table.useKey} is null) = (${table.subjectKey} is null)`),
    ...tenantRlsPolicies('content_change_tenant', table.tenantId),
  ],
);

/** Who published or withdrew which revision, and at which change position. */
export const publicationEvents = contentSchema.table.withRLS(
  'publication_event',
  {
    changePosition: changePositionColumn(),
    id: entityId(),
    kind: text('kind').notNull(),
    principalId: uuid('principal_id').notNull(),
    recordedAt: recordedAt(),
    revisionId: uuid('revision_id').notNull(),
    tenantId: tenantId(),
    variantId: uuid('variant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'publication_event_pk' }),
    unique('publication_event_position_uk').on(table.tenantId, table.changePosition),
    index('publication_event_variant_idx').on(table.tenantId, table.variantId, table.changePosition),
    foreignKey({
      columns: [table.tenantId, table.variantId, table.revisionId],
      foreignColumns: [contentRevisions.tenantId, contentRevisions.variantId, contentRevisions.id],
      name: 'publication_event_revision_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.changePosition],
      foreignColumns: [contentChanges.tenantId, contentChanges.position],
      name: 'publication_event_change_fk',
    }).onDelete('restrict'),
    oneOf('publication_event_kind_ck', table.kind, ['PUBLISHED', 'WITHDRAWN']),
    ...tenantRlsPolicies('publication_event_tenant', table.tenantId),
  ],
);

/**
 * The determination of one `(use, subject, language, target)`. It is changed in place and never deleted: removing a
 * determination records `UNSET`, so its version and history continue.
 */
export const useSelections = contentSchema.table.withRLS(
  'use_selection',
  {
    channel: text('channel'),
    choice: text('choice').notNull(),
    id: entityId(),
    language: text('language').notNull(),
    storefrontAppId: text('storefront_app_id'),
    storefrontApplicationId: uuid('storefront_application_id'),
    subjectKey: text('subject_key').notNull().default(''),
    targetKind: text('target_kind').notNull(),
    tenantId: tenantId(),
    useKey: text('use_key').notNull(),
    variantId: uuid('variant_id'),
    version: integer('version').notNull().default(1),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'use_selection_pk' }),
    unique('use_selection_key_uk')
      .on(
        table.tenantId,
        table.useKey,
        table.subjectKey,
        table.language,
        table.targetKind,
        table.channel,
        table.storefrontAppId,
      )
      .nullsNotDistinct(),
    index('use_selection_variant_idx').on(table.tenantId, table.variantId),
    foreignKey({
      columns: [table.tenantId, table.variantId],
      foreignColumns: [contentVariants.tenantId, contentVariants.id],
      name: 'use_selection_variant_fk',
    }).onDelete('restrict'),
    slug('use_selection_use_key_ck', table.useKey, 120),
    languageTag('use_selection_language_ck', table.language),
    reversibleSubjectKey('use_selection_subject_key_ck', table.subjectKey),
    check(
      'use_selection_target_ck',
      exactScope({ channel: table.channel, kind: table.targetKind, storefrontAppId: table.storefrontAppId }),
    ),
    storefrontRegistration(
      'use_selection_storefront_registration_ck',
      table.storefrontAppId,
      table.storefrontApplicationId,
    ),
    oneOf('use_selection_choice_ck', table.choice, ['VARIANT', 'NONE', 'UNSET']),
    check('use_selection_variant_choice_ck', sql`(${table.choice} = 'VARIANT') = (${table.variantId} is not null)`),
    check('use_selection_version_ck', sql`${table.version} >= 1`),
    ...tenantRlsPolicies('use_selection_tenant', table.tenantId),
  ],
);

/** Every change of a determination, with who made it and at which change position. */
export const selectionEvents = contentSchema.table.withRLS(
  'selection_event',
  {
    changePosition: changePositionColumn(),
    channel: text('channel'),
    id: entityId(),
    language: text('language').notNull(),
    newChoice: text('new_choice').notNull(),
    newVariantId: uuid('new_variant_id'),
    previousChoice: text('previous_choice').notNull(),
    previousVariantId: uuid('previous_variant_id'),
    principalId: uuid('principal_id').notNull(),
    recordedAt: recordedAt(),
    storefrontAppId: text('storefront_app_id'),
    storefrontApplicationId: uuid('storefront_application_id'),
    subjectKey: text('subject_key').notNull().default(''),
    targetKind: text('target_kind').notNull(),
    tenantId: tenantId(),
    useKey: text('use_key').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'selection_event_pk' }),
    unique('selection_event_position_uk').on(table.tenantId, table.changePosition),
    index('selection_event_key_idx').on(table.tenantId, table.useKey, table.language, table.changePosition),
    index('selection_event_new_variant_idx').on(table.tenantId, table.newVariantId, table.changePosition),
    index('selection_event_previous_variant_idx').on(table.tenantId, table.previousVariantId, table.changePosition),
    foreignKey({
      columns: [table.tenantId, table.newVariantId],
      foreignColumns: [contentVariants.tenantId, contentVariants.id],
      name: 'selection_event_new_variant_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.previousVariantId],
      foreignColumns: [contentVariants.tenantId, contentVariants.id],
      name: 'selection_event_previous_variant_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.changePosition],
      foreignColumns: [contentChanges.tenantId, contentChanges.position],
      name: 'selection_event_change_fk',
    }).onDelete('restrict'),
    slug('selection_event_use_key_ck', table.useKey, 120),
    languageTag('selection_event_language_ck', table.language),
    reversibleSubjectKey('selection_event_subject_key_ck', table.subjectKey),
    check(
      'selection_event_target_ck',
      exactScope({ channel: table.channel, kind: table.targetKind, storefrontAppId: table.storefrontAppId }),
    ),
    storefrontRegistration(
      'selection_event_storefront_registration_ck',
      table.storefrontAppId,
      table.storefrontApplicationId,
    ),
    oneOf('selection_event_previous_choice_ck', table.previousChoice, ['VARIANT', 'NONE', 'UNSET']),
    oneOf('selection_event_new_choice_ck', table.newChoice, ['VARIANT', 'NONE', 'UNSET']),
    check(
      'selection_event_variant_choice_ck',
      sql`(${table.previousChoice} = 'VARIANT') = (${table.previousVariantId} is not null) and (${table.newChoice} = 'VARIANT') = (${table.newVariantId} is not null)`,
    ),
    ...tenantRlsPolicies('selection_event_tenant', table.tenantId),
  ],
);

/** A canonical external host and whether its links are usable now. */
export const externalHosts = contentSchema.table.withRLS(
  'external_host',
  {
    allowed: boolean('allowed').notNull(),
    host: text('host').notNull(),
    tenantId: tenantId(),
    version: integer('version').notNull().default(1),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.host], name: 'external_host_pk' }),
    canonicalHost('external_host_host_ck', table.host),
    check('external_host_version_ck', sql`${table.version} >= 1`),
    ...tenantRlsPolicies('external_host_tenant', table.tenantId),
  ],
);

export const externalHostEvents = contentSchema.table.withRLS(
  'external_host_event',
  {
    allowed: boolean('allowed').notNull(),
    changePosition: changePositionColumn(),
    host: text('host').notNull(),
    id: entityId(),
    principalId: uuid('principal_id').notNull(),
    recordedAt: recordedAt(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'external_host_event_pk' }),
    unique('external_host_event_position_uk').on(table.tenantId, table.changePosition),
    index('external_host_event_host_idx').on(table.tenantId, table.host, table.changePosition),
    foreignKey({
      columns: [table.tenantId, table.host],
      foreignColumns: [externalHosts.tenantId, externalHosts.host],
      name: 'external_host_event_host_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.changePosition],
      foreignColumns: [contentChanges.tenantId, contentChanges.position],
      name: 'external_host_event_change_fk',
    }).onDelete('restrict'),
    ...tenantRlsPolicies('external_host_event_tenant', table.tenantId),
  ],
);

export const CONTENT_TABLES = [
  contents,
  contentVariants,
  contentRevisions,
  publicationEvents,
  useSelections,
  selectionEvents,
  externalHosts,
  externalHostEvents,
  changePositions,
  contentChanges,
] as const;

const databaseSchema = {
  changePositions,
  contentChanges,
  contentRevisions,
  contents,
  contentVariants,
  externalHostEvents,
  externalHosts,
  gatewayAssertionRedemptions,
  publicationEvents,
  selectionEvents,
  useSelections,
} as const;

export const contentRelations = defineRelations(databaseSchema);
