import { tenantRlsPolicies } from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import type { Schema } from 'effect';
import {
  bigint,
  boolean,
  bytea,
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
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/** Private Channel Publication persistence schema. Other owners use the published Channel Publication contracts. */
export const CHANNEL_PUBLICATION_SCHEMA_NAME = 'channel_publication';

/** Every Tenant-scoped table, in dependency order. The verifier and the grants migration are written from this list. */
export const CHANNEL_PUBLICATION_TENANT_TABLES = [
  'publication_target',
  'context_evidence',
  'configuration_version',
  'configuration_entry',
  'intent_event',
  'recipient_registration_claim',
  'publication_item',
  'recipient_offer_key',
  'refresh_schedule',
  'generation_attempt',
  'attempt_item',
  'refresh_intent',
  'source_evidence',
  'publication_revision',
  'revision_evidence',
  'revision_artifact',
  'artifact_chunk',
  'issuance',
  'published_revision',
  'invalidation',
  'withdrawal',
  'withdrawal_path_effect',
  'recipient_acknowledgement',
  'change_signal',
  'owner_position',
] as const;

export const channelPublicationSchema = pgSchema(CHANNEL_PUBLICATION_SCHEMA_NAME);

/** One-use assertion replay evidence written before the authenticated Tenant scope is installed. */
export const gatewayAssertionRedemptions = channelPublicationSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('channel_publication_gateway_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('channel_publication_gateway_redemptions_expiry_idx').on(table.expiresAt),
  ],
);

const tenantId = () => uuid('tenant_id').notNull();
const entityId = () => uuid('id').defaultRandom().notNull();
const recordedAt = (name = 'recorded_at') => timestamp(name, { withTimezone: true }).defaultNow().notNull();
const instant = (name: string) => timestamp(name, { withTimezone: true });
const sequenceColumn = (name: string) => bigint(name, { mode: 'number' });

const quoted = (value: string) => `'${value}'`;
const oneOf = (name: string, column: AnyPgColumn, values: readonly string[]) =>
  check(name, sql`${column} in (${sql.raw(values.map(quoted).join(', '))})`);

const boundedText = (name: string, column: AnyPgColumn, maximum: number) =>
  check(name, sql`length(${column}) between 1 and ${sql.raw(String(maximum))}`);

const OUTPUTS = ['SITEMAP', 'GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const;
const FEED_OUTPUTS = ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const;
const OWNERS = [
  'STOREFRONT_REGISTRY',
  'COMMERCE_MARKET_CATALOG',
  'STOREFRONT_ADDRESSES',
  'CONTENT',
  'CATALOG',
  'ASSORTMENT',
  'PRICING',
  'TAX',
  'AVAILABILITY',
  'CORE_MEDIA',
  'COMMERCE_CUSTOMER_CONTEXT',
  'DISPATCH',
] as const;

/**
 * One publication target: the identity of one public document of a Tenant. The context columns state the Publication
 * Context exactly and never change; only the lifecycle counters and the intent move, and only forward. The public key
 * is kept as its SHA-256 digest, so a database read never yields a working address.
 */
export const publicationTargets = channelPublicationSchema.table.withRLS(
  'publication_target',
  {
    activationEpoch: integer('activation_epoch').notNull().default(0),
    audience: text('audience').notNull().default('PUBLIC'),
    channel: text('channel').notNull(),
    createdAt: recordedAt('created_at'),
    createdByPrincipalId: uuid('created_by_principal_id').notNull(),
    currency: text('currency'),
    currentConfigurationVersion: integer('current_configuration_version').notNull().default(1),
    generationSequence: sequenceColumn('generation_sequence').notNull().default(0),
    id: entityId(),
    identityKey: text('identity_key').notNull(),
    intentState: text('intent_state').notNull(),
    invalidationSequence: sequenceColumn('invalidation_sequence').notNull().default(0),
    language: text('language'),
    marketId: text('market_id'),
    output: text('output').notNull(),
    publicKeyDigest: bytea('public_key_digest').notNull(),
    sellingLegalEntityId: uuid('selling_legal_entity_id'),
    siteHost: text('site_host'),
    sitePathPrefix: text('site_path_prefix'),
    storefrontAppId: text('storefront_app_id').notNull(),
    storefrontApplicationId: uuid('storefront_application_id').notNull(),
    tenantId: tenantId(),
    version: integer('version').notNull().default(1),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'publication_target_pk' }),
    unique('publication_target_identity_uk').on(table.tenantId, table.identityKey),
    unique('publication_target_output_uk').on(table.tenantId, table.id, table.output),
    unique('publication_target_public_key_digest_uk').on(table.publicKeyDigest),
    // The free-text identity key is derived by the application. These keys state the scope itself, so no second
    // target can take a sitemap's site scope or a feed's exact context under another key.
    uniqueIndex('publication_target_sitemap_scope_uk')
      .on(table.tenantId, table.storefrontApplicationId, table.siteHost, table.sitePathPrefix)
      .where(sql`${table.output} = 'SITEMAP'`),
    uniqueIndex('publication_target_feed_scope_uk')
      .on(
        table.tenantId,
        table.output,
        table.storefrontApplicationId,
        table.channel,
        table.language,
        table.marketId,
        table.sellingLegalEntityId,
        table.currency,
      )
      .where(sql`${table.output} <> 'SITEMAP'`),
    oneOf('publication_target_output_ck', table.output, OUTPUTS),
    oneOf('publication_target_channel_ck', table.channel, ['B2C', 'B2B']),
    check('publication_target_audience_ck', sql`${table.audience} = 'PUBLIC'`),
    boundedText('publication_target_identity_key_ck', table.identityKey, 2000),
    boundedText('publication_target_app_id_ck', table.storefrontAppId, 100),
    check('publication_target_digest_ck', sql`octet_length(${table.publicKeyDigest}) = 32`),
    // The domain's site host is lower case (`SiteHostSchema`): the scope key compares text, so `SHOP.example` and
    // `shop.example` would otherwise be two scopes of one site.
    check('publication_target_host_lowercase_ck', sql`${table.siteHost} = lower(${table.siteHost})`),
    check(
      'publication_target_context_ck',
      sql`case when ${table.output} = 'SITEMAP'
        then ${table.siteHost} is not null and ${table.sitePathPrefix} is not null and ${table.language} is null and ${table.sellingLegalEntityId} is null and ${table.marketId} is null and ${table.currency} is null
        else ${table.siteHost} is null and ${table.sitePathPrefix} is null and ${table.language} is not null and ${table.sellingLegalEntityId} is not null and ${table.marketId} is not null and ${table.currency} = 'CZK'
      end`,
    ),
    check(
      'publication_target_intent_ck',
      sql`case ${table.intentState}
        when 'NEVER_ACTIVATED' then ${table.activationEpoch} = 0 and ${table.output} <> 'SITEMAP'
        when 'ACTIVE' then ${table.activationEpoch} >= 1
        when 'WITHDRAWN' then ${table.activationEpoch} >= 1
        else false
      end`,
    ),
    check(
      'publication_target_counters_ck',
      sql`${table.currentConfigurationVersion} >= 1 and ${table.invalidationSequence} >= 0 and ${table.generationSequence} >= 0 and ${table.version} >= 1`,
    ),
    ...tenantRlsPolicies('publication_target_tenant', table.tenantId),
  ],
);

