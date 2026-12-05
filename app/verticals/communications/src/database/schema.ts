import { tenantRlsPolicies } from '@app/core-runtime';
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
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** A JSON document a column stores: always written through its owner's Schema codec, never assembled by hand. */
export type StoredJson = typeof Schema.Json.Type;

export const COMMUNICATIONS_SCHEMA_NAME = 'communications';
/**
 * The one Communications schema. Leaf lanes declare governed tables with `communicationsSchema.table.withRLS(...)`
 * and attach `tenantRlsPolicies` or `tenantLegalEntityRlsPolicies` from `@app/core-runtime`.
 */
export const communicationsSchema = pgSchema(COMMUNICATIONS_SCHEMA_NAME);

/** Pre-authentication ingress replay identity; never stores credentials or trusted business scope. */
export const gatewayAssertionRedemptions = communicationsSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('communications_gateway_assertion_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('communications_gateway_assertion_redemptions_expiry_idx').on(table.expiresAt),
  ],
);

/**
 * Template Type: the stable identity of one transactional template, per message type, channel, language and allowed
 * scope (#1398). It is immutable and carries identity only: every declared placeholder belongs to a Template Revision,
 * because a change in meaning is a new revision. `scope_key` is `tenant` or `legal-entity:<uuid>` so the identity is one
 * plain unique key.
 */
export const templateTypes = communicationsSchema.table.withRLS(
  'template_types',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    channel: text('channel').$type<'email'>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    createdByPrincipalId: uuid('created_by_principal_id').notNull(),
    language: text('language').$type<'cs' | 'en'>().notNull(),
    legalEntityId: uuid('legal_entity_id'),
    messageType: text('message_type').notNull(),
    scopeKey: text('scope_key').notNull(),
    scopeKind: text('scope_kind').notNull(),
    templateTypeId: uuid('template_type_id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_template_types_tenant_identity_uk').on(table.tenantId, table.templateTypeId),
    // the target of the activation's scope foreign key: an activation can only carry the scope of its own Type
    unique('communications_template_types_scope_identity_uk').on(table.tenantId, table.templateTypeId, table.scopeKey),
    unique('communications_template_types_identity_uk').on(
      table.tenantId,
      table.messageType,
      table.channel,
      table.language,
      table.scopeKey,
    ),
    check('communications_template_types_channel_ck', sql`${table.channel} in ('email')`),
    check('communications_template_types_language_ck', sql`${table.language} in ('cs', 'en')`),
    check(
      'communications_template_types_scope_ck',
      sql`(${table.scopeKind} = 'tenant' and ${table.legalEntityId} is null and ${table.scopeKey} = 'tenant') or (${table.scopeKind} = 'legal-entity' and ${table.legalEntityId} is not null and ${table.scopeKey} = 'legal-entity:' || ${table.legalEntityId}::text)`,
    ),
    ...tenantRlsPolicies('communications_template_types', table.tenantId),
  ],
);

/**
 * Immutable Template Revision: any change in meaning or text is a new revision, never an update. A revision declares its
 * own required and optional placeholders (names only), so activation checks its text against what it itself declares.
 */
export const templateRevisions = communicationsSchema.table.withRLS(
  'template_revisions',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    body: text('body').notNull(),
    contentDigest: text('content_digest').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    createdByPrincipalId: uuid('created_by_principal_id').notNull(),
    optionalPlaceholders: jsonb('optional_placeholders').$type<readonly string[]>().notNull(),
    placeholdersUsed: jsonb('placeholders_used').$type<readonly string[]>().notNull(),
    reason: text('reason').notNull(),
    requiredPlaceholders: jsonb('required_placeholders').$type<readonly string[]>().notNull(),
    revisionId: uuid('revision_id').primaryKey(),
    revisionNumber: integer('revision_number').notNull(),
    subject: text('subject').notNull(),
    templateTypeId: uuid('template_type_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_template_revisions_tenant_identity_uk').on(table.tenantId, table.revisionId),
    // the target of the activation's revision foreign key: an activation can only name the Type of its own revision
    unique('communications_template_revisions_type_identity_uk').on(
      table.tenantId,
      table.revisionId,
      table.templateTypeId,
    ),
    unique('communications_template_revisions_number_uk').on(
      table.tenantId,
      table.templateTypeId,
      table.revisionNumber,
    ),
    foreignKey({
      columns: [table.tenantId, table.templateTypeId],
      foreignColumns: [templateTypes.tenantId, templateTypes.templateTypeId],
      name: 'communications_template_revisions_type_fk',
    }).onDelete('restrict'),
    check('communications_template_revisions_number_ck', sql`${table.revisionNumber} > 0`),
    check(
      'communications_template_revisions_placeholders_ck',
      sql`jsonb_typeof(${table.requiredPlaceholders}) = 'array' and jsonb_typeof(${table.optionalPlaceholders}) = 'array' and jsonb_typeof(${table.placeholdersUsed}) = 'array'`,
    ),
    ...tenantRlsPolicies('communications_template_revisions', table.tenantId),
  ],
);

/**
 * One row per activation period of a revision: who, what, when, for which scope and why. Only the closing columns are
 * ever updated, and only once: a database trigger refuses any update of a closed row, so closed history is append-only.
 * The partial unique index keeps at most one open activation per Template Type, and the composite foreign keys tie the
 * activation's Type and scope to its revision's Type.
 */
export const templateActivations = communicationsSchema.table.withRLS(
  'template_activations',
  {
    activatedAt: timestamp('activated_at', { withTimezone: true }).notNull(),
    activatedByPrincipalId: uuid('activated_by_principal_id').notNull(),
    activationId: uuid('activation_id').primaryKey(),
    activationInvocationId: uuid('activation_invocation_id').notNull(),
    activationReason: text('activation_reason').notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endedByPrincipalId: uuid('ended_by_principal_id'),
    endedKind: text('ended_kind').$type<'replaced' | 'deactivated' | 'invalidated-unsafe'>(),
    endInvocationId: uuid('end_invocation_id'),
    endReason: text('end_reason'),
    legalEntityId: uuid('legal_entity_id'),
    revisionId: uuid('revision_id').notNull(),
    scopeKey: text('scope_key').notNull(),
    templateTypeId: uuid('template_type_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenantId, table.revisionId, table.templateTypeId],
      foreignColumns: [templateRevisions.tenantId, templateRevisions.revisionId, templateRevisions.templateTypeId],
      name: 'communications_template_activations_revision_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.templateTypeId, table.scopeKey],
      foreignColumns: [templateTypes.tenantId, templateTypes.templateTypeId, templateTypes.scopeKey],
      name: 'communications_template_activations_type_fk',
    }).onDelete('restrict'),
    check(
      'communications_template_activations_scope_ck',
      sql`(${table.scopeKey} = 'tenant' and ${table.legalEntityId} is null) or (${table.legalEntityId} is not null and ${table.scopeKey} = 'legal-entity:' || ${table.legalEntityId}::text)`,
    ),
    uniqueIndex('communications_template_activations_open_uk')
      .on(table.tenantId, table.templateTypeId)
      .where(sql`${table.endedAt} is null`),
    index('communications_template_activations_revision_idx').on(table.tenantId, table.revisionId),
    check(
      'communications_template_activations_end_ck',
      sql`(${table.endedAt} is null and ${table.endedKind} is null and ${table.endedByPrincipalId} is null and ${table.endReason} is null and ${table.endInvocationId} is null) or (${table.endedAt} is not null and ${table.endedAt} >= ${table.activatedAt} and ${table.endedKind} in ('replaced', 'deactivated', 'invalidated-unsafe') and ${table.endedByPrincipalId} is not null and ${table.endReason} is not null and ${table.endInvocationId} is not null)`,
    ),
    ...tenantRlsPolicies('communications_template_activations', table.tenantId),
  ],
);

