import { tenantLegalEntityRlsPolicies } from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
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
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const PRIVACY_SCHEMA_NAME = 'privacy';

export const PRIVACY_TABLE_INVENTORY = [
  'anti_resurrection_protections',
  'applicability_decisions',
  'applicability_policies',
  'consent_decisions',
  'consent_scope_bindings',
  'demo_source_processing_policies',
  'disposition_decisions',
  'dsr_cases',
  'dsr_deadlines',
  'dsr_delivery_access',
  'dsr_delivery_evidence',
  'dsr_owner_tasks',
  'dsr_resolver_assignments',
  'dsr_responses',
  'dsr_substantive_decisions',
  'dsr_verifications',
  'eligibility_evidence',
  'external_obligations',
  'gateway_assertion_redemptions',
  'legal_basis_assignments',
  'legal_holds',
  'notice_acknowledgements',
  'notice_provisions',
  'notice_versions',
  'owner_contributions',
  'owner_execution_outcomes',
  'pre_verification_bindings',
  'privacy_measure_dispatches',
  'privacy_representations',
  'privacy_subjects',
  'processing_activities',
  'processing_activity_lifecycle_events',
  'processing_interventions',
  'processing_purposes',
  'purpose_versions',
  'responsibility_assignments',
  'retention_evaluation_work',
  'retention_exceptions',
  'retention_rules',
  'source_processing_admissions',
  'source_processing_authorizations',
  'temporary_dsr_exports',
] as const;

export const privacySchema = pgSchema(PRIVACY_SCHEMA_NAME);
/** Pre-tenant ingress replay evidence. This stores no token, identity or business payload. */
export const PRIVACY_INGRESS_TABLE_INVENTORY = ['gateway_assertion_redemptions'] as const;
/**
 * Governed tables of the Tenant scope whose Legal Entity is OPTIONAL and exact (#1406 D.8): a row of no Legal Entity
 * belongs to a Tenant-wide realm and is visible only to a Tenant-wide operation. Every other governed table requires one.
 */
export const PRIVACY_TENANT_SCOPED_TABLE_INVENTORY = ['pre_verification_bindings'] as const;
export const gatewayAssertionRedemptions = privacySchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: uuid('jti').notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_gateway_redemptions_identity_uk').on(table.issuer, table.audience, table.jti),
    index('privacy_gateway_redemptions_expiry_idx').on(table.expiresAt),
    check('privacy_gateway_redemptions_audience_ck', sql`${table.audience} = 'privacy'`),
  ],
);

const recordedAt = () => timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull();
const scopeColumns = () => ({
  legalEntityId: uuid('legal_entity_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
});

/** Administrator-owned synthetic-test source policy. Runtime owners may read, never grant or change it. */
export const demoSourceProcessingPolicies = privacySchema.table.withRLS(
  'demo_source_processing_policies',
  {
    ...scopeColumns(),
    policyId: text('policy_id').notNull(),
    policyRecord: jsonb('policy_record').notNull(),
    recordedAt: recordedAt(),
    recordedBy: text('recorded_by')
      .default(sql`current_user`)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.policyId] }),
    pgPolicy('privacy_demo_source_processing_policies_select', {
      for: 'select',
      to: 'ontos_runtime',
      using: sql`${table.tenantId}=nullif(current_setting('ontos.tenant_id',true),'')::uuid
        and ${table.legalEntityId}=nullif(current_setting('ontos.legal_entity_id',true),'')::uuid`,
    }),
  ],
);