/** What an owner stated about one context dimension when the target was created. Facts are never rewritten. */
export const contextEvidence = channelPublicationSchema.table.withRLS(
  'context_evidence',
  {
    contractVersion: text('contract_version').notNull(),
    dimension: text('dimension').notNull(),
    id: entityId(),
    owner: text('owner').notNull(),
    recordedAt: recordedAt(),
    reference: text('reference').notNull(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
    verifiedValue: text('verified_value').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'context_evidence_pk' }),
    foreignKey({
      columns: [table.tenantId, table.targetId],
      foreignColumns: [publicationTargets.tenantId, publicationTargets.id],
      name: 'context_evidence_target_fk',
    }).onDelete('restrict'),
    index('context_evidence_target_idx').on(table.tenantId, table.targetId),
    oneOf('context_evidence_dimension_ck', table.dimension, [
      'STOREFRONT_APPLICATION',
      'AUDIENCE',
      'CHANNEL',
      'SITE_SCOPE',
      'COMMERCIAL_SCOPE',
      'LANGUAGE',
    ]),
    oneOf('context_evidence_owner_ck', table.owner, OWNERS),
    boundedText('context_evidence_reference_ck', table.reference, 500),
    boundedText('context_evidence_value_ck', table.verifiedValue, 2000),
    ...tenantRlsPolicies('context_evidence_tenant', table.tenantId),
  ],
);

/** One immutable configuration version of a target; entries name the version that introduced and retired them. */
export const configurationVersions = channelPublicationSchema.table.withRLS(
  'configuration_version',
  {
    createdAt: recordedAt('created_at'),
    createdByPrincipalId: uuid('created_by_principal_id').notNull(),
    /** The name the Tenant gives the target; versioned with the rest of its configuration. */
    displayName: text('display_name'),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
    version: integer('version').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.targetId, table.version], name: 'configuration_version_pk' }),
    foreignKey({
      columns: [table.tenantId, table.targetId],
      foreignColumns: [publicationTargets.tenantId, publicationTargets.id],
      name: 'configuration_version_target_fk',
    }).onDelete('restrict'),
    check('configuration_version_ck', sql`${table.version} >= 1`),
    boundedText('configuration_version_name_ck', table.displayName, 200),
    ...tenantRlsPolicies('configuration_version_tenant', table.tenantId),
  ],
);

/**
 * A Tenant's category mapping, offer override, exclusion or product-configuration selection. An entry is never
 * deleted: it is retired by naming the version that retired it, and at most one entry per subject is active.
 */
export const configurationEntries = channelPublicationSchema.table.withRLS(
  'configuration_entry',
  {
    id: entityId(),
    introducedVersion: integer('introduced_version').notNull(),
    kind: text('kind').notNull(),
    retiredVersion: integer('retired_version'),
    subjectKey: text('subject_key').notNull(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
    value: jsonb('value').$type<Schema.JsonObject>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'configuration_entry_pk' }),
    foreignKey({
      columns: [table.tenantId, table.targetId, table.introducedVersion],
      foreignColumns: [configurationVersions.tenantId, configurationVersions.targetId, configurationVersions.version],
      name: 'configuration_entry_introduced_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.targetId, table.retiredVersion],
      foreignColumns: [configurationVersions.tenantId, configurationVersions.targetId, configurationVersions.version],
      name: 'configuration_entry_retired_fk',
    }).onDelete('restrict'),
    uniqueIndex('configuration_entry_active_uk')
      .on(table.tenantId, table.targetId, table.kind, table.subjectKey)
      .where(sql`${table.retiredVersion} is null`),
    oneOf('configuration_entry_kind_ck', table.kind, [
      'CATEGORY_MAPPING',
      'OFFER_OVERRIDE',
      'EXCLUSION',
      'PRODUCT_CONFIGURATION_SELECTION',
      'CATEGORY_LIST',
    ]),
    check(
      'configuration_entry_versions_ck',
      sql`${table.retiredVersion} is null or ${table.retiredVersion} > ${table.introducedVersion}`,
    ),
    boundedText('configuration_entry_subject_ck', table.subjectKey, 2000),
    ...tenantRlsPolicies('configuration_entry_tenant', table.tenantId),
  ],
);