/** Append-only unsafe marker: a Current security gate for a revision, never a mutation of an earlier decision. */
export const templateRevisionInvalidations = communicationsSchema.table.withRLS(
  'template_revision_invalidations',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    invalidatedAt: timestamp('invalidated_at', { withTimezone: true }).notNull(),
    invalidatedByPrincipalId: uuid('invalidated_by_principal_id').notNull(),
    invalidationId: uuid('invalidation_id').primaryKey(),
    reason: text('reason').notNull(),
    revisionId: uuid('revision_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_template_revision_invalidations_revision_uk').on(table.tenantId, table.revisionId),
    foreignKey({
      columns: [table.tenantId, table.revisionId],
      foreignColumns: [templateRevisions.tenantId, templateRevisions.revisionId],
      name: 'communications_template_revision_invalidations_revision_fk',
    }).onDelete('restrict'),
    ...tenantRlsPolicies('communications_template_revision_invalidations', table.tenantId),
  ],
);

/**
 * Append-only history of one Tenant's own language mode choice (#1399, L-13): one row per change, never updated or
 * removed. The effective mode is the highest `version_number`; a Tenant without a row has made no own choice, and the
 * platform default (B) applies. A decision pins the version it used, so a later change rewrites no earlier decision.
 */
export const tenantLanguageModeVersions = communicationsSchema.table.withRLS(
  'tenant_language_mode_versions',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    mode: text('mode').$type<'A' | 'B'>().notNull(),
    policyVersionId: uuid('policy_version_id').primaryKey(),
    setAt: timestamp('set_at', { withTimezone: true }).defaultNow().notNull(),
    setByPrincipalId: uuid('set_by_principal_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    versionNumber: integer('version_number').notNull(),
  },
  (table) => [
    unique('communications_language_mode_versions_number_uk').on(table.tenantId, table.versionNumber),
    check('communications_language_mode_versions_mode_ck', sql`${table.mode} in ('A', 'B')`),
    check('communications_language_mode_versions_number_ck', sql`${table.versionNumber} > 0`),
    ...tenantRlsPolicies('communications_language_mode_versions', table.tenantId),
  ],
);

/**
 * Communication Request (#1401): the durable identity of one committed source request. `identity_key` is the business
 * identity (source owner x Tenant/scope x purpose x occurrence/revision, I-02) and the ONLY dedupe key: the Action
 * invocation id is attribution, never identity. `fingerprint` is the hash of the material meaning, so the same identity
 * with another meaning is a conflict instead of an update. `payload` is the request exactly as the source sent it
 * (references and revisions, never an address or a secret) and is what the pre-handoff worker re-checks against.
 */
export const communicationRequests = communicationsSchema.table.withRLS(
  'communication_requests',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    identityKey: text('identity_key').notNull(),
    occurrenceId: text('occurrence_id').notNull(),
    occurrenceRevision: integer('occurrence_revision').notNull(),
    payload: jsonb('payload').$type<StoredJson>().notNull(),
    purpose: text('purpose').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    requestId: uuid('request_id').primaryKey(),
    scopeKey: text('scope_key').notNull(),
    sourceModule: text('source_module').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_requests_tenant_identity_uk').on(table.tenantId, table.requestId),
    unique('communications_requests_identity_key_uk').on(table.tenantId, table.identityKey),
    check('communications_requests_revision_ck', sql`${table.occurrenceRevision} > 0`),
    ...tenantRlsPolicies('communication_requests', table.tenantId),
  ],
);

/** A request that arrived again under an existing identity with another material meaning. Append-only; nothing else changes. */
export const communicationRequestConflicts = communicationsSchema.table.withRLS(
  'communication_request_conflicts',
  {
    actionInvocationId: uuid('action_invocation_id').notNull(),
    conflictId: uuid('conflict_id').primaryKey(),
    detectedAt: timestamp('detected_at', { withTimezone: true }).notNull(),
    fingerprint: text('fingerprint').notNull(),
    requestId: uuid('request_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_request_conflicts_fingerprint_uk').on(table.tenantId, table.requestId, table.fingerprint),
    foreignKey({
      columns: [table.tenantId, table.requestId],
      foreignColumns: [communicationRequests.tenantId, communicationRequests.requestId],
      name: 'communications_request_conflicts_request_fk',
    }).onDelete('restrict'),
    ...tenantRlsPolicies('communication_request_conflicts', table.tenantId),
  ],
);

/**
 * Communication Decision: exactly one per request. It records the approved type revision and the Tenant language
 * mode the decision used, so a later catalog revision or mode change reinterprets nothing (I-05, AC-10). `outcome` is
 * `NO_MESSAGE` (the catalog, the source or an approved rule decided that no concrete message exists) or
 * `MESSAGE_INTENTS` (one or more concrete candidates, each with its own status).
 */
export const communicationDecisions = communicationsSchema.table.withRLS(
  'communication_decisions',
  {
    decidedAt: timestamp('decided_at', { withTimezone: true }).notNull(),
    decisionId: uuid('decision_id').primaryKey(),
    languagePolicy: jsonb('language_policy').$type<StoredJson | null>(),
    noMessageReason: text('no_message_reason'),
    outcome: text('outcome').$type<'MESSAGE_INTENTS' | 'NO_MESSAGE'>().notNull(),
    requestId: uuid('request_id').notNull(),
    requiredness: text('requiredness').$type<'OPTIONAL' | 'REQUIRED' | null>(),
    ruleKey: text('rule_key'),
    tenantId: uuid('tenant_id').notNull(),
    typeId: text('type_id'),
    typeRevision: integer('type_revision'),
    unresolvedSlots: jsonb('unresolved_slots').$type<StoredJson>().notNull(),
  },
  (table) => [
    unique('communications_decisions_tenant_identity_uk').on(table.tenantId, table.decisionId),
    unique('communications_decisions_request_uk').on(table.tenantId, table.requestId),
    foreignKey({
      columns: [table.tenantId, table.requestId],
      foreignColumns: [communicationRequests.tenantId, communicationRequests.requestId],
      name: 'communications_decisions_request_fk',
    }).onDelete('restrict'),
    check('communications_decisions_outcome_ck', sql`${table.outcome} in ('MESSAGE_INTENTS', 'NO_MESSAGE')`),
    check(
      'communications_decisions_shape_ck',
      sql`(${table.outcome} = 'NO_MESSAGE' and ${table.noMessageReason} is not null) or (${table.outcome} = 'MESSAGE_INTENTS' and ${table.noMessageReason} is null and ${table.typeId} is not null and ${table.typeRevision} is not null)`,
    ),
    ...tenantRlsPolicies('communication_decisions', table.tenantId),
  ],
);