export const privacySubjects = privacySchema.table.withRLS(
  'privacy_subjects',
  {
    privacySubjectId: uuid('privacy_subject_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    createdAt: recordedAt(),
    sourceIdentityKey: text('source_identity_key'),
    subjectKind: text('subject_kind').notNull(),
    subjectRecord: jsonb('subject_record').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_subjects_scope_id_uk').on(table.tenantId, table.legalEntityId, table.privacySubjectId),
    index('privacy_subjects_scope_kind_idx').on(table.tenantId, table.legalEntityId, table.subjectKind),
    index('privacy_subjects_reconciled_source_idx')
      .on(
        table.tenantId,
        table.legalEntityId,
        sql`(${table.subjectRecord}->'subject'->'sourceAdmission'->'sourceSubjectRef'->>'resourceId')`,
      )
      .where(sql`${table.subjectKind} = 'DATA_SUBJECT'`),
    index('privacy_subjects_party_idx')
      .on(table.tenantId, table.legalEntityId, sql`(${table.subjectRecord}->'subject'->'partyRef'->>'resourceId')`)
      .where(sql`${table.subjectKind} = 'DATA_SUBJECT'`),
    unique('privacy_subjects_source_identity_uk').on(table.tenantId, table.legalEntityId, table.sourceIdentityKey),
    check('privacy_subjects_kind_ck', sql`${table.subjectKind} in ('DATA_SUBJECT', 'ANONYMOUS', 'SOURCE_ASSERTED')`),
    check(
      'privacy_subjects_source_identity_ck',
      sql`(${table.subjectKind} = 'SOURCE_ASSERTED') = (${table.sourceIdentityKey} is not null)`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_subjects_scope', table.tenantId, table.legalEntityId),
  ],
);

/**
 * Exact Tenant scope with an OPTIONAL Legal Entity: a row of no Legal Entity is visible only to a Tenant-wide operation,
 * and a row of one Legal Entity only to an operation of that Legal Entity. Nothing widens across the two.
 */
const exactOptionalLegalEntityRlsPolicies = (
  prefix: string,
  tenantColumn: AnyPgColumn,
  legalEntityColumn: AnyPgColumn,
) => {
  const predicate = sql`${tenantColumn} = nullif(current_setting('ontos.tenant_id', true), '')::uuid and ${legalEntityColumn} is not distinct from nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`;
  return [
    pgPolicy(`${prefix}_select`, { for: 'select', to: 'ontos_runtime', using: predicate }),
    pgPolicy(`${prefix}_insert`, { for: 'insert', to: 'ontos_runtime', withCheck: predicate }),
    pgPolicy(`${prefix}_update`, { for: 'update', to: 'ontos_runtime', using: predicate, withCheck: predicate }),
    pgPolicy(`${prefix}_delete`, { for: 'delete', to: 'ontos_runtime', using: predicate }),
  ] as const;
};

/**
 * Privacy subjects a source owner bound BEFORE it verified the person's address (#1406 D.8). One row per source account
 * of a Tenant; it stores the source owner's own account reference and Privacy facts only, never an address or a secret.
 */
export const preVerificationBindings = privacySchema.table.withRLS(
  'pre_verification_bindings',
  {
    bindingId: uuid('binding_id').primaryKey(),
    bindingRecord: jsonb('binding_record').notNull(),
    createdAt: recordedAt(),
    legalEntityId: uuid('legal_entity_id'),
    revision: integer('revision').notNull(),
    sourceSubjectKey: text('source_subject_key').notNull(),
    status: text('status').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_pre_verification_bindings_scope_id_uk').on(table.tenantId, table.bindingId),
    unique('privacy_pre_verification_bindings_source_uk').on(table.tenantId, table.sourceSubjectKey),
    check('privacy_pre_verification_bindings_status_ck', sql`${table.status} in ('ACTIVE', 'WITHDRAWN')`),
    check('privacy_pre_verification_bindings_revision_ck', sql`${table.revision} >= 1`),
    ...exactOptionalLegalEntityRlsPolicies(
      'privacy_pre_verification_bindings_scope',
      table.tenantId,
      table.legalEntityId,
    ),
  ],
);

export const processingPurposes = privacySchema.table.withRLS(
  'processing_purposes',
  {
    processingPurposeId: uuid('processing_purpose_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    businessCode: text('business_code').notNull(),
    createdAt: recordedAt(),
    governanceOwnerId: uuid('governance_owner_id').notNull(),
    lifecycle: text('lifecycle').default('ACTIVE').notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_processing_purposes_scope_id_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.processingPurposeId,
    ),
    unique('privacy_processing_purposes_scope_code_uk').on(table.tenantId, table.legalEntityId, table.businessCode),
    check('privacy_processing_purposes_code_ck', sql`${table.businessCode} ~ '^[A-Z][A-Z0-9_]{0,63}$'`),
    check('privacy_processing_purposes_lifecycle_ck', sql`${table.lifecycle} in ('ACTIVE', 'RETIRED')`),
    ...tenantLegalEntityRlsPolicies('privacy_processing_purposes_scope', table.tenantId, table.legalEntityId),
  ],
);

export const purposeVersions = privacySchema.table.withRLS(
  'purpose_versions',
  {
    purposeVersionId: uuid('purpose_version_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    materialChangeAssessment: jsonb('material_change_assessment'),
    materialScope: jsonb('material_scope'),
    meaning: text('meaning').notNull(),
    processingPurposeId: uuid('processing_purpose_id').notNull(),
    recordedAt: recordedAt(),
    requiredConsentDimensions: jsonb('required_consent_dimensions').$type<readonly string[]>().default([]).notNull(),
    versionNumber: integer('version_number').notNull(),
  },
  (table) => [
    unique('privacy_purpose_versions_scope_id_uk').on(table.tenantId, table.legalEntityId, table.purposeVersionId),
    unique('privacy_purpose_versions_number_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.processingPurposeId,
      table.versionNumber,
    ),
    unique('privacy_purpose_versions_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.processingPurposeId],
      foreignColumns: [
        processingPurposes.tenantId,
        processingPurposes.legalEntityId,
        processingPurposes.processingPurposeId,
      ],
      name: 'privacy_purpose_versions_purpose_fk',
    }),
    index('privacy_purpose_versions_history_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.processingPurposeId,
      table.versionNumber,
    ),
    check('privacy_purpose_versions_number_ck', sql`${table.versionNumber} > 0`),
    check(
      'privacy_purpose_versions_period_ck',
      sql`${table.effectiveTo} is null or ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_purpose_versions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const processingActivities = privacySchema.table.withRLS(
  'processing_activities',
  {
    processingActivityId: text('processing_activity_id').primaryKey(),
    ...scopeColumns(),
    activityRecord: jsonb('activity_record').notNull(),
    createdAt: recordedAt(),
    currentLifecycle: text('current_lifecycle').default('PROPOSED').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_processing_activities_scope_id_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.processingActivityId,
    ),
    index('privacy_processing_activities_lifecycle_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.currentLifecycle,
    ),
    check(
      'privacy_processing_activities_lifecycle_ck',
      sql`${table.currentLifecycle} in ('PROPOSED', 'EFFECTIVE', 'SUSPENDED', 'ENDED')`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_processing_activities_scope', table.tenantId, table.legalEntityId),
  ],
);

export const processingActivityLifecycleEvents = privacySchema.table.withRLS(
  'processing_activity_lifecycle_events',
  {
    lifecycleEventId: uuid('lifecycle_event_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    eventRecord: jsonb('event_record').notNull(),
    fromLifecycle: text('from_lifecycle'),
    processingActivityId: text('processing_activity_id').notNull(),
    recordedAt: recordedAt(),
    toLifecycle: text('to_lifecycle').notNull(),
  },
  (table) => [
    unique('privacy_activity_lifecycle_scope_id_uk').on(table.tenantId, table.legalEntityId, table.lifecycleEventId),
    unique('privacy_activity_lifecycle_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.processingActivityId],
      foreignColumns: [
        processingActivities.tenantId,
        processingActivities.legalEntityId,
        processingActivities.processingActivityId,
      ],
      name: 'privacy_activity_lifecycle_activity_fk',
    }),
    index('privacy_activity_lifecycle_history_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.processingActivityId,
      table.recordedAt,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_activity_lifecycle_scope', table.tenantId, table.legalEntityId),
  ],
);

export const responsibilityAssignments = privacySchema.table.withRLS(
  'responsibility_assignments',
  {
    assignmentRef: text('assignment_ref').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    assignmentRecord: jsonb('assignment_record').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    recordedAt: recordedAt(),
    role: text('role').notNull(),
    scopeRef: text('scope_ref').notNull(),
  },
  (table) => [
    unique('privacy_responsibility_assignments_scope_id_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.assignmentRef,
    ),
    unique('privacy_responsibility_assignments_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    index('privacy_responsibility_assignments_current_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.scopeRef,
      table.role,
      table.effectiveFrom,
      table.effectiveTo,
    ),
    check('privacy_responsibility_assignments_role_ck', sql`${table.role} in ('CONTROLLER', 'PROCESSOR', 'RECIPIENT')`),
    check(
      'privacy_responsibility_assignments_period_ck',
      sql`${table.effectiveTo} is null or ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_responsibility_assignments_scope', table.tenantId, table.legalEntityId),
  ],
);

export const applicabilityDecisions = privacySchema.table.withRLS(
  'applicability_decisions',
  {
    decisionId: text('decision_id').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    decisionRecord: jsonb('decision_record').notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull(),
    operation: text('operation').notNull(),
    outcome: text('outcome').notNull(),
    processingScopeRef: text('processing_scope_ref').notNull(),
    recordedAt: recordedAt(),
  },
  (table) => [
    unique('privacy_applicability_decisions_scope_id_uk').on(table.tenantId, table.legalEntityId, table.decisionId),
    unique('privacy_applicability_decisions_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    index('privacy_applicability_decisions_scope_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.processingScopeRef,
      table.operation,
      table.evaluatedAt,
    ),
    check(
      'privacy_applicability_decisions_outcome_ck',
      sql`${table.outcome} in ('APPLICABLE', 'UNRESOLVED', 'CONFLICT')`,
    ),
    check(
      'privacy_applicability_decisions_operation_ck',
      sql`char_length(btrim(${table.operation})) between 1 and 500`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_applicability_decisions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const legalBasisAssignments = privacySchema.table.withRLS(
  'legal_basis_assignments',
  {
    assignmentRef: text('assignment_ref').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    assignmentRecord: jsonb('assignment_record').notNull(),
    decision: text('decision').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    processingScopeRef: text('processing_scope_ref').notNull(),
    recordedAt: recordedAt(),
  },
  (table) => [
    unique('privacy_legal_basis_assignments_scope_id_uk').on(table.tenantId, table.legalEntityId, table.assignmentRef),
    unique('privacy_legal_basis_assignments_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    index('privacy_legal_basis_assignments_current_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.processingScopeRef,
      table.effectiveFrom,
      table.effectiveTo,
    ),
    check('privacy_legal_basis_assignments_decision_ck', sql`${table.decision} in ('APPROVED', 'REJECTED')`),
    check(
      'privacy_legal_basis_assignments_period_ck',
      sql`${table.effectiveTo} is null or ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_legal_basis_assignments_scope', table.tenantId, table.legalEntityId),
  ],
);

export const noticeVersions = privacySchema.table.withRLS(
  'notice_versions',
  {
    noticeVersionId: uuid('notice_version_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    contentIdentity: text('content_identity').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    language: text('language').notNull(),
    noticeId: uuid('notice_id').notNull(),
    noticeRecord: jsonb('notice_record').notNull(),
    recordedAt: recordedAt(),
    versionNumber: integer('version_number').notNull(),
  },
  (table) => [
    unique('privacy_notice_versions_scope_id_uk').on(table.tenantId, table.legalEntityId, table.noticeVersionId),
    unique('privacy_notice_versions_number_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.noticeId,
      table.versionNumber,
    ),
    index('privacy_notice_versions_selection_idx').on(table.tenantId, table.legalEntityId, table.language),
    ...tenantLegalEntityRlsPolicies('privacy_notice_versions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const noticeAcknowledgements = privacySchema.table.withRLS(
  'notice_acknowledgements',
  {
    acknowledgementId: uuid('acknowledgement_id').primaryKey(),
    ...scopeColumns(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }).notNull(),
    acknowledgementRecord: jsonb('acknowledgement_record').notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    actorPrincipalId: uuid('actor_principal_id').notNull(),
    authBindingId: uuid('auth_binding_id').notNull(),
    noticeVersionId: uuid('notice_version_id').notNull(),
    presentationId: uuid('presentation_id').notNull(),
    privacySubjectId: uuid('privacy_subject_id').notNull(),
    recordedAt: recordedAt(),
    retailProfileId: text('retail_profile_id').notNull(),
    servedAt: timestamp('served_at', { withTimezone: true }).notNull(),
    sessionContextDigest: text('session_context_digest').notNull(),
  },
  (table) => [
    unique('privacy_notice_ack_scope_id_uk').on(table.tenantId, table.legalEntityId, table.acknowledgementId),
    unique('privacy_notice_ack_presentation_uk').on(table.tenantId, table.legalEntityId, table.presentationId),
    unique('privacy_notice_ack_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.noticeVersionId],
      foreignColumns: [noticeVersions.tenantId, noticeVersions.legalEntityId, noticeVersions.noticeVersionId],
      name: 'privacy_notice_ack_notice_fk',
    }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.privacySubjectId],
      foreignColumns: [privacySubjects.tenantId, privacySubjects.legalEntityId, privacySubjects.privacySubjectId],
      name: 'privacy_notice_ack_subject_fk',
    }),
    check(
      'privacy_notice_ack_period_ck',
      sql`${table.acknowledgedAt} >= ${table.servedAt} and ${table.recordedAt} >= ${table.acknowledgedAt}`,
    ),
    check('privacy_notice_ack_session_digest_ck', sql`${table.sessionContextDigest} ~ '^[a-f0-9]{64}$'`),
    check(
      'privacy_notice_ack_record_binding_ck',
      sql`
      (${table.acknowledgementRecord} ->> 'acknowledgementId') is not distinct from ${table.acknowledgementId}::text and
      (${table.acknowledgementRecord} ->> 'tenantId') is not distinct from ${table.tenantId}::text and
      (${table.acknowledgementRecord} ->> 'legalEntityId') is not distinct from ${table.legalEntityId}::text and
      (${table.acknowledgementRecord} ->> 'actionInvocationId') is not distinct from ${table.actionInvocationId}::text and
      (${table.acknowledgementRecord} ->> 'actorPrincipalId') is not distinct from ${table.actorPrincipalId}::text and
      (${table.acknowledgementRecord} ->> 'authBindingId') is not distinct from ${table.authBindingId}::text and
      (${table.acknowledgementRecord} ->> 'noticeVersionId') is not distinct from ${table.noticeVersionId}::text and
      (${table.acknowledgementRecord} ->> 'presentationId') is not distinct from ${table.presentationId}::text and
      (${table.acknowledgementRecord} -> 'privacySubjectRef' ->> 'resourceId') is not distinct from ${table.privacySubjectId}::text and
      (${table.acknowledgementRecord} -> 'privacySubjectRef' ->> 'tenantId') is not distinct from ${table.tenantId}::text and
      (${table.acknowledgementRecord} ->> 'retailProfileId') is not distinct from ${table.retailProfileId}::text and
      (${table.acknowledgementRecord} ->> 'sessionContextDigest') is not distinct from ${table.sessionContextDigest} and
      (${table.acknowledgementRecord} ->> 'acknowledgedAt')::timestamptz is not distinct from ${table.acknowledgedAt} and
      (${table.acknowledgementRecord} ->> 'recordedAt')::timestamptz is not distinct from ${table.recordedAt} and
      (${table.acknowledgementRecord} ->> 'servedAt')::timestamptz is not distinct from ${table.servedAt}
    `,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_notice_ack_scope', table.tenantId, table.legalEntityId),
  ],
);

export const noticeProvisions = privacySchema.table.withRLS(
  'notice_provisions',
  {
    provisionId: text('provision_id').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    anonymousContextRef: text('anonymous_context_ref'),
    noticeVersionRef: text('notice_version_ref').notNull(),
    outcome: text('outcome').notNull(),
    privacySubjectRef: text('privacy_subject_ref'),
    provisionRecord: jsonb('provision_record').notNull(),
    recordedAt: recordedAt(),
  },
  (table) => [
    unique('privacy_notice_provisions_scope_id_uk').on(table.tenantId, table.legalEntityId, table.provisionId),
    unique('privacy_notice_provisions_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    index('privacy_notice_provisions_subject_idx').on(table.tenantId, table.legalEntityId, table.privacySubjectRef),
    check(
      'privacy_notice_provisions_subject_ck',
      sql`(${table.privacySubjectRef} is null) <> (${table.anonymousContextRef} is null)`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_notice_provisions_scope', table.tenantId, table.legalEntityId),
  ],
);

/** Immutable scope identity metadata; Subjects remain owned by privacy_subjects. */
export const consentScopeBindings = privacySchema.table.withRLS(
  'consent_scope_bindings',
  {
    ...scopeColumns(),
    privacySubjectId: uuid('privacy_subject_id').notNull(),
    scopeRef: text('scope_ref').notNull(),
  },
  (table) => [
    unique('privacy_consent_scope_bindings_scope_uk').on(table.tenantId, table.legalEntityId, table.scopeRef),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.privacySubjectId],
      foreignColumns: [privacySubjects.tenantId, privacySubjects.legalEntityId, privacySubjects.privacySubjectId],
      name: 'privacy_consent_scope_bindings_subject_fk',
    }),
    ...tenantLegalEntityRlsPolicies('privacy_consent_scope_bindings_scope', table.tenantId, table.legalEntityId),
  ],
);

export const consentDecisions = privacySchema.table.withRLS(
  'consent_decisions',
  {
    decisionId: text('decision_id').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    decision: text('decision').notNull(),
    decisionRecord: jsonb('decision_record').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    idempotencyKey: text('idempotency_key'),
    recordedAt: recordedAt(),
    scopeRef: text('scope_ref').notNull(),
  },
  (table) => [
    unique('privacy_consent_decisions_scope_id_uk').on(table.tenantId, table.legalEntityId, table.decisionId),
    unique('privacy_consent_decisions_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    unique('privacy_consent_decisions_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    index('privacy_consent_decisions_current_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.scopeRef,
      table.effectiveAt,
      table.recordedAt,
    ),
    check('privacy_consent_decisions_kind_ck', sql`${table.decision} in ('GRANTED', 'REFUSED', 'WITHDRAWN')`),
    ...tenantLegalEntityRlsPolicies('privacy_consent_decisions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const eligibilityEvidence = privacySchema.table.withRLS(
  'eligibility_evidence',
  {
    evidenceId: text('evidence_id').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull(),
    evidenceRecord: jsonb('evidence_record').notNull(),
    outcome: text('outcome').notNull(),
    processingScopeRef: text('processing_scope_ref').notNull(),
    recordedAt: recordedAt(),
  },
  (table) => [
    unique('privacy_eligibility_evidence_scope_id_uk').on(table.tenantId, table.legalEntityId, table.evidenceId),
    unique('privacy_eligibility_evidence_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    index('privacy_eligibility_evidence_decision_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.processingScopeRef,
      table.evaluatedAt,
    ),
    check(
      'privacy_eligibility_evidence_outcome_ck',
      sql`${table.outcome} in ('ALLOWED', 'NOT_ALLOWED', 'INDETERMINATE')`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_eligibility_evidence_scope', table.tenantId, table.legalEntityId),
  ],
);

export const retentionRules = privacySchema.table.withRLS(
  'retention_rules',
  {
    retentionRuleId: uuid('retention_rule_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    contentScopeRef: text('content_scope_ref').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    recordedAt: recordedAt(),
    ruleRecord: jsonb('rule_record').notNull(),
    ruleRef: text('rule_ref').notNull(),
    ruleVersion: integer('rule_version').notNull(),
  },
  (table) => [
    unique('privacy_retention_rules_scope_id_uk').on(table.tenantId, table.legalEntityId, table.retentionRuleId),
    unique('privacy_retention_rules_version_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.ruleRef,
      table.ruleVersion,
    ),
    unique('privacy_retention_rules_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    index('privacy_retention_rules_scope_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.contentScopeRef,
      table.effectiveFrom,
      table.effectiveTo,
    ),
    check('privacy_retention_rules_version_ck', sql`${table.ruleVersion} > 0`),
    check(
      'privacy_retention_rules_period_ck',
      sql`${table.effectiveTo} is null or ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_retention_rules_scope', table.tenantId, table.legalEntityId),
  ],
);

export const retentionEvaluationWork = privacySchema.table.withRLS(
  'retention_evaluation_work',
  {
    workRef: text('work_ref').primaryKey(),
    ...scopeColumns(),
    createdAt: recordedAt(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }),
    idempotencyRef: text('idempotency_ref').notNull(),
    ruleRef: text('rule_ref').notNull(),
    ruleVersion: integer('rule_version').notNull(),
    status: text('status').default('PENDING').notNull(),
    workRecord: jsonb('work_record').notNull(),
  },
  (table) => [
    unique('privacy_retention_work_scope_id_uk').on(table.tenantId, table.legalEntityId, table.workRef),
    unique('privacy_retention_work_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyRef),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.ruleRef, table.ruleVersion],
      foreignColumns: [
        retentionRules.tenantId,
        retentionRules.legalEntityId,
        retentionRules.ruleRef,
        retentionRules.ruleVersion,
      ],
      name: 'privacy_retention_work_rule_fk',
    }),
    index('privacy_retention_work_due_idx').on(table.tenantId, table.legalEntityId, table.status, table.dueAt),
    check('privacy_retention_work_rule_version_ck', sql`${table.ruleVersion} > 0`),
    check(
      'privacy_retention_work_status_ck',
      sql`${table.status} in ('PENDING', 'READY', 'BLOCKED', 'INDETERMINATE', 'COMPLETED')`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_retention_work_scope', table.tenantId, table.legalEntityId),
  ],
);

export const retentionExceptions = privacySchema.table.withRLS(
  'retention_exceptions',
  {
    exceptionEventId: uuid('exception_event_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }).notNull(),
    exceptionRecord: jsonb('exception_record').notNull(),
    exceptionRef: text('exception_ref').notNull(),
    recordedAt: recordedAt(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
  },
  (table) => [
    unique('privacy_retention_exceptions_scope_id_uk').on(table.tenantId, table.legalEntityId, table.exceptionEventId),
    unique('privacy_retention_exceptions_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    index('privacy_retention_exceptions_history_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.exceptionRef,
      table.recordedAt,
    ),
    check('privacy_retention_exceptions_period_ck', sql`${table.effectiveTo} > ${table.effectiveFrom}`),
    check(
      'privacy_retention_exceptions_governance_ck',
      sql`jsonb_typeof(${table.exceptionRecord}) = 'object'
        and ${table.exceptionRecord}->>'exceptionRef' = ${table.exceptionRef}
        and ${table.exceptionRecord}->>'authorityKind' = 'EXCEPTION_AUTHORITY'
        and char_length(coalesce(btrim(${table.exceptionRecord}->>'authorityRef'), '')) between 1 and 300
        and char_length(coalesce(btrim(${table.exceptionRecord}->>'controllerRef'), '')) between 1 and 300
        and char_length(coalesce(btrim(${table.exceptionRecord}->>'policyRef'), '')) between 1 and 300
        and coalesce(${table.exceptionRecord}->>'policyVersion', '') ~ '^[1-9][0-9]*$'
        and char_length(coalesce(btrim(${table.exceptionRecord}->>'provenanceRef'), '')) between 1 and 300
        and char_length(coalesce(btrim(${table.exceptionRecord}->>'reasonTypeRef'), '')) between 1 and 300
        and coalesce(${table.exceptionRecord}->>'reasonTypeVersion', '') ~ '^[1-9][0-9]*$'
        and char_length(coalesce(btrim(${table.exceptionRecord}->>'reviewRef'), '')) between 1 and 300
        and jsonb_typeof(${table.exceptionRecord}->'evidenceRefs') = 'array'
        and jsonb_array_length(${table.exceptionRecord}->'evidenceRefs') > 0
        and jsonb_typeof(${table.exceptionRecord}->'releaseEvidenceRefs') = 'array'
        and ((${table.exceptionRecord}->>'releasedAt' is null and ${table.releasedAt} is null)
          or (${table.exceptionRecord}->>'releasedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]+)?Z$'
            and ${table.releasedAt} is not null
            and (${table.exceptionRecord}->>'releasedAt')::timestamptz = ${table.releasedAt}))
        and ((${table.exceptionRecord}->>'releasedAt' is null
          and ${table.exceptionRecord}->>'releaseRef' is null
          and ${table.exceptionRecord}->>'releaseReasonRef' is null
          and ${table.exceptionRecord}->>'releasedByPrincipalRef' is null
          and jsonb_array_length(${table.exceptionRecord}->'releaseEvidenceRefs') = 0)
          or (${table.exceptionRecord}->>'releasedAt' is not null
            and char_length(coalesce(btrim(${table.exceptionRecord}->>'releaseConditionRef'), '')) between 1 and 300
            and char_length(coalesce(btrim(${table.exceptionRecord}->>'releaseRef'), '')) between 1 and 300
            and char_length(coalesce(btrim(${table.exceptionRecord}->>'releaseReasonRef'), '')) between 1 and 300
            and char_length(coalesce(btrim(${table.exceptionRecord}->>'releasedByPrincipalRef'), '')) between 1 and 300
            and jsonb_array_length(${table.exceptionRecord}->'releaseEvidenceRefs') > 0))
        and ((${table.exceptionRecord}->>'reviewedAt' is not null)
          or coalesce(jsonb_array_length(${table.exceptionRecord}->'reviewEvidenceRefs'), 0) = 0)`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_retention_exceptions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const legalHolds = privacySchema.table.withRLS(
  'legal_holds',
  {
    holdEventId: uuid('hold_event_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }).notNull(),
    holdRecord: jsonb('hold_record').notNull(),
    holdRef: text('hold_ref').notNull(),
    recordedAt: recordedAt(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
  },
  (table) => [
    unique('privacy_legal_holds_scope_id_uk').on(table.tenantId, table.legalEntityId, table.holdEventId),
    unique('privacy_legal_holds_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    index('privacy_legal_holds_history_idx').on(table.tenantId, table.legalEntityId, table.holdRef, table.recordedAt),
    check('privacy_legal_holds_period_ck', sql`${table.effectiveTo} > ${table.effectiveFrom}`),
    check(
      'privacy_legal_holds_governance_ck',
      sql`jsonb_typeof(${table.holdRecord}) = 'object'
        and ${table.holdRecord}->>'holdRef' = ${table.holdRef}
        and ${table.holdRecord}->>'authorityKind' = 'LEGAL_HOLD_AUTHORITY'
        and char_length(coalesce(btrim(${table.holdRecord}->>'authorityRef'), '')) between 1 and 300
        and char_length(coalesce(btrim(${table.holdRecord}->>'controllerRef'), '')) between 1 and 300
        and char_length(coalesce(btrim(${table.holdRecord}->>'policyRef'), '')) between 1 and 300
        and coalesce(${table.holdRecord}->>'policyVersion', '') ~ '^[1-9][0-9]*$'
        and char_length(coalesce(btrim(${table.holdRecord}->>'provenanceRef'), '')) between 1 and 300
        and char_length(coalesce(btrim(${table.holdRecord}->>'reasonTypeRef'), '')) between 1 and 300
        and coalesce(${table.holdRecord}->>'reasonTypeVersion', '') ~ '^[1-9][0-9]*$'
        and char_length(coalesce(btrim(${table.holdRecord}->>'reviewRef'), '')) between 1 and 300
        and jsonb_typeof(${table.holdRecord}->'evidenceRefs') = 'array'
        and jsonb_array_length(${table.holdRecord}->'evidenceRefs') > 0
        and jsonb_typeof(${table.holdRecord}->'releaseEvidenceRefs') = 'array'
        and ((${table.holdRecord}->>'releasedAt' is null and ${table.releasedAt} is null)
          or (${table.holdRecord}->>'releasedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]+)?Z$'
            and ${table.releasedAt} is not null
            and (${table.holdRecord}->>'releasedAt')::timestamptz = ${table.releasedAt}))
        and ((${table.holdRecord}->>'releasedAt' is null
          and ${table.holdRecord}->>'releaseRef' is null
          and ${table.holdRecord}->>'releaseReasonRef' is null
          and ${table.holdRecord}->>'releasedByPrincipalRef' is null
          and jsonb_array_length(${table.holdRecord}->'releaseEvidenceRefs') = 0)
          or (${table.holdRecord}->>'releasedAt' is not null
            and char_length(coalesce(btrim(${table.holdRecord}->>'releaseConditionRef'), '')) between 1 and 300
            and char_length(coalesce(btrim(${table.holdRecord}->>'releaseRef'), '')) between 1 and 300
            and char_length(coalesce(btrim(${table.holdRecord}->>'releaseReasonRef'), '')) between 1 and 300
            and char_length(coalesce(btrim(${table.holdRecord}->>'releasedByPrincipalRef'), '')) between 1 and 300
            and jsonb_array_length(${table.holdRecord}->'releaseEvidenceRefs') > 0))
        and ((${table.holdRecord}->>'reviewedAt' is not null)
          or coalesce(jsonb_array_length(${table.holdRecord}->'reviewEvidenceRefs'), 0) = 0)`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_legal_holds_scope', table.tenantId, table.legalEntityId),
  ],
);

export const dispositionDecisions = privacySchema.table.withRLS(
  'disposition_decisions',
  {
    decisionRef: text('decision_ref').primaryKey(),
    ...scopeColumns(),
    decidedAt: timestamp('decided_at', { withTimezone: true }).notNull(),
    decisionRecord: jsonb('decision_record').notNull(),
    outcome: text('outcome').notNull(),
    recordedAt: recordedAt(),
    ruleRef: text('rule_ref').notNull(),
    ruleVersion: integer('rule_version').notNull(),
  },
  (table) => [
    unique('privacy_disposition_decisions_scope_id_uk').on(table.tenantId, table.legalEntityId, table.decisionRef),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.ruleRef, table.ruleVersion],
      foreignColumns: [
        retentionRules.tenantId,
        retentionRules.legalEntityId,
        retentionRules.ruleRef,
        retentionRules.ruleVersion,
      ],
      name: 'privacy_disposition_rule_fk',
    }),
    index('privacy_disposition_decisions_outcome_idx').on(table.tenantId, table.legalEntityId, table.outcome),
    check('privacy_disposition_decisions_rule_version_ck', sql`${table.ruleVersion} > 0`),
    check(
      'privacy_disposition_decisions_outcome_ck',
      sql`${table.outcome} in ('RETAIN', 'RESTRICT', 'ANONYMIZE', 'DELETE')`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_disposition_decisions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const dsrCases = privacySchema.table.withRLS(
  'dsr_cases',
  {
    caseRef: text('case_ref').primaryKey(),
    ...scopeColumns(),
    caseRecord: jsonb('case_record').notNull(),
    caseStatus: text('case_status').notNull(),
    originalReceivedAt: timestamp('original_received_at', { withTimezone: true }).notNull(),
    /** The revision of the Case's OntOS Search staff entry: one more with every write of it. */
    staffEntryRevision: bigint('staff_entry_revision', { mode: 'bigint' }).default(1n).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_dsr_cases_scope_id_uk').on(table.tenantId, table.legalEntityId, table.caseRef),
    index('privacy_dsr_cases_status_idx').on(table.tenantId, table.legalEntityId, table.caseStatus),
    check('privacy_dsr_cases_staff_entry_revision_ck', sql`${table.staffEntryRevision} > 0`),
    ...tenantLegalEntityRlsPolicies('privacy_dsr_cases_scope', table.tenantId, table.legalEntityId),
  ],
);

export const dsrOwnerTasks = privacySchema.table.withRLS(
  'dsr_owner_tasks',
  {
    taskId: text('task_id').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    caseRef: text('case_ref').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    owningCapability: text('owning_capability').notNull(),
    status: text('status').notNull(),
    taskRecord: jsonb('task_record').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_dsr_owner_tasks_scope_id_uk').on(table.tenantId, table.legalEntityId, table.taskId),
    unique('privacy_dsr_owner_tasks_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    unique('privacy_dsr_owner_tasks_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.caseRef],
      foreignColumns: [dsrCases.tenantId, dsrCases.legalEntityId, dsrCases.caseRef],
      name: 'privacy_dsr_owner_tasks_case_fk',
    }),
    index('privacy_dsr_owner_tasks_case_idx').on(table.tenantId, table.legalEntityId, table.caseRef, table.status),
    ...tenantLegalEntityRlsPolicies('privacy_dsr_owner_tasks_scope', table.tenantId, table.legalEntityId),
  ],
);

export const dsrDeliveryAccess = privacySchema.table.withRLS(
  'dsr_delivery_access',
  {
    accessId: text('access_id').primaryKey(),
    ...scopeColumns(),
    accessRecord: jsonb('access_record').notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    createdAt: recordedAt(),
    deliveryOutputRef: text('delivery_output_ref').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_dsr_delivery_access_scope_id_uk').on(table.tenantId, table.legalEntityId, table.accessId),
    unique('privacy_dsr_delivery_access_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    unique('privacy_dsr_delivery_access_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    uniqueIndex('privacy_dsr_delivery_access_current_uk')
      .on(table.tenantId, table.legalEntityId, table.deliveryOutputRef)
      .where(sql`${table.revokedAt} is null`),
    index('privacy_dsr_delivery_access_expiry_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.expiresAt,
      table.revokedAt,
    ),
    check('privacy_dsr_delivery_access_expiry_ck', sql`${table.expiresAt} > ${table.createdAt}`),
    ...tenantLegalEntityRlsPolicies('privacy_dsr_delivery_access_scope', table.tenantId, table.legalEntityId),
  ],
);

export const dsrDeliveryEvidence = privacySchema.table.withRLS(
  'dsr_delivery_evidence',
  {
    evidenceId: text('evidence_id').primaryKey(),
    ...scopeColumns(),
    accessId: text('access_id').notNull(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    deliveryOutputRef: text('delivery_output_ref').notNull(),
    evidenceRecord: jsonb('evidence_record').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    outcome: text('outcome').notNull(),
    recordedAt: recordedAt(),
  },
  (table) => [
    unique('privacy_dsr_delivery_evidence_scope_id_uk').on(table.tenantId, table.legalEntityId, table.evidenceId),
    unique('privacy_dsr_delivery_evidence_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.accessId],
      foreignColumns: [dsrDeliveryAccess.tenantId, dsrDeliveryAccess.legalEntityId, dsrDeliveryAccess.accessId],
      name: 'privacy_dsr_delivery_evidence_access_fk',
    }),
    index('privacy_dsr_delivery_evidence_output_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.deliveryOutputRef,
      table.occurredAt,
    ),
    check(
      'privacy_dsr_delivery_evidence_outcome_ck',
      sql`${table.outcome} in ('SUCCESSFUL_DELIVERY', 'KNOWN_FAILURE', 'UNAUTHORIZED_ACCESS', 'INDETERMINATE_HANDOFF')`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_dsr_delivery_evidence_scope', table.tenantId, table.legalEntityId),
  ],
);

export const temporaryDsrExports = privacySchema.table.withRLS(
  'temporary_dsr_exports',
  {
    exportRef: text('export_ref').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    deliveryOutputRef: text('delivery_output_ref').notNull(),
    deliveryOutputRevision: integer('delivery_output_revision').notNull(),
    disposedAt: timestamp('disposed_at', { withTimezone: true }),
    exportRecord: jsonb('export_record').notNull(),
    retainUntil: timestamp('retain_until', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_temporary_dsr_exports_scope_id_uk').on(table.tenantId, table.legalEntityId, table.exportRef),
    unique('privacy_temporary_dsr_exports_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    index('privacy_temporary_dsr_exports_retention_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.retainUntil,
      table.disposedAt,
    ),
    check('privacy_temporary_dsr_exports_revision_ck', sql`${table.deliveryOutputRevision} > 0`),
    check('privacy_temporary_dsr_exports_retention_ck', sql`${table.retainUntil} > ${table.createdAt}`),
    ...tenantLegalEntityRlsPolicies('privacy_temporary_dsr_exports_scope', table.tenantId, table.legalEntityId),
  ],
);

export const privacyMeasureDispatches = privacySchema.table.withRLS(
  'privacy_measure_dispatches',
  {
    measureId: text('measure_id').primaryKey(),
    ...scopeColumns(),
    createdAt: recordedAt(),
    dispatchActionInvocationId: uuid('dispatch_action_invocation_id'),
    dispatchCompositionRevision: text('dispatch_composition_revision'),
    handoffRecord: jsonb('handoff_record').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    status: text('status').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_measure_dispatches_scope_id_uk').on(table.tenantId, table.legalEntityId, table.measureId),
    unique('privacy_measure_dispatches_idempotency_uk').on(table.tenantId, table.legalEntityId, table.idempotencyKey),
    check(
      'privacy_measure_dispatch_originator_ck',
      sql`(${table.dispatchActionInvocationId} is null and ${table.dispatchCompositionRevision} is null) or (${table.dispatchActionInvocationId} is not null and ${table.dispatchCompositionRevision} is not null and ${table.dispatchCompositionRevision} ~ '^[0-9a-f]{64}$')`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_measure_dispatches_scope', table.tenantId, table.legalEntityId),
  ],
);

export const ownerExecutionOutcomes = privacySchema.table.withRLS(
  'owner_execution_outcomes',
  {
    outcomeId: text('outcome_id').primaryKey(),
    ...scopeColumns(),
    attempt: integer('attempt').notNull(),
    measureId: text('measure_id').notNull(),
    outcomeRecord: jsonb('outcome_record').notNull(),
    recordedAt: recordedAt(),
    status: text('status').notNull(),
  },
  (table) => [
    unique('privacy_owner_outcomes_scope_id_uk').on(table.tenantId, table.legalEntityId, table.outcomeId),
    unique('privacy_owner_outcomes_attempt_uk').on(table.tenantId, table.legalEntityId, table.measureId, table.attempt),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.measureId],
      foreignColumns: [
        privacyMeasureDispatches.tenantId,
        privacyMeasureDispatches.legalEntityId,
        privacyMeasureDispatches.measureId,
      ],
      name: 'privacy_owner_outcomes_measure_fk',
    }),
    ...tenantLegalEntityRlsPolicies('privacy_owner_outcomes_scope', table.tenantId, table.legalEntityId),
  ],
);

export const externalObligations = privacySchema.table.withRLS(
  'external_obligations',
  {
    obligationId: text('obligation_id').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    createdAt: recordedAt(),
    measureId: text('measure_id').notNull(),
    obligationRecord: jsonb('obligation_record').notNull(),
    revision: integer('revision').notNull(),
    status: text('status').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('privacy_external_obligations_scope_id_uk').on(table.tenantId, table.legalEntityId, table.obligationId),
    unique('privacy_external_obligations_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.measureId],
      foreignColumns: [
        privacyMeasureDispatches.tenantId,
        privacyMeasureDispatches.legalEntityId,
        privacyMeasureDispatches.measureId,
      ],
      name: 'privacy_external_obligations_measure_fk',
    }),
    index('privacy_external_obligations_status_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.measureId,
      table.status,
    ),
    check('privacy_external_obligations_revision_ck', sql`${table.revision} > 0`),
    check(
      'privacy_external_obligations_status_ck',
      sql`${table.status} in ('PENDING', 'ACHIEVED', 'PARTIAL', 'BUSINESS_REJECTED', 'NOT_APPLICABLE', 'FAILED', 'BLOCKED', 'INDETERMINATE')`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_external_obligations_scope', table.tenantId, table.legalEntityId),
  ],
);

export const antiResurrectionProtections = privacySchema.table.withRLS(
  'anti_resurrection_protections',
  {
    protectionId: text('protection_id').primaryKey(),
    ...scopeColumns(),
    measure: text('measure').notNull(),
    protectedAt: timestamp('protected_at', { withTimezone: true }).notNull(),
    protectionRecord: jsonb('protection_record').notNull(),
    subjectRef: text('subject_ref').notNull(),
  },
  (table) => [
    unique('privacy_anti_resurrection_scope_id_uk').on(table.tenantId, table.legalEntityId, table.protectionId),
    index('privacy_anti_resurrection_subject_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.subjectRef,
      table.measure,
      table.protectedAt,
    ),
    check('privacy_anti_resurrection_measure_ck', sql`${table.measure} in ('RESTRICT', 'DELETE', 'ANONYMIZE')`),
    ...tenantLegalEntityRlsPolicies('privacy_anti_resurrection_scope', table.tenantId, table.legalEntityId),
  ],
);

export const privacyRepresentations = privacySchema.table.withRLS(
  'privacy_representations',
  {
    representationId: text('representation_id').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    recordedAt: recordedAt(),
    representationRecord: jsonb('representation_record').notNull(),
    representativePrincipalId: uuid('representative_principal_id').notNull(),
    subjectRef: text('subject_ref').notNull(),
    validFrom: timestamp('valid_from', { withTimezone: true }).notNull(),
    validTo: timestamp('valid_to', { withTimezone: true }),
  },
  (table) => [
    unique('privacy_representations_scope_id_uk').on(table.tenantId, table.legalEntityId, table.representationId),
    unique('privacy_representations_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    index('privacy_representations_subject_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.subjectRef,
      table.validFrom,
      table.validTo,
    ),
    check('privacy_representations_period_ck', sql`${table.validTo} is null or ${table.validTo} > ${table.validFrom}`),
    ...tenantLegalEntityRlsPolicies('privacy_representations_scope', table.tenantId, table.legalEntityId),
  ],
);

export const applicabilityPolicies = privacySchema.table.withRLS(
  'applicability_policies',
  {
    applicabilityPolicyId: uuid('applicability_policy_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    policyKey: text('policy_key').notNull(),
    policyRecord: jsonb('policy_record').notNull(),
    policyVersion: text('policy_version').notNull(),
    recordedAt: recordedAt(),
    scopeKey: text('scope_key').notNull(),
  },
  (table) => [
    unique('privacy_applicability_policies_version_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.policyKey,
      table.policyVersion,
    ),
    unique('privacy_applicability_policies_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    index('privacy_applicability_policies_scope_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.scopeKey,
      table.effectiveFrom,
      table.effectiveTo,
    ),
    check(
      'privacy_applicability_policies_period_ck',
      sql`${table.effectiveTo} is null or ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_applicability_policies_scope', table.tenantId, table.legalEntityId),
  ],
);

export const processingInterventions = privacySchema.table.withRLS(
  'processing_interventions',
  {
    interventionRef: text('intervention_ref').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    interventionKind: text('intervention_kind').notNull(),
    interventionRecord: jsonb('intervention_record').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    processingScopeRef: text('processing_scope_ref').notNull(),
    recordedAt: recordedAt(),
    status: text('status').notNull(),
  },
  (table) => [
    unique('privacy_processing_interventions_scope_id_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.interventionRef,
    ),
    unique('privacy_processing_interventions_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    index('privacy_processing_interventions_current_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.processingScopeRef,
      table.interventionKind,
      table.observedAt,
    ),
    check('privacy_processing_interventions_kind_ck', sql`${table.interventionKind} in ('OBJECTION', 'RESTRICTION')`),
    check('privacy_processing_interventions_status_ck', sql`${table.status} in ('ACTIVE', 'RESOLVED', 'ABSENT')`),
    ...tenantLegalEntityRlsPolicies('privacy_processing_interventions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const ownerContributions = privacySchema.table.withRLS(
  'owner_contributions',
  {
    contributionId: text('contribution_id').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    contributionRecord: jsonb('contribution_record').notNull(),
    controllerObligationRef: text('controller_obligation_ref').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    ownerModuleId: text('owner_module_id').notNull(),
    recordedAt: recordedAt(),
    revision: integer('revision').notNull(),
    right: text('right').notNull(),
    subjectRef: text('subject_ref').notNull(),
  },
  (table) => [
    unique('privacy_owner_contributions_scope_id_uk').on(table.tenantId, table.legalEntityId, table.contributionId),
    unique('privacy_owner_contributions_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    unique('privacy_owner_contributions_revision_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.controllerObligationRef,
      table.ownerModuleId,
      table.subjectRef,
      table.right,
      table.revision,
    ),
    index('privacy_owner_contributions_obligation_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.controllerObligationRef,
      table.observedAt,
    ),
    check('privacy_owner_contributions_revision_ck', sql`${table.revision} > 0`),
    ...tenantLegalEntityRlsPolicies('privacy_owner_contributions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const dsrVerifications = privacySchema.table.withRLS(
  'dsr_verifications',
  {
    verificationRef: text('verification_ref').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    caseRef: text('case_ref').notNull(),
    outcome: text('outcome').notNull(),
    recordedAt: recordedAt(),
    subjectRef: text('subject_ref').notNull(),
    verificationRecord: jsonb('verification_record').notNull(),
    verificationScope: text('verification_scope').notNull(),
  },
  (table) => [
    unique('privacy_dsr_verifications_scope_id_uk').on(table.tenantId, table.legalEntityId, table.verificationRef),
    unique('privacy_dsr_verifications_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.caseRef],
      foreignColumns: [dsrCases.tenantId, dsrCases.legalEntityId, dsrCases.caseRef],
      name: 'privacy_dsr_verifications_case_fk',
    }),
    index('privacy_dsr_verifications_case_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.caseRef,
      table.subjectRef,
    ),
    check(
      'privacy_dsr_verifications_scope_ck',
      sql`${table.verificationScope} in ('INTAKE', 'SENSITIVE_LOOKUP', 'EXPORT', 'MUTATION')`,
    ),
    check(
      'privacy_dsr_verifications_outcome_ck',
      sql`${table.outcome} in ('PENDING', 'VERIFIED', 'FAILED', 'EXPIRED')`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_dsr_verifications_scope', table.tenantId, table.legalEntityId),
  ],
);

export const dsrResolverAssignments = privacySchema.table.withRLS(
  'dsr_resolver_assignments',
  {
    assignmentRef: text('assignment_ref').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull(),
    assignmentRecord: jsonb('assignment_record').notNull(),
    caseRef: text('case_ref').notNull(),
    controllerRef: text('controller_ref').notNull(),
    recordedAt: recordedAt(),
  },
  (table) => [
    unique('privacy_dsr_resolver_assignments_scope_id_uk').on(table.tenantId, table.legalEntityId, table.assignmentRef),
    unique('privacy_dsr_resolver_assignments_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.caseRef],
      foreignColumns: [dsrCases.tenantId, dsrCases.legalEntityId, dsrCases.caseRef],
      name: 'privacy_dsr_resolver_assignments_case_fk',
    }),
    index('privacy_dsr_resolver_assignments_current_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.caseRef,
      table.controllerRef,
      table.assignedAt,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_dsr_resolver_assignments_scope', table.tenantId, table.legalEntityId),
  ],
);

export const dsrDeadlines = privacySchema.table.withRLS(
  'dsr_deadlines',
  {
    deadlineId: uuid('deadline_id').defaultRandom().primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    caseRef: text('case_ref').notNull(),
    controllerRef: text('controller_ref').notNull(),
    deadlineAt: timestamp('deadline_at', { withTimezone: true }).notNull(),
    deadlineRecord: jsonb('deadline_record').notNull(),
    recordedAt: recordedAt(),
  },
  (table) => [
    unique('privacy_dsr_deadlines_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.caseRef],
      foreignColumns: [dsrCases.tenantId, dsrCases.legalEntityId, dsrCases.caseRef],
      name: 'privacy_dsr_deadlines_case_fk',
    }),
    index('privacy_dsr_deadlines_case_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.caseRef,
      table.controllerRef,
      table.deadlineAt,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_dsr_deadlines_scope', table.tenantId, table.legalEntityId),
  ],
);

export const dsrSubstantiveDecisions = privacySchema.table.withRLS(
  'dsr_substantive_decisions',
  {
    decisionRef: text('decision_ref').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    caseRef: text('case_ref').notNull(),
    controllerRef: text('controller_ref').notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }).notNull(),
    decisionRecord: jsonb('decision_record').notNull(),
    outcome: text('outcome').notNull(),
    recordedAt: recordedAt(),
    right: text('right').notNull(),
  },
  (table) => [
    unique('privacy_dsr_substantive_decisions_scope_id_uk').on(table.tenantId, table.legalEntityId, table.decisionRef),
    unique('privacy_dsr_substantive_decisions_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.actionInvocationId,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.caseRef],
      foreignColumns: [dsrCases.tenantId, dsrCases.legalEntityId, dsrCases.caseRef],
      name: 'privacy_dsr_substantive_decisions_case_fk',
    }),
    index('privacy_dsr_substantive_decisions_case_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.caseRef,
      table.controllerRef,
      table.right,
      table.decidedAt,
    ),
    check(
      'privacy_dsr_substantive_decisions_outcome_ck',
      sql`${table.outcome} in ('GRANTED', 'PARTIALLY_GRANTED', 'DENIED', 'UNRESOLVED')`,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_dsr_substantive_decisions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const dsrResponses = privacySchema.table.withRLS(
  'dsr_responses',
  {
    responseRef: text('response_ref').primaryKey(),
    ...scopeColumns(),
    actionInvocationId: uuid('action_invocation_id').notNull(),
    caseRef: text('case_ref').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    final: boolean('final').notNull(),
    recordedAt: recordedAt(),
    responseRecord: jsonb('response_record').notNull(),
  },
  (table) => [
    unique('privacy_dsr_responses_scope_id_uk').on(table.tenantId, table.legalEntityId, table.responseRef),
    unique('privacy_dsr_responses_invocation_uk').on(table.tenantId, table.legalEntityId, table.actionInvocationId),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.caseRef],
      foreignColumns: [dsrCases.tenantId, dsrCases.legalEntityId, dsrCases.caseRef],
      name: 'privacy_dsr_responses_case_fk',
    }),
    index('privacy_dsr_responses_case_idx').on(table.tenantId, table.legalEntityId, table.caseRef, table.createdAt),
    ...tenantLegalEntityRlsPolicies('privacy_dsr_responses_scope', table.tenantId, table.legalEntityId),
  ],
);

/** Standing, revocable authorization of one source route. The record is the source of truth; columns index it. */
export const sourceProcessingAuthorizations = privacySchema.table.withRLS(
  'source_processing_authorizations',
  {
    authorizationId: uuid('authorization_id').primaryKey(),
    ...scopeColumns(),
    authorizationRecord: jsonb('authorization_record').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    createdByActionInvocationId: uuid('created_by_action_invocation_id').notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endedByActionInvocationId: uuid('ended_by_action_invocation_id'),
    lifecycle: text('lifecycle').notNull(),
    recordedAt: recordedAt(),
    revision: integer('revision').notNull(),
    sourceIssuer: text('source_issuer').notNull(),
    sourceNamespace: text('source_namespace').notNull(),
    sourceRouteRef: text('source_route_ref').notNull(),
  },
  (table) => [
    unique('privacy_source_authorizations_scope_id_uk').on(table.tenantId, table.legalEntityId, table.authorizationId),
    unique('privacy_source_authorizations_invocation_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.createdByActionInvocationId,
    ),
    index('privacy_source_authorizations_route_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.sourceIssuer,
      table.sourceNamespace,
      table.sourceRouteRef,
    ),
    uniqueIndex('privacy_source_authorizations_active_route_uk')
      .on(table.tenantId, table.legalEntityId, table.sourceIssuer, table.sourceNamespace, table.sourceRouteRef)
      .where(sql`${table.lifecycle} = 'ACTIVE'`),
    check('privacy_source_authorizations_lifecycle_ck', sql`${table.lifecycle} in ('ACTIVE', 'ENDED')`),
    check(
      'privacy_source_authorizations_end_ck',
      sql`(${table.lifecycle} = 'ENDED') = (${table.endedAt} is not null) and (${table.endedAt} is null) = (${table.endedByActionInvocationId} is null) and (${table.endedAt} is null or ${table.endedAt} >= ${table.createdAt})`,
    ),
    check('privacy_source_authorizations_revision_ck', sql`${table.revision} >= 1`),
    check(
      'privacy_source_authorizations_record_binding_ck',
      sql`
      (${table.authorizationRecord} -> 'authorizationRef' ->> 'resourceId') is not distinct from ${table.authorizationId}::text and
      (${table.authorizationRecord} -> 'authorizationRef' ->> 'tenantId') is not distinct from ${table.tenantId}::text and
      (${table.authorizationRecord} ->> 'legalEntityId') is not distinct from ${table.legalEntityId}::text and
      (${table.authorizationRecord} ->> 'lifecycle') is not distinct from ${table.lifecycle} and
      (${table.authorizationRecord} ->> 'revision')::integer is not distinct from ${table.revision} and
      (${table.authorizationRecord} -> 'source' ->> 'issuer') is not distinct from ${table.sourceIssuer} and
      (${table.authorizationRecord} -> 'source' ->> 'namespace') is not distinct from ${table.sourceNamespace} and
      (${table.authorizationRecord} -> 'source' ->> 'routeRef') is not distinct from ${table.sourceRouteRef}
    `,
    ),
    ...tenantLegalEntityRlsPolicies('privacy_source_authorizations_scope', table.tenantId, table.legalEntityId),
  ],
);

/** Which Privacy subject a source record resolves to under one authorization, and when the route last used it. */
export const sourceProcessingAdmissions = privacySchema.table.withRLS(
  'source_processing_admissions',
  {
    ...scopeColumns(),
    authorizationId: uuid('authorization_id').notNull(),
    firstAdmittedAt: timestamp('first_admitted_at', { withTimezone: true }).notNull(),
    lastActionInvocationId: uuid('last_action_invocation_id').notNull(),
    lastAdmittedAt: timestamp('last_admitted_at', { withTimezone: true }).notNull(),
    privacySubjectId: uuid('privacy_subject_id').notNull(),
    role: text('role').notNull(),
    sourceIdentityKey: text('source_identity_key').notNull(),
    sourceRecord: jsonb('source_record').notNull(),
    symmyInvocationId: uuid('symmy_invocation_id'),
    symmyPreparationId: uuid('symmy_preparation_id'),
    symmyPrincipalId: uuid('symmy_principal_id'),
  },
  (table) => [
    uniqueIndex('privacy_source_admissions_source_uk')
      .on(table.tenantId, table.legalEntityId, table.sourceIdentityKey)
      .where(sql`${table.symmyInvocationId} is null`),
    uniqueIndex('privacy_source_admissions_candidate_uk').on(
      table.tenantId,
      table.legalEntityId,
      table.sourceIdentityKey,
      table.symmyInvocationId,
      table.symmyPreparationId,
    ),
    check(
      'privacy_source_admissions_candidate_ck',
      sql`(${table.role} = 'SUBJECT' and ${table.symmyInvocationId} is null and ${table.symmyPreparationId} is null and ${table.symmyPrincipalId} is null) or (${table.role} = 'CHILD' and ${table.symmyInvocationId} is not null and ${table.symmyPreparationId} is not null and ${table.symmyPrincipalId} is not null)`,
    ),
    index('privacy_source_admissions_subject_idx').on(
      table.tenantId,
      table.legalEntityId,
      table.authorizationId,
      table.privacySubjectId,
    ),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.authorizationId],
      foreignColumns: [
        sourceProcessingAuthorizations.tenantId,
        sourceProcessingAuthorizations.legalEntityId,
        sourceProcessingAuthorizations.authorizationId,
      ],
      name: 'privacy_source_admissions_authorization_fk',
    }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.privacySubjectId],
      foreignColumns: [privacySubjects.tenantId, privacySubjects.legalEntityId, privacySubjects.privacySubjectId],
      name: 'privacy_source_admissions_subject_fk',
    }),
    check('privacy_source_admissions_role_ck', sql`${table.role} in ('SUBJECT', 'CHILD')`),
    check('privacy_source_admissions_period_ck', sql`${table.lastAdmittedAt} >= ${table.firstAdmittedAt}`),
    ...tenantLegalEntityRlsPolicies('privacy_source_admissions_scope', table.tenantId, table.legalEntityId),
  ],
);

export const PRIVACY_TABLES = [
  demoSourceProcessingPolicies,
  antiResurrectionProtections,
  applicabilityDecisions,
  applicabilityPolicies,
  consentDecisions,
  consentScopeBindings,
  dispositionDecisions,
  dsrCases,
  dsrDeadlines,
  dsrDeliveryAccess,
  dsrDeliveryEvidence,
  dsrOwnerTasks,
  dsrResolverAssignments,
  dsrResponses,
  dsrSubstantiveDecisions,
  dsrVerifications,
  eligibilityEvidence,
  externalObligations,
  gatewayAssertionRedemptions,
  legalBasisAssignments,
  legalHolds,
  noticeAcknowledgements,
  noticeProvisions,
  noticeVersions,
  ownerExecutionOutcomes,
  ownerContributions,
  preVerificationBindings,
  privacyMeasureDispatches,
  privacyRepresentations,
  privacySubjects,
  processingActivities,
  processingActivityLifecycleEvents,
  processingPurposes,
  processingInterventions,
  purposeVersions,
  responsibilityAssignments,
  retentionEvaluationWork,
  retentionExceptions,
  retentionRules,
  sourceProcessingAdmissions,
  sourceProcessingAuthorizations,
  temporaryDsrExports,
] as const;

export const PRIVACY_GOVERNED_TABLES = PRIVACY_TABLES.filter((table) => table !== gatewayAssertionRedemptions);

const privacyDatabaseSchema = {
  antiResurrectionProtections,
  applicabilityDecisions,
  applicabilityPolicies,
  consentDecisions,
  consentScopeBindings,
  demoSourceProcessingPolicies,
  dispositionDecisions,
  dsrCases,
  dsrDeadlines,
  dsrDeliveryAccess,
  dsrDeliveryEvidence,
  dsrOwnerTasks,
  dsrResolverAssignments,
  dsrResponses,
  dsrSubstantiveDecisions,
  dsrVerifications,
  eligibilityEvidence,
  externalObligations,
  gatewayAssertionRedemptions,
  legalBasisAssignments,
  legalHolds,
  noticeAcknowledgements,
  noticeProvisions,
  noticeVersions,
  ownerContributions,
  ownerExecutionOutcomes,
  preVerificationBindings,
  privacyMeasureDispatches,
  privacyRepresentations,
  privacySubjects,
  processingActivities,
  processingActivityLifecycleEvents,
  processingInterventions,
  processingPurposes,
  purposeVersions,
  responsibilityAssignments,
  retentionEvaluationWork,
  retentionExceptions,
  retentionRules,
  sourceProcessingAdmissions,
  sourceProcessingAuthorizations,
  temporaryDsrExports,
} as const;

/** Relational Queries v2 entry point for the Privacy owner-local database. */
export const privacyRelations = defineRelations(privacyDatabaseSchema);