/** The activation and withdrawal facts of a target. A business-intent key makes a repeated request one event. */
export const intentEvents = channelPublicationSchema.table.withRLS(
  'intent_event',
  {
    activationEpoch: integer('activation_epoch').notNull(),
    actorPrincipalId: uuid('actor_principal_id'),
    businessIntentKey: text('business_intent_key').notNull(),
    id: entityId(),
    kind: text('kind').notNull(),
    recordedAt: recordedAt(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'intent_event_pk' }),
    unique('intent_event_business_intent_uk').on(table.tenantId, table.businessIntentKey),
    unique('intent_event_epoch_uk').on(table.tenantId, table.targetId, table.kind, table.activationEpoch),
    foreignKey({
      columns: [table.tenantId, table.targetId],
      foreignColumns: [publicationTargets.tenantId, publicationTargets.id],
      name: 'intent_event_target_fk',
    }).onDelete('restrict'),
    oneOf('intent_event_kind_ck', table.kind, ['ACTIVATED', 'WITHDRAWN', 'RECOVERED']),
    check('intent_event_epoch_ck', sql`${table.activationEpoch} >= 1`),
    boundedText('intent_event_key_ck', table.businessIntentKey, 2000),
    ...tenantRlsPolicies('intent_event_tenant', table.tenantId),
  ],
);

/**
 * The exclusive claim of a feed target on the source it replaces at its recipient. At most one target holds one
 * registration scope, and a claim is released only with an operator attestation.
 */
export const recipientRegistrationClaims = channelPublicationSchema.table.withRLS(
  'recipient_registration_claim',
  {
    accountKey: text('account_key').notNull(),
    attestedByPrincipalId: uuid('attested_by_principal_id'),
    feedLabel: text('feed_label'),
    heldAt: recordedAt('held_at'),
    id: entityId(),
    output: text('output').notNull(),
    releaseAttestationRef: text('release_attestation_ref'),
    releasedAt: instant('released_at'),
    sourceKey: text('source_key').notNull(),
    state: text('state').notNull().default('HELD'),
    targetCountry: text('target_country').notNull(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'recipient_registration_claim_pk' }),
    foreignKey({
      columns: [table.tenantId, table.targetId, table.output],
      foreignColumns: [publicationTargets.tenantId, publicationTargets.id, publicationTargets.output],
      name: 'recipient_registration_claim_target_fk',
    }).onDelete('restrict'),
    uniqueIndex('recipient_registration_claim_scope_uk')
      .on(table.tenantId, table.output, table.accountKey, table.sourceKey)
      .where(sql`${table.state} = 'HELD'`),
    uniqueIndex('recipient_registration_claim_target_uk')
      .on(table.tenantId, table.targetId)
      .where(sql`${table.state} = 'HELD'`),
    oneOf('recipient_registration_claim_output_ck', table.output, FEED_OUTPUTS),
    oneOf('recipient_registration_claim_state_ck', table.state, ['HELD', 'RELEASED']),
    check(
      'recipient_registration_claim_release_ck',
      sql`(${table.state} = 'RELEASED') = (${table.releasedAt} is not null and ${table.releaseAttestationRef} is not null and ${table.attestedByPrincipalId} is not null)`,
    ),
    check(
      'recipient_registration_claim_label_ck',
      sql`(${table.output} = 'GOOGLE_MERCHANT') = (${table.feedLabel} is not null)`,
    ),
    check('recipient_registration_claim_country_ck', sql`${table.targetCountry} ~ '^[A-Z]{2}$'`),
    boundedText('recipient_registration_claim_account_ck', table.accountKey, 200),
    boundedText('recipient_registration_claim_source_ck', table.sourceKey, 200),
    ...tenantRlsPolicies('recipient_registration_claim_tenant', table.tenantId),
  ],
);

/** The stable identity of one item inside one target. It never names an address, price or availability. */
export const publicationItems = channelPublicationSchema.table.withRLS(
  'publication_item',
  {
    createdAt: recordedAt('created_at'),
    id: entityId(),
    identityKey: text('identity_key').notNull(),
    kind: text('kind').notNull(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'publication_item_pk' }),
    unique('publication_item_identity_uk').on(table.tenantId, table.targetId, table.identityKey),
    unique('publication_item_target_uk').on(table.tenantId, table.id, table.targetId),
    foreignKey({
      columns: [table.tenantId, table.targetId],
      foreignColumns: [publicationTargets.tenantId, publicationTargets.id],
      name: 'publication_item_target_fk',
    }).onDelete('restrict'),
    oneOf('publication_item_kind_ck', table.kind, ['ROUTE', 'OFFER']),
    boundedText('publication_item_key_ck', table.identityKey, 2000),
    ...tenantRlsPolicies('publication_item_tenant', table.tenantId),
  ],
);

/**
 * The external id an offer is paired by at the recipient. It is unique inside the recipient's key namespace across
 * every target of the Tenant while held, so two targets can never publish one external id into one account.
 */
export const recipientOfferKeys = channelPublicationSchema.table.withRLS(
  'recipient_offer_key',
  {
    externalId: text('external_id').notNull(),
    heldAt: recordedAt('held_at'),
    id: entityId(),
    itemId: uuid('item_id').notNull(),
    namespace: text('namespace').notNull(),
    releasedAt: instant('released_at'),
    state: text('state').notNull().default('HELD'),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'recipient_offer_key_pk' }),
    foreignKey({
      columns: [table.tenantId, table.itemId, table.targetId],
      foreignColumns: [publicationItems.tenantId, publicationItems.id, publicationItems.targetId],
      name: 'recipient_offer_key_item_fk',
    }).onDelete('restrict'),
    uniqueIndex('recipient_offer_key_namespace_uk')
      .on(table.tenantId, table.namespace, table.externalId)
      .where(sql`${table.state} = 'HELD'`),
    uniqueIndex('recipient_offer_key_item_uk')
      .on(table.tenantId, table.itemId)
      .where(sql`${table.state} = 'HELD'`),
    oneOf('recipient_offer_key_state_ck', table.state, ['HELD', 'RELEASED']),
    check('recipient_offer_key_release_ck', sql`(${table.state} = 'RELEASED') = (${table.releasedAt} is not null)`),
    boundedText('recipient_offer_key_external_id_ck', table.externalId, 500),
    boundedText('recipient_offer_key_namespace_ck', table.namespace, 2000),
    ...tenantRlsPolicies('recipient_offer_key_tenant', table.tenantId),
  ],
);