/**
 * Message Intent: one concrete message to one original recipient, with everything it was decided under pinned. The row
 * is immutable. The pins are: the original recipient binding (references and evidence, never an address), the
 * endpoint pin (channel, contact reference and revision, owner mask; never the address), the Privacy scope, the
 * actual language, the exact template revision and the Tenant mode with its policy version. `intent_key` is the
 * catalog candidate identity. A repeated or parallel decision lands on this same row.
 */
export const messageIntents = communicationsSchema.table.withRLS(
  'message_intents',
  {
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    decisionId: uuid('decision_id').notNull(),
    endpointPin: jsonb('endpoint_pin').$type<StoredJson | null>(),
    handoffPin: jsonb('handoff_pin').$type<StoredJson>().notNull(),
    intentId: uuid('intent_id').primaryKey(),
    intentKey: text('intent_key').notNull(),
    language: text('language').$type<'cs' | 'en' | null>(),
    languageDecision: jsonb('language_decision').$type<StoredJson | null>(),
    originalBinding: jsonb('original_binding').$type<StoredJson>().notNull(),
    policyRef: jsonb('policy_ref').$type<StoredJson | null>(),
    processingScope: jsonb('processing_scope').$type<StoredJson | null>(),
    purpose: text('purpose').notNull(),
    reason: text('reason'),
    recipientId: text('recipient_id').notNull(),
    recipientModule: text('recipient_module').notNull(),
    recipientRole: text('recipient_role').notNull(),
    recipientType: text('recipient_type').notNull(),
    requestId: uuid('request_id').notNull(),
    slotKey: text('slot_key').notNull(),
    status: text('status').$type<'NOT_SENT' | 'PENDING_HANDOFF' | 'SUPPRESSED'>().notNull(),
    templateRevisionId: uuid('template_revision_id'),
    templateRevisionNumber: integer('template_revision_number'),
    tenantId: uuid('tenant_id').notNull(),
    tenantMode: text('tenant_mode').$type<'A' | 'B' | null>(),
    typeId: text('type_id').notNull(),
    typeRevision: integer('type_revision').notNull(),
  },
  (table) => [
    unique('communications_intents_tenant_identity_uk').on(table.tenantId, table.intentId),
    unique('communications_intents_key_uk').on(table.tenantId, table.intentKey),
    foreignKey({
      columns: [table.tenantId, table.decisionId],
      foreignColumns: [communicationDecisions.tenantId, communicationDecisions.decisionId],
      name: 'communications_intents_decision_fk',
    }).onDelete('restrict'),
    index('communications_intents_request_idx').on(table.tenantId, table.requestId),
    check('communications_intents_status_ck', sql`${table.status} in ('NOT_SENT', 'PENDING_HANDOFF', 'SUPPRESSED')`),
    // a pending intent has everything the last stoppable handoff re-checks: endpoint, Privacy scope, language and revision
    check(
      'communications_intents_pending_pins_ck',
      sql`${table.status} <> 'PENDING_HANDOFF' or (${table.endpointPin} is not null and ${table.processingScope} is not null and ${table.languageDecision} is not null and ${table.language} is not null and ${table.templateRevisionId} is not null and ${table.templateRevisionNumber} is not null and ${table.tenantMode} is not null and ${table.policyRef} is not null)`,
    ),
    check('communications_intents_reason_ck', sql`${table.status} = 'PENDING_HANDOFF' or ${table.reason} is not null`),
    ...tenantRlsPolicies('message_intents', table.tenantId),
  ],
);

/**
 * Delivery Attempt: the fourth identity. In this lane an attempt is only PREPARED by the pre-handoff worker BEFORE the
 * handoff call and finished with the provider evidence after it, so a crash between the two leaves a PREPARED attempt
 * that no later processing may resend without reconciliation (I-09). Written only by the worker's scoped routines;
 * the runtime role can read it. A finished attempt is immutable.
 *
 * `NOT_ATTEMPTED` is NOT a provider outcome: no adapter exists in the deployment, so provably nothing was submitted. It
 * is kept apart from `UNAVAILABLE` (a real provider that could not be used, which does NOT prove it did not accept),
 * and it is the only finished state after which a NEXT attempt number may begin: enabling the owner ports before the
 * Messaging Adapter exists (step 22) therefore never burns the intent's only attempt.
 *
 * `MESSAGE_INVALID` is a certain failure: the Messaging Adapter PROVED that our own message was malformed and the provider was
 * never asked. It is written only from that proof in the handoff contract, never as a worker's guess; no observation can follow it.
 */
export const deliveryAttempts = communicationsSchema.table.withRLS(
  'delivery_attempts',
  {
    attemptId: uuid('attempt_id').primaryKey(),
    attemptNumber: integer('attempt_number').notNull(),
    evidence: jsonb('evidence').$type<StoredJson | null>(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    intentId: uuid('intent_id').notNull(),
    preparedAt: timestamp('prepared_at', { withTimezone: true }).notNull(),
    state: text('state')
      .$type<
        'ACCEPTED' | 'INDETERMINATE' | 'MESSAGE_INVALID' | 'NOT_ATTEMPTED' | 'PREPARED' | 'REJECTED' | 'UNAVAILABLE'
      >()
      .notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_attempts_number_uk').on(table.tenantId, table.intentId, table.attemptNumber),
    // the target of every history foreign key: an observation or a retry link names an attempt AND the intent it belongs to
    unique('communications_attempts_intent_identity_uk').on(table.tenantId, table.intentId, table.attemptId),
    foreignKey({
      columns: [table.tenantId, table.intentId],
      foreignColumns: [messageIntents.tenantId, messageIntents.intentId],
      name: 'communications_attempts_intent_fk',
    }).onDelete('restrict'),
    check('communications_attempts_number_ck', sql`${table.attemptNumber} > 0`),
    check(
      'communications_attempts_state_ck',
      sql`${table.state} in ('ACCEPTED', 'INDETERMINATE', 'MESSAGE_INVALID', 'NOT_ATTEMPTED', 'PREPARED', 'REJECTED', 'UNAVAILABLE')`,
    ),
    ...tenantRlsPolicies('delivery_attempts', table.tenantId),
  ],
);

/**
 * The recorded stop of one intent at its last stoppable handoff, per EVALUATION: every distinct reason, the proven
 * ones first. A stop is a fact, not a verdict on the message forever: recovery after a stop is a later plan (#1403, d21-10).
 *
 * Recoverable by design, without a rewrite: the row is keyed by (intent, `evaluation_seq`), not by the intent alone.
 * This lane records evaluation 1 only, and its worker still treats any stop as final. `proven` (derived from the
 * reasons, never written) separates a PROVEN stop (at least one reason is a proven prohibition: Privacy NOT_ALLOWED,
 * recipient not eligible, source stale, template pin blocked) from an UNPROVEN one (every reason is only the inability to
 * establish a fact: source authority, Privacy or recipient owner outage). d21-10 may supersede an unproven stop ONLY by
 * appending a NEW Current evaluation (`evaluation_seq` + 1); it never edits or removes a row, and a proven stop is never
 * superseded by a retry. The rows stay append-only, so history shows every evaluation that was made.
 */
export const intentHandoffStops = communicationsSchema.table.withRLS(
  'intent_handoff_stops',
  {
    evaluationSeq: integer('evaluation_seq').default(1).notNull(),
    intentId: uuid('intent_id').notNull(),
    proven: boolean('proven')
      .generatedAlwaysAs(sql`jsonb_path_exists("reasons", '$[*] ? (@.proven == true)')`)
      .notNull(),
    reasons: jsonb('reasons').$type<StoredJson>().notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_handoff_stops_evaluation_uk').on(table.tenantId, table.intentId, table.evaluationSeq),
    check('communications_handoff_stops_evaluation_ck', sql`${table.evaluationSeq} > 0`),
    foreignKey({
      columns: [table.tenantId, table.intentId],
      foreignColumns: [messageIntents.tenantId, messageIntents.intentId],
      name: 'communications_handoff_stops_intent_fk',
    }).onDelete('restrict'),
    ...tenantRlsPolicies('intent_handoff_stops', table.tenantId),
  ],
);

/** A safe opaque identity text: no address, URL, token separator, markup or whitespace can be stored in it. */
const SAFE_IDENTITY_PATTERN = sql.raw("'^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'");
/** A closed, upper-case reason code of a link: a vocabulary of the lane that writes it, never free text. */
const REASON_CODE_PATTERN = sql.raw("'^[A-Z][A-Z0-9_]{0,79}$'");
/** An account or environment name of a provider binding, in the published alphabet. */
const ACCOUNT_PART_PATTERN = sql.raw("'^[A-Za-z0-9._-]{1,64}$'");

/**
 * Provider binding of one Delivery Attempt (#1656, #1641): the provider, account, environment, configuration, idempotency
 * key and keyed content digest the message was bound to BEFORE it could be called. Written once, in the transaction that
 * begins the attempt, by `worker_bind_attempt`; another content or provider for the same attempt is refused and never
 * overwrites it. It holds references only: no secret, URL, address or content has a column.
 */
export const deliveryAttemptBindings = communicationsSchema.table.withRLS(
  'delivery_attempt_bindings',
  {
    accountRef: text('account_ref').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    boundAt: timestamp('bound_at', { withTimezone: true }).notNull(),
    configurationRef: text('configuration_ref').notNull(),
    contentDigest: text('content_digest').notNull(),
    digestKeyRef: text('digest_key_ref').notNull(),
    environment: text('environment').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    intentId: uuid('intent_id').notNull(),
    providerKey: text('provider_key').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.attemptId], name: 'communications_attempt_bindings_pk' }),
    foreignKey({
      columns: [table.tenantId, table.intentId, table.attemptId],
      foreignColumns: [deliveryAttempts.tenantId, deliveryAttempts.intentId, deliveryAttempts.attemptId],
      name: 'communications_attempt_bindings_attempt_fk',
    }).onDelete('restrict'),
    check(
      'communications_attempt_bindings_account_ck',
      sql`${table.accountRef} ~ ${ACCOUNT_PART_PATTERN} and ${table.environment} ~ ${ACCOUNT_PART_PATTERN}`,
    ),
    check(
      'communications_attempt_bindings_identity_ck',
      sql`${table.providerKey} ~ ${SAFE_IDENTITY_PATTERN} and ${table.configurationRef} ~ ${SAFE_IDENTITY_PATTERN} and ${table.idempotencyKey} ~ ${SAFE_IDENTITY_PATTERN} and ${table.contentDigest} ~ ${SAFE_IDENTITY_PATTERN} and ${table.digestKeyRef} ~ ${SAFE_IDENTITY_PATTERN}`,
    ),
    ...tenantRlsPolicies('delivery_attempt_bindings', table.tenantId),
  ],
);

/**
 * Call permit of one Delivery Attempt (#1656): the ONE permission to ask the provider. `worker_authorize_call` writes it in
 * its own committed transaction right before the call, only for a bound PREPARED attempt of an intent nothing proves or
 * contradicts, inside the lease of the delivery. A PREPARED attempt without it was never allowed to call; with it the
 * effect is unknown. Neither is a proof that no request was made.
 */