/** How often a target is revalidated and when it is next due. */
export const refreshSchedules = channelPublicationSchema.table.withRLS(
  'refresh_schedule',
  {
    intervalSeconds: integer('interval_seconds').notNull(),
    nextDueAt: timestamp('next_due_at', { withTimezone: true }).notNull(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
    updatedAt: recordedAt('updated_at'),
    version: integer('version').notNull().default(1),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.targetId], name: 'refresh_schedule_pk' }),
    foreignKey({
      columns: [table.tenantId, table.targetId],
      foreignColumns: [publicationTargets.tenantId, publicationTargets.id],
      name: 'refresh_schedule_target_fk',
    }).onDelete('restrict'),
    index('refresh_schedule_due_idx').on(table.nextDueAt),
    check('refresh_schedule_interval_ck', sql`${table.intervalSeconds} between 60 and 2592000`),
    check('refresh_schedule_version_ck', sql`${table.version} >= 1`),
    ...tenantRlsPolicies('refresh_schedule_tenant', table.tenantId),
  ],
);

/** The most bytes of the text form of the diagnostic detail an attempt keeps; the lifecycle fits what it stores to it. */
export const FAILURE_DETAIL_MAX_BYTES = 65_536;

/**
 * One attempt to build a revision. Its state only moves forward; one attempt per target is in flight at a time, and a
 * fencing token lets a late worker be refused after its lease was taken.
 */
export const generationAttempts = channelPublicationSchema.table.withRLS(
  'generation_attempt',
  {
    activationEpoch: integer('activation_epoch').notNull(),
    /** The bounded report of the build a completed attempt kept: what the candidate's file leaves out, and why. */
    buildReport: jsonb('build_report').$type<Schema.JsonObject>(),
    configurationVersion: integer('configuration_version').notNull(),
    /** What the operator is told about a failed attempt, next to its reason: the builder's detail and a bounded report. */
    failureDetail: jsonb('failure_detail').$type<Schema.JsonObject>(),
    failureReason: text('failure_reason'),
    fencingToken: sequenceColumn('fencing_token').notNull().default(1),
    finishedAt: instant('finished_at'),
    generationSequence: sequenceColumn('generation_sequence').notNull(),
    id: entityId(),
    invalidationSequenceSeen: sequenceColumn('invalidation_sequence_seen').notNull(),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }).notNull(),
    leaseHolder: text('lease_holder').notNull(),
    startedAt: recordedAt('started_at'),
    state: text('state').notNull().default('RUNNING'),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'generation_attempt_pk' }),
    unique('generation_attempt_sequence_uk').on(table.tenantId, table.targetId, table.generationSequence),
    unique('generation_attempt_revision_basis_uk').on(
      table.tenantId,
      table.id,
      table.targetId,
      table.generationSequence,
      table.activationEpoch,
      table.configurationVersion,
      table.invalidationSequenceSeen,
    ),
    foreignKey({
      columns: [table.tenantId, table.targetId],
      foreignColumns: [publicationTargets.tenantId, publicationTargets.id],
      name: 'generation_attempt_target_fk',
    }).onDelete('restrict'),
    uniqueIndex('generation_attempt_in_flight_uk')
      .on(table.tenantId, table.targetId)
      .where(sql`${table.state} in ('RUNNING', 'UNKNOWN')`),
    oneOf('generation_attempt_state_ck', table.state, ['RUNNING', 'COMPLETED', 'FAILED', 'SUPERSEDED', 'UNKNOWN']),
    check(
      'generation_attempt_finish_ck',
      sql`(${table.state} in ('RUNNING', 'UNKNOWN')) = (${table.finishedAt} is null) or ${table.state} = 'UNKNOWN'`,
    ),
    check(
      'generation_attempt_counters_ck',
      sql`${table.generationSequence} >= 1 and ${table.activationEpoch} >= 1 and ${table.configurationVersion} >= 1 and ${table.invalidationSequenceSeen} >= 0 and ${table.fencingToken} >= 1`,
    ),
    boundedText('generation_attempt_holder_ck', table.leaseHolder, 200),
    check(
      'generation_attempt_failure_detail_ck',
      sql`${table.failureDetail} is null or octet_length(${table.failureDetail}::text) <= ${sql.raw(String(FAILURE_DETAIL_MAX_BYTES))}`,
    ),
    check(
      'generation_attempt_build_report_ck',
      sql`${table.buildReport} is null or (${table.state} = 'COMPLETED' and octet_length(${table.buildReport}::text) <= ${sql.raw(String(FAILURE_DETAIL_MAX_BYTES))})`,
    ),
    ...tenantRlsPolicies('generation_attempt_tenant', table.tenantId),
  ],
);

/**
 * What one attempt said about each item (#1742, #1739), one row per statement: an entry of its report (`effect` says
 * whether it keeps the item out), an item its documents list, or one the previous comparable pass listed and this one
 * does not. `change` compares a pass over the whole set with the pass before it. Only the rows a Read compares are kept:
 * the last comparable pass, the last finished attempt and the attempt of the published revision.
 */
export const attemptItems = channelPublicationSchema.table.withRLS(
  'attempt_item',
  {
    attemptId: uuid('attempt_id').notNull(),
    change: text('change'),
    detail: text('detail'),
    /** Digest of what is exported for a listed item, by which a later pass tells a change. */
    digest: text('digest'),
    effect: text('effect'),
    /** The fact of the item an owner found absent, when the reason is about one. */
    fact: text('fact'),
    itemKey: text('item_key').notNull(),
    list: text('list').notNull(),
    /** The order the builder judged the items in. */
    position: integer('position').notNull(),
    reason: text('reason'),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.attemptId, table.position], name: 'attempt_item_pk' }),
    foreignKey({
      columns: [table.tenantId, table.attemptId],
      foreignColumns: [generationAttempts.tenantId, generationAttempts.id],
      name: 'attempt_item_attempt_fk',
    }).onDelete('restrict'),
    index('attempt_item_key_idx').on(table.tenantId, table.attemptId, table.itemKey),
    index('attempt_item_group_idx').on(table.tenantId, table.attemptId, table.effect, table.reason),
    index('attempt_item_target_idx').on(table.tenantId, table.targetId),
    oneOf('attempt_item_list_ck', table.list, [
      'listed',
      'ended',
      'collisions',
      'fieldNotes',
      'ineligible',
      'missing',
      'unmatchedRules',
      'withheld',
      'withoutLastmod',
    ]),
    oneOf('attempt_item_effect_ck', table.effect, ['HELD_BACK', 'NOTE', 'SETTING']),
    oneOf('attempt_item_change_ck', table.change, ['NEW', 'CHANGED', 'UNCHANGED', 'ENDED', 'UNVERIFIED']),
    check(
      'attempt_item_shape_ck',
      sql`(${table.effect} is null) = (${table.list} in ('listed', 'ended')) and (${table.effect} is null) = (${table.change} is not null) and (${table.effect} is null) = (${table.reason} is null)`,
    ),
    boundedText('attempt_item_key_ck', table.itemKey, 2000),
    check('attempt_item_position_ck', sql`${table.position} >= 0`),
    ...tenantRlsPolicies('attempt_item_tenant', table.tenantId),
  ],
);

/** A request to refresh a target. It ends satisfied or rejected, or stays unresolved until it is verified. */
export const refreshIntents = channelPublicationSchema.table.withRLS(
  'refresh_intent',
  {
    activationEpoch: integer('activation_epoch').notNull(),
    businessIntentKey: text('business_intent_key').notNull(),
    id: entityId(),
    kind: text('kind').notNull(),
    requestedAt: recordedAt('requested_at'),
    requestedByPrincipalId: uuid('requested_by_principal_id'),
    resolvedAt: instant('resolved_at'),
    satisfiedByAttemptId: uuid('satisfied_by_attempt_id'),
    state: text('state').notNull().default('REQUESTED'),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'refresh_intent_pk' }),
    unique('refresh_intent_business_intent_uk').on(table.tenantId, table.businessIntentKey),
    foreignKey({
      columns: [table.tenantId, table.targetId],
      foreignColumns: [publicationTargets.tenantId, publicationTargets.id],
      name: 'refresh_intent_target_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.satisfiedByAttemptId],
      foreignColumns: [generationAttempts.tenantId, generationAttempts.id],
      name: 'refresh_intent_attempt_fk',
    }).onDelete('restrict'),
    index('refresh_intent_open_idx')
      .on(table.tenantId, table.targetId)
      .where(sql`${table.state} in ('REQUESTED', 'UNRESOLVED')`),
    oneOf('refresh_intent_kind_ck', table.kind, ['SCHEDULED', 'MANUAL', 'INVALIDATION', 'CONFIGURATION']),
    oneOf('refresh_intent_state_ck', table.state, ['REQUESTED', 'SATISFIED', 'REJECTED', 'UNRESOLVED']),
    check(
      'refresh_intent_resolution_ck',
      sql`(${table.state} in ('SATISFIED', 'REJECTED')) = (${table.resolvedAt} is not null) and (${table.satisfiedByAttemptId} is null or ${table.state} = 'SATISFIED')`,
    ),
    boundedText('refresh_intent_key_ck', table.businessIntentKey, 2000),
    ...tenantRlsPolicies('refresh_intent_tenant', table.tenantId),
  ],
);

/**
 * What an owner stated while an attempt read it. Completeness evidence is its own role: an item read is not the
 * owner's statement that the set was whole.
 */
export const sourceEvidence = channelPublicationSchema.table.withRLS(
  'source_evidence',
  {
    attemptId: uuid('attempt_id').notNull(),
    completeness: text('completeness'),
    contractVersion: text('contract_version').notNull(),
    id: entityId(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    owner: text('owner').notNull(),
    reference: text('reference').notNull(),
    role: text('role').notNull(),
    tenantId: tenantId(),
    validUntil: instant('valid_until'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'source_evidence_pk' }),
    unique('source_evidence_completeness_uk').on(table.tenantId, table.id, table.completeness),
    foreignKey({
      columns: [table.tenantId, table.attemptId],
      foreignColumns: [generationAttempts.tenantId, generationAttempts.id],
      name: 'source_evidence_attempt_fk',
    }).onDelete('restrict'),
    index('source_evidence_attempt_idx').on(table.tenantId, table.attemptId),
    oneOf('source_evidence_owner_ck', table.owner, OWNERS),
    oneOf('source_evidence_role_ck', table.role, ['INPUT', 'COMPLETENESS']),
    check(
      'source_evidence_completeness_ck',
      sql`(${table.role} = 'COMPLETENESS') = (${table.completeness} is not null) and (${table.completeness} is null or ${table.completeness} in ('COMPLETE', 'NOT_ESTABLISHED'))`,
    ),
    boundedText('source_evidence_reference_ck', table.reference, 500),
    boundedText('source_evidence_contract_ck', table.contractVersion, 100),
    ...tenantRlsPolicies('source_evidence_tenant', table.tenantId),
  ],
);

/**
 * An immutable revision built by exactly one completed attempt. Its completeness evidence must be the owner's
 * statement that the set was complete: the composite foreign key to `source_evidence` admits no other row.
 */