export const deliveryAttemptCalls = communicationsSchema.table.withRLS(
  'delivery_attempt_calls',
  {
    attemptId: uuid('attempt_id').notNull(),
    authorizedAt: timestamp('authorized_at', { withTimezone: true }).notNull(),
    intentId: uuid('intent_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.attemptId], name: 'communications_attempt_calls_pk' }),
    foreignKey({
      columns: [table.tenantId, table.intentId, table.attemptId],
      foreignColumns: [deliveryAttempts.tenantId, deliveryAttempts.intentId, deliveryAttempts.attemptId],
      name: 'communications_attempt_calls_attempt_fk',
    }).onDelete('restrict'),
    ...tenantRlsPolicies('delivery_attempt_calls', table.tenantId),
  ],
);

/**
 * Provider Observation (#1402): one later, external fact about ONE delivery attempt, as step 22 reports or reconciles it.
 * It is the only place where truth that arrives AFTER the attempt's own answer is kept, and it is append-only: a later
 * observation never edits an earlier one and never edits the attempt. The attempt row keeps the submission answer
 * (accepted, rejected, unavailable, indeterminate); an observation can prove acceptance or non-acceptance after an unknown
 * answer, a delivery, or a failure after acceptance, each as its own row with its own time.
 *
 * The identity of an observation is (Tenant, attempt, provider, provider observation key, evidence kind): a repeated callback
 * is the SAME row, never a second effect, and one provider message id may carry an acceptance and, later, a bounce as two
 * observations. The SAME identity with different content (another `observed_at`, provider reference or evidence) is a
 * conflict: the first row stays untouched and the disagreement is kept as a row of `provider_observation_conflicts`.
 * `observed_at` is the provider's own claim and only informational; `recorded_at` and `recorded_seq` are this owner's. The
 * timeline decides the latest fact by (attempt number, `recorded_seq`), never by the provider's clock. Written only by the
 * scoped routine `ingest_provider_observation`, which verifies the Tenant, intent and attempt binding and the provider
 * identity; the runtime role can only read it.
 *
 * `evidence` is a closed, minimal document (kind, basis, failure class): never a provider payload, a recipient address,
 * markup or a secret. The key columns are pattern-checked so they cannot hold an address or a URL either.
 */
export const providerObservations = communicationsSchema.table.withRLS(
  'provider_observations',
  {
    attemptId: uuid('attempt_id').notNull(),
    evidence: jsonb('evidence').$type<StoredJson>().notNull(),
    intentId: uuid('intent_id').notNull(),
    kind: text('kind')
      .$type<'ACCEPTANCE_PROVEN' | 'DELIVERY_FAILED' | 'DELIVERY_PROVEN' | 'NON_ACCEPTANCE_PROVEN'>()
      .notNull(),
    observationId: uuid('observation_id').primaryKey(),
    observationKey: text('observation_key').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    providerKey: text('provider_key').notNull(),
    providerRef: text('provider_ref'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    recordedSeq: bigint('recorded_seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_observations_tenant_identity_uk').on(table.tenantId, table.observationId),
    unique('communications_observations_provider_identity_uk').on(
      table.tenantId,
      table.attemptId,
      table.providerKey,
      table.observationKey,
      table.kind,
    ),
    unique('communications_observations_seq_uk').on(table.recordedSeq),
    foreignKey({
      columns: [table.tenantId, table.intentId, table.attemptId],
      foreignColumns: [deliveryAttempts.tenantId, deliveryAttempts.intentId, deliveryAttempts.attemptId],
      name: 'communications_observations_attempt_fk',
    }).onDelete('restrict'),
    index('communications_observations_intent_idx').on(table.tenantId, table.intentId),
    check(
      'communications_observations_kind_ck',
      sql`${table.kind} in ('ACCEPTANCE_PROVEN', 'DELIVERY_FAILED', 'DELIVERY_PROVEN', 'NON_ACCEPTANCE_PROVEN')`,
    ),
    check(
      'communications_observations_keys_ck',
      sql`${table.observationKey} ~ ${SAFE_IDENTITY_PATTERN} and ${table.providerKey} ~ ${SAFE_IDENTITY_PATTERN} and (${table.providerRef} is null or ${table.providerRef} ~ ${SAFE_IDENTITY_PATTERN})`,
    ),
    // the evidence is closed: only these keys, the kind it states is the row's kind, and the basis fits the kind; a drop cause
    // (HR-35) belongs to a provider drop only
    check(
      'communications_observations_evidence_ck',
      sql`jsonb_typeof(${table.evidence}) = 'object' and (${table.evidence} - array['basis', 'dropCause', 'failureClass', 'kind']) = '{}'::jsonb and ${table.evidence} ->> 'kind' = ${table.kind} and (${table.evidence} ->> 'basis') in ('PROVIDER_EVENT', 'RECONCILIATION') and ((${table.kind} = 'DELIVERY_FAILED') = ((${table.evidence} ->> 'failureClass') is not null)) and (${table.kind} <> 'DELIVERY_FAILED' or (${table.evidence} ->> 'failureClass') in ('BOUNCED_PERMANENT', 'BOUNCED_TRANSIENT', 'DROPPED_BY_PROVIDER')) and (not (${table.evidence} ? 'dropCause') or ((${table.evidence} ->> 'failureClass') = 'DROPPED_BY_PROVIDER' and (${table.evidence} ->> 'dropCause') = 'PROVIDER_SUPPRESSION_LIST'))`,
    ),
    // a delivery claim and a failure after acceptance need a provider event; a proven non-acceptance needs a reconciliation
    check(
      'communications_observations_basis_ck',
      sql`(${table.kind} not in ('DELIVERY_PROVEN', 'DELIVERY_FAILED') or (${table.evidence} ->> 'basis') = 'PROVIDER_EVENT') and (${table.kind} <> 'NON_ACCEPTANCE_PROVEN' or (${table.evidence} ->> 'basis') = 'RECONCILIATION')`,
    ),
    ...tenantRlsPolicies('provider_observations', table.tenantId),
  ],
);

/**
 * Provider Observation Conflict (#1402): the durable, append-only trace of a re-delivery that carried the SAME observation
 * identity (Tenant, attempt, provider, key, kind) with DIFFERENT content. The original observation is never touched and the
 * conflicting delivery is never silently dropped: this row keeps only safe fields (the identity, the claimed `observed_at`
 * and a SHA-256 fingerprint of the conflicting content), never the content itself. An intent with a conflict needs
 * reconciliation until a resolution fact is appended to `provider_observation_conflict_resolutions` (#1403); the history
 * never erases the earlier fact and the conflict row itself is never touched.
 * The same conflicting content delivered again is the same row (`content_fingerprint` is part of the identity).
 * Written only by `ingest_provider_observation`; the runtime role can only read it.
 */
export const providerObservationConflicts = communicationsSchema.table.withRLS(
  'provider_observation_conflicts',
  {
    attemptId: uuid('attempt_id').notNull(),
    conflictId: uuid('conflict_id').primaryKey(),
    contentFingerprint: text('content_fingerprint').notNull(),
    intentId: uuid('intent_id').notNull(),
    kind: text('kind')
      .$type<'ACCEPTANCE_PROVEN' | 'DELIVERY_FAILED' | 'DELIVERY_PROVEN' | 'NON_ACCEPTANCE_PROVEN'>()
      .notNull(),
    observationId: uuid('observation_id').notNull(),
    observationKey: text('observation_key').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    providerKey: text('provider_key').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    recordedSeq: bigint('recorded_seq', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_observation_conflicts_content_uk').on(
      table.tenantId,
      table.observationId,
      table.contentFingerprint,
    ),
    unique('communications_observation_conflicts_seq_uk').on(table.recordedSeq),
    // the target of the resolution foreign key: a resolution names a conflict of the SAME Tenant
    unique('communications_observation_conflicts_identity_uk').on(table.tenantId, table.conflictId),
    foreignKey({
      columns: [table.tenantId, table.intentId, table.attemptId],
      foreignColumns: [deliveryAttempts.tenantId, deliveryAttempts.intentId, deliveryAttempts.attemptId],
      name: 'communications_observation_conflicts_attempt_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.observationId],
      foreignColumns: [providerObservations.tenantId, providerObservations.observationId],
      name: 'communications_observation_conflicts_observation_fk',
    }).onDelete('restrict'),
    index('communications_observation_conflicts_intent_idx').on(table.tenantId, table.intentId),
    check(
      'communications_observation_conflicts_kind_ck',
      sql`${table.kind} in ('ACCEPTANCE_PROVEN', 'DELIVERY_FAILED', 'DELIVERY_PROVEN', 'NON_ACCEPTANCE_PROVEN')`,
    ),
    check(
      'communications_observation_conflicts_keys_ck',
      sql`${table.observationKey} ~ ${SAFE_IDENTITY_PATTERN} and ${table.providerKey} ~ ${SAFE_IDENTITY_PATTERN}`,
    ),
    check('communications_observation_conflicts_fingerprint_ck', sql`${table.contentFingerprint} ~ '^[0-9a-f]{64}$'`),
    ...tenantRlsPolicies('provider_observation_conflicts', table.tenantId),
  ],
);

/**
 * Resolution of a Provider Observation Conflict (#1403, Reconciliation): the append-only fact that a conflict was settled by
 * a LATER reconciliation observation of the SAME attempt. It never edits or removes the conflict or the observation it
 * concerns: both stay in the history, and only the question "does this intent still need reconciliation" changes. One
 * resolution per conflict. Written only by the scoped routine `worker_resolve_observation_conflict`, which checks that the
 * basis is a reconciliation observation of the same attempt that was recorded AFTER the conflict; the runtime role can only
 * read it. `reason_code` is a closed upper-case code of the lane that writes it, never free text.
 */
export const providerObservationConflictResolutions = communicationsSchema.table.withRLS(
  'provider_observation_conflict_resolutions',
  {
    attemptId: uuid('attempt_id').notNull(),
    basisObservationId: uuid('basis_observation_id').notNull(),
    conflictId: uuid('conflict_id').notNull(),
    intentId: uuid('intent_id').notNull(),
    reasonCode: text('reason_code').notNull(),
    resolutionId: uuid('resolution_id').primaryKey(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }).notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_conflict_resolutions_conflict_uk').on(table.tenantId, table.conflictId),
    foreignKey({
      columns: [table.tenantId, table.conflictId],
      foreignColumns: [providerObservationConflicts.tenantId, providerObservationConflicts.conflictId],
      name: 'communications_conflict_resolutions_conflict_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.intentId, table.attemptId],
      foreignColumns: [deliveryAttempts.tenantId, deliveryAttempts.intentId, deliveryAttempts.attemptId],
      name: 'communications_conflict_resolutions_attempt_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.basisObservationId],
      foreignColumns: [providerObservations.tenantId, providerObservations.observationId],
      name: 'communications_conflict_resolutions_basis_fk',
    }).onDelete('restrict'),
    index('communications_conflict_resolutions_intent_idx').on(table.tenantId, table.intentId),
    check('communications_conflict_resolutions_reason_ck', sql`${table.reasonCode} ~ ${REASON_CODE_PATTERN}`),
    ...tenantRlsPolicies('provider_observation_conflict_resolutions', table.tenantId),
  ],
);

/**
 * Recovery Evaluation (#1403): the append-only record of ONE evaluation of whether an intent that already has a delivery
 * attempt may be continued, when that evaluation did NOT lead to another attempt. It is keyed per (intent, evaluation) like
 * `intent_handoff_stops`, so a later Current evaluation is appended and never edits an earlier one.
 *
 * - `HALTED`: automatic action was not performed and the reason is a closed code (no approved recovery rule, a rule's own
 *   limit reached, acceptance already proven, reconciliation required, contradictory evidence). It proves nothing against
 *   the message and is evaluated again whenever the facts change; `reasons` is empty.
 * - `STOPPED`: a Current gate or a proven fact stopped the continuation, with every distinct reason (`reasons`, the same
 *   shape as a handoff stop). `proven` (derived, never written) separates a proven stop, which is final (a later
 *   evaluation never supersedes it), from an unproven one (an owner outage), which a later evaluation supersedes.
 *
 * The attempt that was the latest one when the evaluation was made is `basis_attempt_id`. Nothing here ever changes an
 * attempt, an observation or the original handoff. Written only by `worker_record_recovery_evaluation`.
 */
export const intentRecoveryEvaluations = communicationsSchema.table.withRLS(
  'intent_recovery_evaluations',
  {
    basisAttemptId: uuid('basis_attempt_id').notNull(),
    code: text('code').notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull(),
    evaluationSeq: integer('evaluation_seq').notNull(),
    intentId: uuid('intent_id').notNull(),
    outcome: text('outcome').$type<'HALTED' | 'STOPPED'>().notNull(),
    proven: boolean('proven')
      .generatedAlwaysAs(sql`jsonb_path_exists("reasons", '$[*] ? (@.proven == true)')`)
      .notNull(),
    reasons: jsonb('reasons').$type<StoredJson>().notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_recovery_evaluations_seq_uk').on(table.tenantId, table.intentId, table.evaluationSeq),
    foreignKey({
      columns: [table.tenantId, table.intentId, table.basisAttemptId],
      foreignColumns: [deliveryAttempts.tenantId, deliveryAttempts.intentId, deliveryAttempts.attemptId],
      name: 'communications_recovery_evaluations_attempt_fk',
    }).onDelete('restrict'),
    check('communications_recovery_evaluations_seq_ck', sql`${table.evaluationSeq} > 0`),
    check('communications_recovery_evaluations_outcome_ck', sql`${table.outcome} in ('HALTED', 'STOPPED')`),
    check('communications_recovery_evaluations_code_ck', sql`${table.code} ~ ${REASON_CODE_PATTERN}`),
    // a halt carries no stop reason; a stop carries at least one
    check(
      'communications_recovery_evaluations_shape_ck',
      sql`jsonb_typeof(${table.reasons}) = 'array' and ((${table.outcome} = 'HALTED' and jsonb_array_length(${table.reasons}) = 0) or (${table.outcome} = 'STOPPED' and jsonb_array_length(${table.reasons}) > 0))`,
    ),
    ...tenantRlsPolicies('intent_recovery_evaluations', table.tenantId),
  ],
);

/**
 * The document pin of one Message Intent (#1409, ACC-09): one row per document of the message, written ONCE by the pre-handoff
 * step when the document OWNER first resolved the named document to its exact Core Media Asset (and its one logical V1) and
 * approved the disclosure. The row is append-only, so history never silently repoints and a Technical Retry hands off the SAME
 * pinned Asset, never the one the owner would resolve to today (new bytes are a new Asset and a new request). It is a reference
 * and a form only: no byte, URL, file name or permission. Written only by `worker_pin_document`; the first writer wins.
 */
export const intentDocumentPins = communicationsSchema.table.withRLS(
  'intent_document_pins',
  {
    assetId: text('asset_id').notNull(),
    assetModule: text('asset_module').notNull(),
    assetType: text('asset_type').notNull(),
    classification: text('classification').notNull(),
    documentId: text('document_id').notNull(),
    documentModule: text('document_module').notNull(),
    documentType: text('document_type').notNull(),
    form: text('form').$type<'ATTACHMENT' | 'LINK'>().notNull(),
    intentId: uuid('intent_id').notNull(),
    pinnedAt: timestamp('pinned_at', { withTimezone: true }).notNull(),
    position: integer('position').notNull(),
    revision: integer('revision').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.intentId, table.position], name: 'communications_document_pins_pk' }),
    foreignKey({
      columns: [table.tenantId, table.intentId],
      foreignColumns: [messageIntents.tenantId, messageIntents.intentId],
      name: 'communications_document_pins_intent_fk',
    }).onDelete('restrict'),
    check('communications_document_pins_position_ck', sql`${table.position} between 0 and 9`),
    check('communications_document_pins_form_ck', sql`${table.form} in ('ATTACHMENT', 'LINK')`),
    // a pin names a Core Media Asset and its one logical V1: another module, resource type or revision is not representable
    check(
      'communications_document_pins_asset_ck',
      sql`${table.assetModule} = 'core.media' and ${table.assetType} = 'core.media.asset' and ${table.revision} = 1`,
    ),
    ...tenantRlsPolicies('intent_document_pins', table.tenantId),
  ],
);

/**
 * Technical Retry link (#1402, H-09): a LATER attempt of the SAME intent follows an earlier one. An attempt carries no
 * recipient, language or template column, so a retry cannot change any pin: they live on the immutable intent. The link
 * records only why the earlier attempt no longer blocks the next (`basis_kind`) and a safe reason code: nothing was submitted
 * (`PRIOR_NOT_ATTEMPTED`, which includes an unusable deployment configuration where no request was made), the provider
 * provably refused it (`PRIOR_REJECTED`), or a reconciliation proved non-acceptance of an unknown effect
 * (`RECONCILED_NON_ACCEPTANCE`, which names the observation in `basis_observation_id`). An accepted, unavailable or
 * indeterminate attempt has no basis without such a reconciliation.
 *
 * Structure only: whether a retry is allowed is the recovery lane's (d21-10, #1403). Written only by the scoped routine
 * `worker_link_retry_attempt`, which checks the intent, the order and that the earlier attempt is finished.
 */
export const attemptRetryLinks = communicationsSchema.table.withRLS(
  'attempt_retry_links',
  {
    attemptId: uuid('attempt_id').primaryKey(),
    basisKind: text('basis_kind')
      .$type<'PRIOR_NOT_ATTEMPTED' | 'PRIOR_REJECTED' | 'RECONCILED_NON_ACCEPTANCE'>()
      .notNull(),
    basisObservationId: uuid('basis_observation_id'),
    intentId: uuid('intent_id').notNull(),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull(),
    previousAttemptId: uuid('previous_attempt_id').notNull(),
    reasonCode: text('reason_code').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.tenantId, table.intentId, table.attemptId],
      foreignColumns: [deliveryAttempts.tenantId, deliveryAttempts.intentId, deliveryAttempts.attemptId],
      name: 'communications_retry_links_attempt_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.intentId, table.previousAttemptId],
      foreignColumns: [deliveryAttempts.tenantId, deliveryAttempts.intentId, deliveryAttempts.attemptId],
      name: 'communications_retry_links_previous_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.basisObservationId],
      foreignColumns: [providerObservations.tenantId, providerObservations.observationId],
      name: 'communications_retry_links_basis_fk',
    }).onDelete('restrict'),
    index('communications_retry_links_previous_idx').on(table.tenantId, table.previousAttemptId),
    check('communications_retry_links_distinct_ck', sql`${table.attemptId} <> ${table.previousAttemptId}`),
    check('communications_retry_links_reason_ck', sql`${table.reasonCode} ~ ${REASON_CODE_PATTERN}`),
    check(
      'communications_retry_links_basis_ck',
      sql`(${table.basisKind} in ('PRIOR_NOT_ATTEMPTED', 'PRIOR_REJECTED') and ${table.basisObservationId} is null) or (${table.basisKind} = 'RECONCILED_NON_ACCEPTANCE' and ${table.basisObservationId} is not null)`,
    ),
    ...tenantRlsPolicies('attempt_retry_links', table.tenantId),
  ],
);