export const publicationRevisions = channelPublicationSchema.table.withRLS(
  'publication_revision',
  {
    activationEpoch: integer('activation_epoch').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    completenessEvidenceId: uuid('completeness_evidence_id').notNull(),
    completenessState: text('completeness_state').notNull().default('COMPLETE'),
    configurationVersion: integer('configuration_version').notNull(),
    createdAt: recordedAt('created_at'),
    generationSequence: sequenceColumn('generation_sequence').notNull(),
    id: entityId(),
    invalidationSequenceSeen: sequenceColumn('invalidation_sequence_seen').notNull(),
    itemCount: integer('item_count').notNull(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
    validUntil: instant('valid_until'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'publication_revision_pk' }),
    unique('publication_revision_target_uk').on(table.tenantId, table.id, table.targetId),
    unique('publication_revision_attempt_uk').on(table.tenantId, table.attemptId),
    unique('publication_revision_sequence_uk').on(table.tenantId, table.targetId, table.generationSequence),
    foreignKey({
      columns: [
        table.tenantId,
        table.attemptId,
        table.targetId,
        table.generationSequence,
        table.activationEpoch,
        table.configurationVersion,
        table.invalidationSequenceSeen,
      ],
      foreignColumns: [
        generationAttempts.tenantId,
        generationAttempts.id,
        generationAttempts.targetId,
        generationAttempts.generationSequence,
        generationAttempts.activationEpoch,
        generationAttempts.configurationVersion,
        generationAttempts.invalidationSequenceSeen,
      ],
      name: 'publication_revision_attempt_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.completenessEvidenceId, table.completenessState],
      foreignColumns: [sourceEvidence.tenantId, sourceEvidence.id, sourceEvidence.completeness],
      name: 'publication_revision_completeness_fk',
    }).onDelete('restrict'),
    check('publication_revision_complete_ck', sql`${table.completenessState} = 'COMPLETE'`),
    check('publication_revision_item_count_ck', sql`${table.itemCount} >= 0`),
    ...tenantRlsPolicies('publication_revision_tenant', table.tenantId),
  ],
);

/** The owner evidence a revision rests on. */
export const revisionEvidence = channelPublicationSchema.table.withRLS(
  'revision_evidence',
  {
    evidenceId: uuid('evidence_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.revisionId, table.evidenceId], name: 'revision_evidence_pk' }),
    foreignKey({
      columns: [table.tenantId, table.revisionId],
      foreignColumns: [publicationRevisions.tenantId, publicationRevisions.id],
      name: 'revision_evidence_revision_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.evidenceId],
      foreignColumns: [sourceEvidence.tenantId, sourceEvidence.id],
      name: 'revision_evidence_evidence_fk',
    }).onDelete('restrict'),
    ...tenantRlsPolicies('revision_evidence_tenant', table.tenantId),
  ],
);

/**
 * One file of a revision. The name, size and SHA-256 stay for the life of the revision; the bytes are chunk rows kept
 * only for the published revision and one in-flight candidate.
 */
export const revisionArtifacts = channelPublicationSchema.table.withRLS(
  'revision_artifact',
  {
    byteLength: sequenceColumn('byte_length').notNull(),
    chunkCount: integer('chunk_count').notNull(),
    contentType: text('content_type').notNull(),
    id: entityId(),
    isPrimary: boolean('is_primary').notNull().default(false),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    /** The representation the digest and the length describe. Only the stored identity bytes are digested. */
    representation: text('representation').notNull().default('IDENTITY'),
    revisionId: uuid('revision_id').notNull(),
    sha256: bytea('sha256').notNull(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'revision_artifact_pk' }),
    unique('revision_artifact_name_uk').on(table.tenantId, table.revisionId, table.name),
    unique('revision_artifact_chunk_basis_uk').on(table.tenantId, table.id, table.revisionId, table.targetId),
    uniqueIndex('revision_artifact_primary_uk')
      .on(table.tenantId, table.revisionId)
      .where(sql`${table.isPrimary}`),
    // A part address names the bytes of exactly one revision for the life of the target: a link written into an index
    // of revision A can never resolve to a part of revision B, because no later revision may reuse its name.
    uniqueIndex('revision_artifact_part_name_uk')
      .on(table.tenantId, table.targetId, table.name)
      .where(sql`not ${table.isPrimary}`),
    foreignKey({
      columns: [table.tenantId, table.revisionId, table.targetId],
      foreignColumns: [publicationRevisions.tenantId, publicationRevisions.id, publicationRevisions.targetId],
      name: 'revision_artifact_revision_fk',
    }).onDelete('restrict'),
    oneOf('revision_artifact_kind_ck', table.kind, ['SITEMAP_INDEX', 'SITEMAP_PART', 'FEED']),
    check('revision_artifact_content_type_ck', sql`${table.contentType} = 'application/xml; charset=utf-8'`),
    check('revision_artifact_sha256_ck', sql`octet_length(${table.sha256}) = 32`),
    check('revision_artifact_representation_ck', sql`${table.representation} = 'IDENTITY'`),
    check('revision_artifact_name_chars_ck', sql`${table.name} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'`),
    check('revision_artifact_size_ck', sql`${table.byteLength} >= 0 and ${table.chunkCount} >= 0`),
    boundedText('revision_artifact_name_ck', table.name, 200),
    ...tenantRlsPolicies('revision_artifact_tenant', table.tenantId),
  ],
);