/**
 * Explicit Resend link (#1402, H-09): a NEW Message Intent, decided by a NEW Communication Request of the source owner,
 * linked to the original intent with a safe reason code. The row is readable both ways: `resend_intent_id` is unique, so a
 * resend names exactly one original, and an index on `original_intent_id` lists every resend of an original. Never an
 * implicit "resend succeeded": the resend has its own attempts and observations.
 *
 * Structure only (d21-10 decides when a resend is approved). A trigger refuses a resend that is not strictly newer than its
 * original, one inside the original's own request, an intent that is its own ancestor (the cycle check is serialized per
 * Tenant by an advisory lock, so two opposite inserts cannot both pass), and any update or delete. The reason is from a closed
 * list. Whether the recipient or slot must match the original is a product question this lane does not decide.
 */
export const intentResendLinks = communicationsSchema.table.withRLS(
  'intent_resend_links',
  {
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull(),
    originalIntentId: uuid('original_intent_id').notNull(),
    reasonCode: text('reason_code').notNull(),
    resendIntentId: uuid('resend_intent_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    unique('communications_resend_links_resend_uk').on(table.tenantId, table.resendIntentId),
    foreignKey({
      columns: [table.tenantId, table.originalIntentId],
      foreignColumns: [messageIntents.tenantId, messageIntents.intentId],
      name: 'communications_resend_links_original_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.tenantId, table.resendIntentId],
      foreignColumns: [messageIntents.tenantId, messageIntents.intentId],
      name: 'communications_resend_links_resend_fk',
    }).onDelete('restrict'),
    index('communications_resend_links_original_idx').on(table.tenantId, table.originalIntentId),
    check('communications_resend_links_distinct_ck', sql`${table.originalIntentId} <> ${table.resendIntentId}`),
    // a closed list, the business reasons of the published request contract (#1403); a new one is a forward migration
    check(
      'communications_resend_links_reason_ck',
      sql`${table.reasonCode} in ('PRIOR_DELIVERY_FAILED', 'RECIPIENT_NOT_RECEIVED', 'RECIPIENT_REQUESTED_COPY', 'SOURCE_APPROVED_RESEND')`,
    ),
    ...tenantRlsPolicies('intent_resend_links', table.tenantId),
  ],
);

/**
 * The owner's record that Privacy handed over ONE measure (#1410): one row per Privacy idempotency key, written ONCE by
 * `worker_record_privacy_measure_handoff` and never changed. It holds only Privacy's opaque identities (measure, task,
 * source decision and its revision, the idempotency key), the handoff fingerprint and the digest of the exact owner scope
 * the handoff carried, the Communications record links the measure targets, the Action
 * invocation that delivered it (a correlation id) and a system write time. No subject, lookup, address, actor or free text
 * is stored: the exact scope is held only as a digest.
 */
export const privacyMeasureHandoffs = communicationsSchema.table.withRLS(
  'privacy_measure_handoffs',
  {
    handoffFingerprint: text('handoff_fingerprint').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    measureId: text('measure_id').notNull(),
    originatorInvocationId: uuid('originator_invocation_id').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    scopeDigest: text('scope_digest').notNull(),
    sourceDecisionRef: text('source_decision_ref').notNull(),
    sourceDecisionRevision: integer('source_decision_revision').notNull(),
    targetContentRefs: jsonb('target_content_refs').$type<string[]>().notNull(),
    taskId: text('task_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.idempotencyKey], name: 'communications_privacy_handoffs_pk' }),
    check(
      'communications_privacy_handoffs_identity_ck',
      sql`btrim(${table.idempotencyKey}) <> '' and btrim(${table.measureId}) <> '' and btrim(${table.taskId}) <> '' and btrim(${table.sourceDecisionRef}) <> ''`,
    ),
    check('communications_privacy_handoffs_revision_ck', sql`${table.sourceDecisionRevision} >= 1`),
    check('communications_privacy_handoffs_fingerprint_ck', sql`${table.handoffFingerprint} ~ '^[0-9a-f]{64}$'`),
    check('communications_privacy_handoffs_scope_ck', sql`${table.scopeDigest} ~ '^[0-9a-f]{64}$'`),
    // the records the measure targets: a non-empty array of reference strings, never an object, a number or free text
    check(
      'communications_privacy_handoffs_targets_ck',
      sql`jsonb_typeof(${table.targetContentRefs}) = 'array' and jsonb_array_length(${table.targetContentRefs}) > 0 and not jsonb_path_exists(${table.targetContentRefs}, '$[*] ? (@.type() != "string" || @ == "")')`,
    ),
    ...tenantRlsPolicies('privacy_measure_handoffs', table.tenantId),
  ],
);

/**
 * A human-confirmed evidence record about the execution of a Privacy measure (#1410). This table only RECORDS evidence;
 * nothing here executes anything. Each row belongs to the handoff of its idempotency key, carries the phase and one closed
 * result per target content ref, the digest of the scope the evidence is about and the Action invocation of the authorized
 * human who confirmed it. The human's identity stays in Core's audit and is never copied here. Written only by
 * `record_privacy_execution_evidence` and never changed.
 */
export const privacyExecutionEvidence = communicationsSchema.table.withRLS(
  'privacy_execution_evidence',
  {
    confirmationInvocationId: uuid('confirmation_invocation_id').notNull(),
    evidenceRef: text('evidence_ref').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    phase: text('phase').$type<'COMPLETED' | 'IN_PROGRESS' | 'RECEIVED'>().notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    results: jsonb('results')
      .$type<
        {
          contentRef: string;
          reconcilesEvidenceRef?: string;
          result:
            | 'ANONYMIZED'
            | 'FAILED_AFTER_POSSIBLE_MUTATION'
            | 'FAILED_BEFORE_ANY_MUTATION'
            | 'NOT_EXECUTED'
            | 'RECTIFIED'
            | 'REMOVED'
            | 'RESTRICTED';
        }[]
      >()
      .notNull(),
    scopeDigest: text('scope_digest').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.evidenceRef], name: 'communications_privacy_evidence_pk' }),
    foreignKey({
      columns: [table.tenantId, table.idempotencyKey],
      foreignColumns: [privacyMeasureHandoffs.tenantId, privacyMeasureHandoffs.idempotencyKey],
      name: 'communications_privacy_evidence_handoff_fk',
    }).onDelete('restrict'),
    index('communications_privacy_evidence_handoff_idx').on(table.tenantId, table.idempotencyKey),
    check('communications_privacy_evidence_identity_ck', sql`btrim(${table.evidenceRef}) <> ''`),
    check('communications_privacy_evidence_phase_ck', sql`${table.phase} in ('RECEIVED', 'IN_PROGRESS', 'COMPLETED')`),
    check('communications_privacy_evidence_scope_ck', sql`${table.scopeDigest} ~ '^[0-9a-f]{64}$'`),
    // a result is one closed value per content ref and, optionally, the earlier evidence it reconciles; the phase RECEIVED has no result yet
    check(
      'communications_privacy_evidence_results_ck',
      sql`jsonb_typeof(${table.results}) = 'array' and (${table.phase} <> 'RECEIVED' or jsonb_array_length(${table.results}) = 0) and not jsonb_path_exists(${table.results}, '$[*] ? (@.type() != "object" || !exists(@.contentRef ? (@.type() == "string" && @ != "")) || !exists(@.result ? (@ == "ANONYMIZED" || @ == "FAILED_AFTER_POSSIBLE_MUTATION" || @ == "FAILED_BEFORE_ANY_MUTATION" || @ == "NOT_EXECUTED" || @ == "RECTIFIED" || @ == "REMOVED" || @ == "RESTRICTED")) || exists(@.keyvalue() ? (@.key != "contentRef" && @.key != "reconcilesEvidenceRef" && @.key != "result")) || exists(@.reconcilesEvidenceRef ? (@.type() != "string" || @ == "")))')`,
    ),
    ...tenantRlsPolicies('privacy_execution_evidence', table.tenantId),
  ],
);

/** Every owner table, so the verifier and the schema contract test reach each one through its typed reference. */
export const COMMUNICATIONS_TABLES = [
  gatewayAssertionRedemptions,
  templateTypes,
  templateRevisions,
  templateActivations,
  templateRevisionInvalidations,
  tenantLanguageModeVersions,
  communicationRequests,
  communicationRequestConflicts,
  communicationDecisions,
  messageIntents,
  deliveryAttempts,
  deliveryAttemptBindings,
  deliveryAttemptCalls,
  intentHandoffStops,
  providerObservations,
  providerObservationConflicts,
  providerObservationConflictResolutions,
  intentRecoveryEvaluations,
  intentDocumentPins,
  attemptRetryLinks,
  intentResendLinks,
  privacyMeasureHandoffs,
  privacyExecutionEvidence,
] as const;

export const COMMUNICATIONS_TABLE_INVENTORY = [
  'gateway_assertion_redemptions',
  'template_types',
  'template_revisions',
  'template_activations',
  'template_revision_invalidations',
  'tenant_language_mode_versions',
  'communication_requests',
  'communication_request_conflicts',
  'communication_decisions',
  'message_intents',
  'delivery_attempts',
  'delivery_attempt_bindings',
  'delivery_attempt_calls',
  'intent_handoff_stops',
  'provider_observations',
  'provider_observation_conflicts',
  'provider_observation_conflict_resolutions',
  'intent_recovery_evaluations',
  'intent_document_pins',
  'attempt_retry_links',
  'intent_resend_links',
  'privacy_measure_handoffs',
  'privacy_execution_evidence',
] as const;

/** Relational Queries v2 entry point for this owner. */
export const communicationsRelations = defineRelations({
  attemptRetryLinks,
  communicationDecisions,
  communicationRequestConflicts,
  communicationRequests,
  deliveryAttemptBindings,
  deliveryAttemptCalls,
  deliveryAttempts,
  gatewayAssertionRedemptions,
  intentDocumentPins,
  intentHandoffStops,
  intentRecoveryEvaluations,
  intentResendLinks,
  messageIntents,
  privacyExecutionEvidence,
  privacyMeasureHandoffs,
  providerObservationConflictResolutions,
  providerObservationConflicts,
  providerObservations,
  templateActivations,
  templateRevisionInvalidations,
  templateRevisions,
  templateTypes,
  tenantLanguageModeVersions,
});