/** The stored bytes of one artifact. Rows exist only for the published revision and one in-flight candidate. */
export const artifactChunks = channelPublicationSchema.table.withRLS(
  'artifact_chunk',
  {
    artifactId: uuid('artifact_id').notNull(),
    bytes: bytea('bytes').notNull(),
    chunkNumber: integer('chunk_number').notNull(),
    revisionId: uuid('revision_id').notNull(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.artifactId, table.chunkNumber], name: 'artifact_chunk_pk' }),
    foreignKey({
      columns: [table.tenantId, table.artifactId, table.revisionId, table.targetId],
      foreignColumns: [
        revisionArtifacts.tenantId,
        revisionArtifacts.id,
        revisionArtifacts.revisionId,
        revisionArtifacts.targetId,
      ],
      name: 'artifact_chunk_artifact_fk',
    }).onDelete('restrict'),
    index('artifact_chunk_revision_idx').on(table.tenantId, table.targetId, table.revisionId),
    check('artifact_chunk_number_ck', sql`${table.chunkNumber} >= 0`),
    check('artifact_chunk_size_ck', sql`octet_length(${table.bytes}) between 1 and 1048576`),
    ...tenantRlsPolicies('artifact_chunk_tenant', table.tenantId),
  ],
);

/** The log of revisions that became the published one. A revision is issued once. */
export const issuances = channelPublicationSchema.table.withRLS(
  'issuance',
  {
    activationEpoch: integer('activation_epoch').notNull(),
    businessIntentKey: text('business_intent_key').notNull(),
    id: entityId(),
    issuedAt: recordedAt('issued_at'),
    previousRevisionId: uuid('previous_revision_id'),
    revisionId: uuid('revision_id').notNull(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'issuance_pk' }),
    unique('issuance_business_intent_uk').on(table.tenantId, table.businessIntentKey),
    unique('issuance_revision_uk').on(table.tenantId, table.revisionId),
    unique('issuance_pointer_basis_uk').on(table.tenantId, table.id, table.targetId, table.revisionId),
    foreignKey({
      columns: [table.tenantId, table.revisionId, table.targetId],
      foreignColumns: [publicationRevisions.tenantId, publicationRevisions.id, publicationRevisions.targetId],
      name: 'issuance_revision_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.previousRevisionId, table.targetId],
      foreignColumns: [publicationRevisions.tenantId, publicationRevisions.id, publicationRevisions.targetId],
      name: 'issuance_previous_fk',
    }).onDelete('restrict'),
    check('issuance_epoch_ck', sql`${table.activationEpoch} >= 1`),
    boundedText('issuance_key_ck', table.businessIntentKey, 2000),
    ...tenantRlsPolicies('issuance_tenant', table.tenantId),
  ],
);

/**
 * The revision a target answers with. The row is the issued state: one per target, switched only by a trigger that
 * enforces every condition of the switch, and removed when the target is withdrawn.
 */
export const publishedRevisions = channelPublicationSchema.table.withRLS(
  'published_revision',
  {
    activationEpoch: integer('activation_epoch').notNull(),
    issuanceId: uuid('issuance_id').notNull(),
    previousRevisionId: uuid('previous_revision_id'),
    revisionId: uuid('revision_id').notNull(),
    switchedAt: recordedAt('switched_at'),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.targetId], name: 'published_revision_pk' }),
    foreignKey({
      columns: [table.tenantId, table.issuanceId, table.targetId, table.revisionId],
      foreignColumns: [issuances.tenantId, issuances.id, issuances.targetId, issuances.revisionId],
      name: 'published_revision_issuance_fk',
    }).onDelete('restrict'),
    index('published_revision_revision_idx').on(table.tenantId, table.revisionId),
    check('published_revision_epoch_ck', sql`${table.activationEpoch} >= 1`),
    ...tenantRlsPolicies('published_revision_tenant', table.tenantId),
  ],
);

/** A known change that makes the evidence of a revision older than the world. The sequence comes from the target. */
export const invalidations = channelPublicationSchema.table.withRLS(
  'invalidation',
  {
    businessIntentKey: text('business_intent_key').notNull(),
    id: entityId(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    owner: text('owner'),
    reason: text('reason').notNull(),
    recordedAt: recordedAt(),
    sequence: sequenceColumn('sequence').notNull(),
    subjectKey: text('subject_key'),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'invalidation_pk' }),
    unique('invalidation_sequence_uk').on(table.tenantId, table.targetId, table.sequence),
    unique('invalidation_business_intent_uk').on(table.tenantId, table.businessIntentKey),
    foreignKey({
      columns: [table.tenantId, table.targetId],
      foreignColumns: [publicationTargets.tenantId, publicationTargets.id],
      name: 'invalidation_target_fk',
    }).onDelete('restrict'),
    oneOf('invalidation_reason_ck', table.reason, [
      'OWNER_SIGNAL',
      'REVOCATION',
      'CONFIGURATION_CHANGED',
      'MANUAL',
      'REVALIDATION',
    ]),
    check(
      'invalidation_owner_ck',
      sql`${table.owner} is null or ${table.owner} in (${sql.raw(OWNERS.map(quoted).join(', '))})`,
    ),
    boundedText('invalidation_key_ck', table.businessIntentKey, 2000),
    ...tenantRlsPolicies('invalidation_tenant', table.tenantId),
  ],
);

/** The withdrawal of a target in one activation epoch, and how far it is proven effective. */
export const withdrawals = channelPublicationSchema.table.withRLS(
  'withdrawal',
  {
    activationEpoch: integer('activation_epoch').notNull(),
    businessIntentKey: text('business_intent_key').notNull(),
    id: entityId(),
    requestedAt: recordedAt('requested_at'),
    requestedByPrincipalId: uuid('requested_by_principal_id'),
    state: text('state').notNull().default('ACCEPTED'),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'withdrawal_pk' }),
    unique('withdrawal_epoch_uk').on(table.tenantId, table.targetId, table.activationEpoch),
    unique('withdrawal_business_intent_uk').on(table.tenantId, table.businessIntentKey),
    foreignKey({
      columns: [table.tenantId, table.targetId],
      foreignColumns: [publicationTargets.tenantId, publicationTargets.id],
      name: 'withdrawal_target_fk',
    }).onDelete('restrict'),
    oneOf('withdrawal_state_ck', table.state, ['ACCEPTED', 'PARTIALLY_VERIFIED', 'COMPLETE']),
    check('withdrawal_epoch_ck', sql`${table.activationEpoch} >= 1`),
    boundedText('withdrawal_key_ck', table.businessIntentKey, 2000),
    ...tenantRlsPolicies('withdrawal_tenant', table.tenantId),
  ],
);

/** Whether a withdrawal is proven effective on one of the paths Channel Publication controls. */
export const withdrawalPathEffects = channelPublicationSchema.table.withRLS(
  'withdrawal_path_effect',
  {
    effect: text('effect').notNull().default('UNVERIFIED'),
    evidenceRef: text('evidence_ref'),
    path: text('path').notNull(),
    recordedAt: recordedAt(),
    tenantId: tenantId(),
    withdrawalId: uuid('withdrawal_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.withdrawalId, table.path], name: 'withdrawal_path_effect_pk' }),
    foreignKey({
      columns: [table.tenantId, table.withdrawalId],
      foreignColumns: [withdrawals.tenantId, withdrawals.id],
      name: 'withdrawal_path_effect_withdrawal_fk',
    }).onDelete('restrict'),
    oneOf('withdrawal_path_effect_path_ck', table.path, ['ORIGIN', 'PART_URLS', 'RESPONSE_CACHE', 'STOREFRONT_ROUTE']),
    oneOf('withdrawal_path_effect_effect_ck', table.effect, ['PROVEN_STOPPED', 'UNVERIFIED']),
    check(
      'withdrawal_path_effect_evidence_ck',
      sql`(${table.effect} = 'PROVEN_STOPPED') = (${table.evidenceRef} is not null)`,
    ),
    ...tenantRlsPolicies('withdrawal_path_effect_tenant', table.tenantId),
  ],
);

/** A recipient's observed confirmation of one revision. An HTTP fetch is never one. */
export const recipientAcknowledgements = channelPublicationSchema.table.withRLS(
  'recipient_acknowledgement',
  {
    evidenceRef: text('evidence_ref').notNull(),
    id: entityId(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    recordedAt: recordedAt(),
    revisionId: uuid('revision_id').notNull(),
    targetId: uuid('target_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'recipient_acknowledgement_pk' }),
    foreignKey({
      columns: [table.tenantId, table.revisionId, table.targetId],
      foreignColumns: [publicationRevisions.tenantId, publicationRevisions.id, publicationRevisions.targetId],
      name: 'recipient_acknowledgement_revision_fk',
    }).onDelete('restrict'),
    boundedText('recipient_acknowledgement_evidence_ck', table.evidenceRef, 500),
    ...tenantRlsPolicies('recipient_acknowledgement_tenant', table.tenantId),
  ],
);

/** A change an owner reported. It narrows what to rebuild and is never proof that nothing else changed. */
export const changeSignals = channelPublicationSchema.table.withRLS(
  'change_signal',
  {
    handledAt: instant('handled_at'),
    id: entityId(),
    itemKey: text('item_key'),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    owner: text('owner').notNull(),
    ownerPosition: text('owner_position').notNull(),
    recordedAt: recordedAt(),
    scopeKind: text('scope_kind').notNull(),
    signalSequence: sequenceColumn('signal_sequence').generatedAlwaysAsIdentity().notNull(),
    storefrontApplicationId: uuid('storefront_application_id').notNull(),
    tenantId: tenantId(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.id], name: 'change_signal_pk' }),
    unique('change_signal_position_uk').on(
      table.tenantId,
      table.owner,
      table.storefrontApplicationId,
      table.ownerPosition,
    ),
    unique('change_signal_sequence_uk').on(table.signalSequence),
    oneOf('change_signal_owner_ck', table.owner, OWNERS),
    oneOf('change_signal_scope_ck', table.scopeKind, ['ITEM', 'APPLICATION']),
    check('change_signal_item_ck', sql`(${table.scopeKind} = 'ITEM') = (${table.itemKey} is not null)`),
    boundedText('change_signal_position_ck', table.ownerPosition, 2000),
    ...tenantRlsPolicies('change_signal_tenant', table.tenantId),
  ],
);

/** How far the signals of one owner and application were handled. It only moves forward. */
export const ownerPositions = channelPublicationSchema.table.withRLS(
  'owner_position',
  {
    handledSequence: sequenceColumn('handled_sequence').notNull(),
    owner: text('owner').notNull(),
    /** Where the next read of each channel and scope continues, as the owner answered it. */
    resumeCursors: jsonb('resume_cursors').$type<Readonly<Record<string, string>>>().notNull().default({}),
    storefrontApplicationId: uuid('storefront_application_id').notNull(),
    tenantId: tenantId(),
    updatedAt: recordedAt('updated_at'),
  },
  (table) => [
    primaryKey({
      columns: [table.tenantId, table.owner, table.storefrontApplicationId],
      name: 'owner_position_pk',
    }),
    oneOf('owner_position_owner_ck', table.owner, OWNERS),
    check('owner_position_sequence_ck', sql`${table.handledSequence} >= 0`),
    ...tenantRlsPolicies('owner_position_tenant', table.tenantId),
  ],
);

export const databaseSchema = {
  artifactChunks,
  attemptItems,
  changeSignals,
  configurationEntries,
  configurationVersions,
  contextEvidence,
  gatewayAssertionRedemptions,
  generationAttempts,
  intentEvents,
  invalidations,
  issuances,
  ownerPositions,
  publicationItems,
  publicationRevisions,
  publicationTargets,
  publishedRevisions,
  recipientAcknowledgements,
  recipientOfferKeys,
  recipientRegistrationClaims,
  refreshIntents,
  refreshSchedules,
  revisionArtifacts,
  revisionEvidence,
  sourceEvidence,
  withdrawalPathEffects,
  withdrawals,
};

export const channelPublicationRelations = defineRelations(databaseSchema);
