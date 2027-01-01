import type { ViesObservation } from '../../shared/domain/vies.ts';
import type { Schema } from 'effect';
import {
  PARTY_REGISTRY_REQUEST_IDENTITY,
  PARTY_REGISTRY_WORKER_IDENTITY,
} from '@app/party-registry-identity-contracts';
import {
  gatewayScopedTenantLegalEntityRlsPolicies,
  gatewayScopedTenantRlsPolicies,
  sessionScopedTenantLegalEntityReadRlsPolicy,
  sessionScopedTenantReadRlsPolicy,
} from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { OwnerExecutionOutcome, PrivacyMeasureHandoff } from '@app/privacy/domain/privacy-measure-handoff';

import type { AresAppliedEvidence, AresAppliedEvidenceSchema } from '../../shared/domain/ares-application.ts';
import type {
  PartySubjectEvidenceSchema,
  PartyClientSourceReceiptReferenceSchema,
  PartyEvidenceEvaluationSchema,
} from '../../shared/domain/identity-contracts.ts';
import type { MergeSelectionEvidenceStep, MergeSurvivorSelectionReason } from '../../shared/domain/merge-selection.ts';
import type { DuplicateCandidateCaseRefSchema } from '../../shared/resources/duplicate-candidate-case.ts';
import type { PartyRef } from '../../shared/resources/party.ts';

export const PARTY_SCHEMA_NAME = 'party';
type EncodedAresAppliedEvidence = typeof AresAppliedEvidenceSchema.Encoded;

export const PARTY_TABLE_INVENTORY = [
  'counterparties',
  'counterparty_admin_read_models',
  'counterparty_role_admin_read_models',
  'counterparty_role_periods',
  'duplicate_candidate_case_parties',
  'duplicate_candidate_cases',
  'parties',
  'party_aliases',
  'party_contact_point_purposes',
  'party_contact_points',
  'party_corrections',
  'party_create_source_receipts',
  'party_fact_assertion_identities',
  'party_fact_assertions',
  'party_historical_name_assertions',
  'party_ico_correlation_epochs',
  'party_legacy_ico_authority_fences',
  'party_match_decisions',
  'party_merges',
  'party_official_identifiers',
  'party_register_enrichment',
  'party_relationships',
  'party_source_effect_receipts',
  'privacy_measure_executions',
] as const;

export const partySchema = pgSchema(PARTY_SCHEMA_NAME);

const createdAt = () => timestamp('created_at', { withTimezone: true }).defaultNow().notNull();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).defaultNow().notNull();
const recordedAt = () => timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull();
const validFrom = () => timestamp('valid_from', { withTimezone: true }).notNull();
const validTo = () => timestamp('valid_to', { withTimezone: true });
const provenanceColumns = () => ({
  provenanceSource: text('provenance_source').notNull(),
  provenanceMethod: text('provenance_method').notNull(),
  externalEvidence: jsonb('external_evidence').$type<EncodedAresAppliedEvidence>(),
  provenanceAuthoritative: boolean('provenance_authoritative').default(false).notNull(),
  evidenceReference: text('evidence_reference'),
});

const acceptanceColumns = () => ({
  acceptedByActionInvocationId: uuid('accepted_by_action_invocation_id').notNull(),
  acceptedByPrincipalId: uuid('accepted_by_principal_id').notNull(),
  policyVersion: text('policy_version').notNull(),
});

const activePeriodColumns = () => ({
  validFrom: validFrom(),
  validTo: validTo(),
  recordedAt: recordedAt(),
  state: text('state').default('ACTIVE').notNull(),
  isCurrent: boolean('is_current').default(true).notNull(),
});

const endedPeriodColumns = () => ({
  ...activePeriodColumns(),
  endReason: text('end_reason'),
  endProvenanceSource: text('end_provenance_source'),
  endProvenanceMethod: text('end_provenance_method'),
  endEvidenceRefs: jsonb('end_evidence_refs').$type<readonly string[]>(),
  endedByActionInvocationId: uuid('ended_by_action_invocation_id'),
  endedByPrincipalId: uuid('ended_by_principal_id'),
  endedRecordedAt: timestamp('ended_recorded_at', { withTimezone: true }),
});

const activePeriodConstraints = (
  prefix: string,
  table: Readonly<Record<'validFrom' | 'validTo' | 'state' | 'isCurrent', AnyPgColumn>>,
) => [
  check(`${prefix}_interval_ck`, sql`${table.validTo} is null or ${table.validTo} >= ${table.validFrom}`),
  check(
    `${prefix}_state_ck`,
    sql`${table.state} in ('ACTIVE', 'ENDED', 'SUPERSEDED', 'RETRACTED', 'DISPUTED') and ((${table.state} = 'ACTIVE' and ${table.isCurrent}) or (${table.state} <> 'ACTIVE' and not ${table.isCurrent}))`,
  ),
];

const contactEvidenceConstraints = (
  prefix: string,
  table: Readonly<Record<keyof ReturnType<typeof endedPeriodColumns>, AnyPgColumn>>,
) => [
  check(
    `${prefix}_end_evidence_ck`,
    sql`(${table.validTo} is null and ${table.endReason} is null and ${table.endProvenanceSource} is null and ${table.endProvenanceMethod} is null and ${table.endEvidenceRefs} is null and ${table.endedByActionInvocationId} is null and ${table.endedByPrincipalId} is null and ${table.endedRecordedAt} is null) or (${table.validTo} is not null and ${table.endReason} = btrim(${table.endReason}) and length(${table.endReason}) > 0 and ${table.endProvenanceSource} = btrim(${table.endProvenanceSource}) and length(${table.endProvenanceSource}) > 0 and ${table.endProvenanceMethod} = btrim(${table.endProvenanceMethod}) and length(${table.endProvenanceMethod}) > 0 and jsonb_typeof(${table.endEvidenceRefs}) = 'array' and jsonb_array_length(${table.endEvidenceRefs}) <= 32 and ${table.endedByActionInvocationId} is not null and ${table.endedByPrincipalId} is not null and ${table.endedRecordedAt} is not null and ${table.endedRecordedAt} >= ${table.recordedAt})`,
  ),
];

const enableGovernedRls = <Table>(table: { readonly enableRLS: () => Table }): Table => table.enableRLS();

const externalEvidenceConstraint = (name: string, column: AnyPgColumn) =>
  check(
    name,
    sql`${column} is null or coalesce((jsonb_typeof(${column}) = 'object' and octet_length(${column}::text) <= 4096 and ${column} ?& array['authorityPolicyKey', 'authorityPolicyVersion', 'cacheAgeSeconds', 'decidedAt', 'evidenceRef', 'fact', 'observedAt', 'outcome', 'provider', 'providerChangedOn', 'providerRecordRef', 'queryIco', 'reasonCode', 'servedAt'] and ${column} - array['authorityPolicyKey', 'authorityPolicyVersion', 'cacheAgeSeconds', 'decidedAt', 'evidenceRef', 'fact', 'observedAt', 'outcome', 'provider', 'providerChangedOn', 'providerRecordRef', 'queryIco', 'reasonCode', 'servedAt'] = '{}'::jsonb and ${column}->>'provider' = 'ares' and ${column}->>'authorityPolicyKey' = 'party_registry.ares_enrichment' and ${column}->>'authorityPolicyVersion' = '1' and coalesce(${column}->>'queryIco', '') ~ '^[0-9]{8}$' and coalesce(length(${column}->>'evidenceRef'), 0) between 1 and 200 and ${column}->>'fact' in ('BUSINESS_NAME', 'ICO', 'REGISTERED_ADDRESS', 'PARTY_CANDIDATE') and ${column}->>'outcome' in ('PREFILL_ONLY', 'APPLY_ENRICHMENT', 'NO_CHANGE', 'NEEDS_CONFIRMATION', 'CORRECTION_CANDIDATE', 'IDENTITY_AMBIGUITY') and coalesce(${column}->>'reasonCode', '') ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*$' and length(${column}->>'reasonCode') <= 100 and jsonb_typeof(${column}->'cacheAgeSeconds') = 'number' and coalesce(${column}->>'cacheAgeSeconds', '') ~ '^[0-9]+$' and coalesce(${column}->>'observedAt', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{3})?Z$' and coalesce(${column}->>'servedAt', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{3})?Z$' and coalesce(${column}->>'decidedAt', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{3})?Z$' and (${column}->'providerChangedOn' = 'null'::jsonb or coalesce(${column}->>'providerChangedOn', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') and (${column}->'providerRecordRef' = 'null'::jsonb or (jsonb_typeof(${column}->'providerRecordRef') = 'string' and length(${column}->>'providerRecordRef') between 1 and 200))), false)`,
  );

export interface PartyCandidateIdentifierSnapshot {
  readonly identifierTypeKey: 'CZ_DIC' | 'ICO';
  readonly namespace: string;
  readonly normalizedValue: string;
}

export interface PartyCandidateSnapshot {
  readonly subjectEvidence?: readonly (typeof PartySubjectEvidenceSchema.Encoded)[];
  readonly contactSignals?: readonly string[];
  readonly evidenceArtifactRefs?: readonly string[];
  readonly intent?: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly businessName: string | null;
  readonly officialIdentifiers?: readonly PartyCandidateIdentifierSnapshot[];
  readonly partyType?: 'ORGANIZATION' | 'PERSON' | 'UNRESOLVED';
  readonly policyVersion?: string;
  readonly provenance: {
    readonly externalEvidence?: AresAppliedEvidence;
    readonly method: string;
    readonly source: string;
  };
  readonly sourceRecordRefs?: readonly string[];
  readonly validFrom: string;
}

export interface PartyEvidenceExplanation {
  readonly evidenceRefs?: readonly string[];
  readonly identifierType?: 'CZ_DIC' | 'ICO';
  readonly namespace?: string;
  readonly normalizedValue?: string;
  readonly officialIdentifierRef?: {
    readonly moduleId: 'party.registry';
    readonly resourceId: string;
    readonly resourceType: 'party.registry.party-official-identifier';
    readonly tenantId: string;
  };
  readonly outcome?: 'AMBIGUOUS' | 'MATCHED' | 'NO_MATCH';
  readonly reason: string;
  readonly reviewedCaseRef?: typeof DuplicateCandidateCaseRefSchema.Type;
  readonly ruleKey: string;
}

export interface PartyMergeConsumerReadiness {
  readonly collisionCount?: number;
  readonly consumerKey: string;
  readonly status: 'BLOCKED' | 'READY' | 'UNAVAILABLE';
}

export interface PartyMergeReadinessEvidence {
  readonly version: 1;
  readonly confirmedDuplicateDecisionId: string;
  readonly decisionActorPrincipalId: string;
  readonly absorbedPartyRefs: readonly PartyRef[];
  readonly selectionPolicyVersion: string;
  readonly selectionReason: MergeSurvivorSelectionReason;
  readonly selectionEvidenceChain: readonly MergeSelectionEvidenceStep[];
  readonly blockingReasons: readonly string[];
  readonly consumerStatuses: readonly PartyMergeConsumerReadiness[];
}

export const parties = enableGovernedRls(
  partySchema.table(
    'parties',
    {
      partyId: uuid('party_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      currentType: text('current_type').notNull(),
      currentDisplayName: text('current_display_name'),
      firstName: text('first_name'),
      lastName: text('last_name'),
      businessName: text('business_name'),
      revision: integer('revision').default(1).notNull(),
      /*
       * The revision of the Party's OntOS Search staff entry (`src/services/party-staff-index.service.ts`):
       * allocated in the owner transaction of every change of the entry's facts, strictly growing.
       */
      staffEntryRevision: bigint('staff_entry_revision', { mode: 'bigint' }).default(1n).notNull(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
      archivedAt: timestamp('archived_at', { withTimezone: true }),
    },
    (table) => [
      unique('party_parties_tenant_id_uk').on(table.tenantId, table.partyId),
      // Diacritic/case-insensitive customer name search served by pg_trgm; expression matches party.fold_search_text.
      index('party_parties_display_name_trgm_idx').using(
        'gin',
        sql`party.fold_search_text(${table.currentDisplayName}) public.gin_trgm_ops`,
      ),
      // The exact-name collision check reads archived and merged Parties too, so this index covers every Party.
      index('party_parties_current_name_idx').on(table.tenantId, table.currentDisplayName),
      check('party_parties_type_ck', sql`${table.currentType} in ('PERSON', 'ORGANIZATION', 'UNRESOLVED')`),
      check(
        'party_parties_display_name_ck',
        sql`${table.currentDisplayName} is null or (${table.currentDisplayName} = btrim(${table.currentDisplayName}) and length(${table.currentDisplayName}) > 0)`,
      ),
      check(
        'party_parties_first_name_ck',
        sql`${table.firstName} is null or (${table.firstName} = btrim(${table.firstName}) and length(${table.firstName}) > 0)`,
      ),
      check(
        'party_parties_last_name_ck',
        sql`${table.lastName} is null or (${table.lastName} = btrim(${table.lastName}) and length(${table.lastName}) > 0)`,
      ),
      check(
        'party_parties_business_name_ck',
        sql`${table.businessName} is null or (${table.businessName} = btrim(${table.businessName}) and length(${table.businessName}) > 0)`,
      ),
      check('party_parties_revision_ck', sql`${table.revision} > 0`),
      check('party_parties_staff_entry_revision_ck', sql`${table.staffEntryRevision} > 0`),
      ...gatewayScopedTenantRlsPolicies('party_parties_tenant', table.tenantId, PARTY_REGISTRY_REQUEST_IDENTITY.role),
      sessionScopedTenantReadRlsPolicy('party_parties_tenant', table.tenantId, PARTY_REGISTRY_WORKER_IDENTITY.role),
    ],
  ),
);

/**
 * Stable identity of every Party fact assertion the tenant has ever recorded, current or archived.
 * Corrections and assertion supersede/retract references point here rather than at the current store,
 * so a lossless historical-name transition can retire legacy rows without losing identity, evidence or
 * the correction graph. Rows are appended by the native invoker trigger on `party_fact_assertions` and
 * by the owner preparation that seeds every pre-existing assertion.
 */
export const partyFactAssertionIdentities = enableGovernedRls(
  partySchema.table(
    'party_fact_assertion_identities',
    {
      assertionId: uuid('assertion_id').primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      partyId: uuid('party_id').notNull(),
    },
    (table) => [
      unique('party_fact_assertion_identities_tenant_assertion_uk').on(table.tenantId, table.assertionId),
      foreignKey({
        columns: [table.tenantId, table.partyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_fact_assertion_identities_tenant_party_fk',
      }).onDelete('restrict'),
      ...gatewayScopedTenantRlsPolicies(
        'party_fact_assertion_identities_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

/**
 * Lossless archive of legacy name assertions the current store can no longer hold. `original_assertion`
 * is the exact `to_jsonb` image of the retired current-store row: its original `fact_kind`, state,
 * currency flags, every timestamp, evidence, acceptance, provenance and supersede/retract references.
 * Archiving means "no longer current", never "evidence altered", so the owner preparation only removes a
 * current-store copy whose bytes it has conserved here, and the table is append-only for every role.
 */
export const partyHistoricalNameAssertions = enableGovernedRls(
  partySchema.table(
    'party_historical_name_assertions',
    {
      assertionId: uuid('assertion_id').primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      partyId: uuid('party_id').notNull(),
      originalAssertion: jsonb('original_assertion')
        .$type<{
          readonly assertion_id: typeof partyFactAssertionIdentities.$inferSelect.assertionId;
          readonly tenant_id: typeof partyFactAssertionIdentities.$inferSelect.tenantId;
          readonly party_id: typeof partyFactAssertionIdentities.$inferSelect.partyId;
          readonly fact_kind: 'DISPLAY_NAME';
        }>()
        .notNull(),
      archivedAt: timestamp('archived_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
      foreignKey({
        columns: [table.tenantId, table.assertionId],
        foreignColumns: [partyFactAssertionIdentities.tenantId, partyFactAssertionIdentities.assertionId],
        name: 'party_historical_name_assertions_tenant_assertion_fk',
      }).onDelete('restrict'),
      ...gatewayScopedTenantRlsPolicies(
        'party_historical_name_assertions_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

export const partyFactAssertions = enableGovernedRls(
  partySchema.table(
    'party_fact_assertions',
    {
      assertionId: uuid('assertion_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      partyId: uuid('party_id').notNull(),
      factKind: text('fact_kind').notNull(),
      evidenceEvaluation: jsonb('evidence_evaluation').$type<typeof PartyEvidenceEvaluationSchema.Encoded>(),
      normalizedValue: text('normalized_value').notNull(),
      ...activePeriodColumns(),
      ...provenanceColumns(),
      ...acceptanceColumns(),
      supersedesAssertionId: uuid('supersedes_assertion_id'),
      retractsAssertionId: uuid('retracts_assertion_id'),
    },
    (table) => [
      unique('party_fact_assertions_tenant_id_uk').on(table.tenantId, table.assertionId),
      foreignKey({
        columns: [table.tenantId, table.partyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_fact_assertions_tenant_party_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.supersedesAssertionId],
        foreignColumns: [partyFactAssertionIdentities.tenantId, partyFactAssertionIdentities.assertionId],
        name: 'party_fact_assertions_tenant_supersedes_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.retractsAssertionId],
        foreignColumns: [partyFactAssertionIdentities.tenantId, partyFactAssertionIdentities.assertionId],
        name: 'party_fact_assertions_tenant_retracts_fk',
      }).onDelete('restrict'),
      index('party_fact_assertions_current_idx')
        .on(table.tenantId, table.partyId, table.factKind)
        .where(sql`${table.state} = 'ACTIVE' and ${table.isCurrent}`),
      check(
        'party_fact_assertions_kind_ck',
        sql`${table.factKind} in ('PARTY_TYPE', 'FIRST_NAME', 'LAST_NAME', 'BUSINESS_NAME')`,
      ),
      check(
        'party_fact_assertions_value_ck',
        sql`${table.normalizedValue} = btrim(${table.normalizedValue}) and length(${table.normalizedValue}) > 0`,
      ),
      ...activePeriodConstraints('party_fact_assertions', table),
      externalEvidenceConstraint('party_fact_assertions_external_evidence_ck', table.externalEvidence),
      ...gatewayScopedTenantRlsPolicies(
        'party_fact_assertions_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

export const partyOfficialIdentifiers = enableGovernedRls(
  partySchema.table(
    'party_official_identifiers',
    {
      officialIdentifierId: uuid('official_identifier_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      partyId: uuid('party_id').notNull(),
      identifierTypeKey: text('identifier_type_key').notNull(),
      namespace: text('namespace').notNull(),
      jurisdiction: text('jurisdiction').default('CZ').notNull(),
      normalizedValue: text('normalized_value').notNull(),
      vies: jsonb('vies').$type<ViesObservation>(),
      originalInputDigits: text('original_input_digits'),
      ...activePeriodColumns(),
      provenanceSource: text('provenance_source').notNull(),
      provenanceMethod: text('provenance_method').notNull(),
      externalEvidence: jsonb('external_evidence').$type<EncodedAresAppliedEvidence>(),
      acceptedByActionInvocationId: uuid('accepted_by_action_invocation_id').notNull(),
      acceptedByPrincipalId: uuid('accepted_by_principal_id').notNull(),
      policyVersion: text('policy_version').notNull(),
      supersedesOfficialIdentifierId: uuid('supersedes_official_identifier_id'),
      retractsOfficialIdentifierId: uuid('retracts_official_identifier_id'),
    },
    (table) => [
      unique('party_official_identifiers_tenant_id_uk').on(table.tenantId, table.officialIdentifierId),
      foreignKey({
        columns: [table.tenantId, table.partyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_official_identifiers_tenant_party_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.supersedesOfficialIdentifierId],
        foreignColumns: [table.tenantId, table.officialIdentifierId],
        name: 'party_official_identifiers_tenant_supersedes_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.retractsOfficialIdentifierId],
        foreignColumns: [table.tenantId, table.officialIdentifierId],
        name: 'party_official_identifiers_tenant_retracts_fk',
      }).onDelete('restrict'),
      index('party_official_identifiers_party_idx').on(table.tenantId, table.partyId, table.identifierTypeKey),
      index('party_official_identifiers_value_trgm_idx')
        .using('gin', sql`party.fold_search_text(${table.normalizedValue}) public.gin_trgm_ops`)
        .where(sql`${table.state} = 'ACTIVE' and ${table.isCurrent}`),
      // Exact current IČO lookups (create duplicate check, companyId filter) without scanning every identifier.
      index('party_official_identifiers_current_value_idx')
        .on(table.tenantId, table.identifierTypeKey, table.normalizedValue)
        .where(sql`${table.state} = 'ACTIVE' and ${table.isCurrent}`),
      check('party_official_identifiers_type_ck', sql`${table.identifierTypeKey} in ('ICO', 'CZ_DIC')`),
      check(
        'party_official_identifiers_normalized_value_ck',
        sql`(${table.identifierTypeKey} = 'ICO' and ${table.normalizedValue} ~ '^[0-9]{8}$') or (${table.identifierTypeKey} = 'CZ_DIC' and ${table.normalizedValue} ~ '^CZ[0-9]{8,10}$')`,
      ),
      check(
        'party_official_identifiers_original_input_digits_ck',
        sql`${table.originalInputDigits} is null or (${table.identifierTypeKey} = 'ICO' and ${table.originalInputDigits} ~ '^[0-9]{1,8}$' and lpad(${table.originalInputDigits}, 8, '0') = ${table.normalizedValue})`,
      ),
      ...activePeriodConstraints('party_official_identifiers', table),
      externalEvidenceConstraint('party_official_identifiers_external_evidence_ck', table.externalEvidence),
      ...gatewayScopedTenantRlsPolicies(
        'party_official_identifiers_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
      sessionScopedTenantReadRlsPolicy(
        'party_official_identifiers_tenant',
        table.tenantId,
        PARTY_REGISTRY_WORKER_IDENTITY.role,
      ),
    ],
  ),
);

export const partyContactPoints = enableGovernedRls(
  partySchema.table(
    'party_contact_points',
    {
      contactPointId: uuid('contact_point_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      partyId: uuid('party_id').notNull(),
      contactPointType: text('contact_point_type').notNull(),
      displayValue: text('display_value'),
      normalizedValue: text('normalized_value'),
      normalizationVersion: text('normalization_version'),
      phoneCountryCode: text('phone_country_code'),
      phoneExtension: text('phone_extension'),
      phoneUsage: text('phone_usage'),
      emailUsage: text('email_usage'),
      addressLine1: text('address_line_1'),
      addressLine2: text('address_line_2'),
      city: text('city'),
      postalCode: text('postal_code'),
      region: text('region'),
      countryCode: text('country_code'),
      privacyClassification: text('privacy_classification').notNull(),
      preferred: boolean('preferred').default(false).notNull(),
      revision: integer('revision').default(1).notNull(),
      ...endedPeriodColumns(),
      ...provenanceColumns(),
      additionalEvidenceRefs: jsonb('additional_evidence_refs').$type<readonly string[]>().default([]).notNull(),
      ...acceptanceColumns(),
      supersedesContactPointId: uuid('supersedes_contact_point_id'),
      retractsContactPointId: uuid('retracts_contact_point_id'),
    },
    (table) => [
      unique('party_contact_points_tenant_id_uk').on(table.tenantId, table.contactPointId),
      unique('party_contact_points_tenant_party_id_uk').on(table.tenantId, table.partyId, table.contactPointId),
      foreignKey({
        columns: [table.tenantId, table.partyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_contact_points_tenant_party_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.supersedesContactPointId],
        foreignColumns: [table.tenantId, table.contactPointId],
        name: 'party_contact_points_tenant_supersedes_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.retractsContactPointId],
        foreignColumns: [table.tenantId, table.contactPointId],
        name: 'party_contact_points_tenant_retracts_fk',
      }).onDelete('restrict'),
      index('party_contact_points_current_idx')
        .on(table.tenantId, table.partyId, table.contactPointType)
        .where(sql`${table.state} = 'ACTIVE' and ${table.isCurrent}`),
      index('party_contact_points_display_value_trgm_idx')
        .using('gin', sql`party.fold_search_text(${table.displayValue}) public.gin_trgm_ops`)
        .where(sql`${table.state} = 'ACTIVE' and ${table.isCurrent} and ${table.privacyClassification} <> 'PERSONAL'`),
      index('party_contact_points_city_trgm_idx')
        .using('gin', sql`party.fold_search_text(${table.city}) public.gin_trgm_ops`)
        .where(sql`${table.state} = 'ACTIVE' and ${table.isCurrent} and ${table.privacyClassification} <> 'PERSONAL'`),
      index('party_contact_points_phone_trgm_idx')
        .using('gin', sql`party.phone_search_digits(${table.displayValue}) public.gin_trgm_ops`)
        .where(
          sql`${table.state} = 'ACTIVE' and ${table.isCurrent} and ${table.privacyClassification} <> 'PERSONAL' and ${table.contactPointType} = 'PHONE'`,
        ),
      uniqueIndex('party_contact_points_current_preferred_uk')
        .on(table.tenantId, table.partyId, table.contactPointType)
        .where(
          sql`${table.preferred} and ${table.contactPointType} in ('EMAIL', 'PHONE') and ${table.state} = 'ACTIVE' and ${table.isCurrent}`,
        ),
      check('party_contact_points_type_ck', sql`${table.contactPointType} in ('EMAIL', 'PHONE', 'ADDRESS')`),
      check(
        'party_contact_points_shape_ck',
        sql`(${table.contactPointType} = 'EMAIL' and length(btrim(${table.displayValue})) > 0 and length(btrim(${table.normalizedValue})) > 0 and length(btrim(${table.normalizationVersion})) > 0 and ${table.phoneCountryCode} is null and ${table.phoneExtension} is null and ${table.addressLine1} is null and ${table.city} is null and ${table.postalCode} is null and ${table.countryCode} is null) or (${table.contactPointType} = 'PHONE' and length(btrim(${table.displayValue})) > 0 and ${table.normalizedValue} ~ '^\\+[1-9][0-9]{6,14}$' and length(btrim(${table.normalizationVersion})) > 0 and (${table.phoneCountryCode} is null or ${table.phoneCountryCode} ~ '^[A-Z]{2}$') and (${table.phoneExtension} is null or ${table.phoneExtension} ~ '^[0-9]{1,12}$') and ${table.addressLine1} is null and ${table.city} is null and ${table.postalCode} is null and ${table.countryCode} is null) or (${table.contactPointType} = 'ADDRESS' and ${table.normalizedValue} is null and ${table.normalizationVersion} is null and ${table.phoneCountryCode} is null and ${table.phoneExtension} is null and ${table.countryCode} ~ '^[A-Z]{2}$' and num_nonnulls(nullif(btrim(${table.addressLine1}), ''), nullif(btrim(${table.addressLine2}), ''), nullif(btrim(${table.city}), ''), nullif(btrim(${table.postalCode}), ''), nullif(btrim(${table.region}), '')) >= 2 and not ${table.preferred})`,
      ),
      check(
        'party_contact_points_phone_usage_ck',
        sql`${table.phoneUsage} is null or (${table.contactPointType} = 'PHONE' and ${table.phoneUsage} in ('MOBILE', 'LANDLINE', 'FAX'))`,
      ),
      check(
        'party_contact_points_email_usage_ck',
        sql`${table.emailUsage} is null or (${table.contactPointType} = 'EMAIL' and ${table.emailUsage} = 'DOCUMENTS' and not ${table.preferred})`,
      ),
      check(
        'party_contact_points_privacy_ck',
        sql`${table.privacyClassification} in ('PUBLIC', 'BUSINESS_SENSITIVE', 'PERSONAL')`,
      ),
      check(
        'party_contact_points_additional_evidence_ck',
        sql`jsonb_typeof(${table.additionalEvidenceRefs}) = 'array' and jsonb_array_length(${table.additionalEvidenceRefs}) <= 32`,
      ),
      ...activePeriodConstraints('party_contact_points', table),
      ...contactEvidenceConstraints('party_contact_points', table),
      check('party_contact_points_revision_ck', sql`${table.revision} > 0`),
      externalEvidenceConstraint('party_contact_points_external_evidence_ck', table.externalEvidence),
      ...gatewayScopedTenantRlsPolicies(
        'party_contact_points_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
      sessionScopedTenantReadRlsPolicy(
        'party_contact_points_tenant',
        table.tenantId,
        PARTY_REGISTRY_WORKER_IDENTITY.role,
      ),
    ],
  ),
);

export const partyContactPointPurposes = enableGovernedRls(
  partySchema.table(
    'party_contact_point_purposes',
    {
      contactPointPurposeId: uuid('contact_point_purpose_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      partyId: uuid('party_id').notNull(),
      contactPointId: uuid('contact_point_id').notNull(),
      purposeKey: text('purpose_key').notNull(),
      registryContext: text('registry_context').default('GENERAL').notNull(),
      jurisdiction: text('jurisdiction').default('ZZ').notNull(),
      preferred: boolean('preferred').default(false).notNull(),
      ...endedPeriodColumns(),
      ...provenanceColumns(),
      ...acceptanceColumns(),
      revision: integer('revision').default(1).notNull(),
    },
    (table) => [
      unique('party_contact_point_purposes_tenant_id_uk').on(table.tenantId, table.contactPointPurposeId),
      foreignKey({
        columns: [table.tenantId, table.partyId, table.contactPointId],
        foreignColumns: [partyContactPoints.tenantId, partyContactPoints.partyId, partyContactPoints.contactPointId],
        name: 'party_contact_point_purposes_contact_fk',
      }).onDelete('restrict'),
      // The purposes of the addresses a read shows or a write changes, ended ones included.
      index('party_contact_point_purposes_contact_idx').on(table.tenantId, table.contactPointId),
      index('party_contact_point_purposes_current_idx')
        .on(table.tenantId, table.partyId, table.purposeKey)
        .where(sql`${table.state} = 'ACTIVE' and ${table.isCurrent}`),
      uniqueIndex('party_contact_point_purposes_current_preferred_uk')
        .on(table.tenantId, table.partyId, table.purposeKey, table.registryContext, table.jurisdiction)
        .where(sql`${table.preferred} and ${table.state} = 'ACTIVE' and ${table.isCurrent}`),
      uniqueIndex('party_contact_point_purposes_current_registered_uk')
        .on(table.tenantId, table.partyId, table.registryContext, table.jurisdiction)
        .where(sql`${table.purposeKey} = 'REGISTERED' and ${table.state} = 'ACTIVE' and ${table.isCurrent}`),
      check(
        'party_contact_point_purposes_key_ck',
        sql`${table.purposeKey} in ('REGISTERED', 'BILLING', 'DELIVERY', 'CORRESPONDENCE')`,
      ),
      check(
        'party_contact_point_purposes_registry_ck',
        sql`(${table.registryContext} = 'GENERAL' and ${table.jurisdiction} = 'ZZ') or (${table.purposeKey} = 'REGISTERED' and ${table.registryContext} = 'ARES' and ${table.jurisdiction} = 'CZ')`,
      ),
      ...activePeriodConstraints('party_contact_point_purposes', table),
      ...contactEvidenceConstraints('party_contact_point_purposes', table),
      check('party_contact_point_purposes_revision_ck', sql`${table.revision} > 0`),
      externalEvidenceConstraint('party_contact_point_purposes_external_evidence_ck', table.externalEvidence),
      ...gatewayScopedTenantRlsPolicies(
        'party_contact_point_purposes_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

export const partyRelationships = enableGovernedRls(
  partySchema.table(
    'party_relationships',
    {
      relationshipId: uuid('relationship_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      fromPartyId: uuid('from_party_id').notNull(),
      toPartyId: uuid('to_party_id').notNull(),
      relationshipType: text('relationship_type').notNull(),
      revision: integer('revision').default(1).notNull(),
      validFrom: timestamp('valid_from', { withTimezone: true }),
      validTo: validTo(),
      recordedAt: recordedAt(),
      assertionState: text('assertion_state').default('ACTIVE').notNull(),
      provenanceSource: text('provenance_source').notNull(),
      provenanceMethod: text('provenance_method').notNull(),
      acceptedByActionInvocationId: uuid('accepted_by_action_invocation_id').notNull(),
      acceptedByPrincipalId: uuid('accepted_by_principal_id').notNull(),
      policyVersion: text('policy_version').notNull(),
      endReason: text('end_reason'),
      endProvenanceSource: text('end_provenance_source'),
      endProvenanceMethod: text('end_provenance_method'),
      endEvidenceReference: text('end_evidence_reference'),
      endedByActionInvocationId: uuid('ended_by_action_invocation_id'),
      endedByPrincipalId: uuid('ended_by_principal_id'),
      endedRecordedAt: timestamp('ended_recorded_at', { withTimezone: true }),
      supersedesRelationshipId: uuid('supersedes_relationship_id'),
      retractsRelationshipId: uuid('retracts_relationship_id'),
    },
    (table) => [
      unique('party_relationships_tenant_id_uk').on(table.tenantId, table.relationshipId),
      foreignKey({
        columns: [table.tenantId, table.fromPartyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_relationships_tenant_from_party_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.toPartyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_relationships_tenant_to_party_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.supersedesRelationshipId],
        foreignColumns: [table.tenantId, table.relationshipId],
        name: 'party_relationships_tenant_supersedes_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.retractsRelationshipId],
        foreignColumns: [table.tenantId, table.relationshipId],
        name: 'party_relationships_tenant_retracts_fk',
      }).onDelete('restrict'),
      index('party_relationships_interval_idx').on(
        table.tenantId,
        table.fromPartyId,
        table.toPartyId,
        table.relationshipType,
        table.validFrom,
        table.validTo,
      ),
      check('party_relationships_type_ck', sql`${table.relationshipType} = 'CONTACT_PERSON_OF'`),
      check('party_relationships_endpoints_ck', sql`${table.fromPartyId} <> ${table.toPartyId}`),
      check(
        'party_relationships_interval_ck',
        sql`${table.validTo} is null or ${table.validFrom} is null or ${table.validTo} > ${table.validFrom}`,
      ),
      check(
        'party_relationships_assertion_state_ck',
        sql`${table.assertionState} in ('ACTIVE', 'SUPERSEDED', 'RETRACTED', 'DISPUTED')`,
      ),
      check('party_relationships_revision_ck', sql`${table.revision} > 0`),
      check(
        'party_relationships_end_reason_ck',
        sql`${table.endReason} is null or (${table.endReason} = btrim(${table.endReason}) and length(${table.endReason}) > 0)`,
      ),
      check(
        'party_relationships_end_provenance_ck',
        sql`(${table.endProvenanceSource} is null and ${table.endProvenanceMethod} is null and ${table.endEvidenceReference} is null and ${table.endedByActionInvocationId} is null and ${table.endedByPrincipalId} is null and ${table.endedRecordedAt} is null and ${table.endReason} is null) or (${table.validTo} is not null and length(btrim(${table.endProvenanceSource})) > 0 and length(btrim(${table.endProvenanceMethod})) > 0 and ${table.endedByActionInvocationId} is not null and ${table.endedByPrincipalId} is not null and ${table.endedRecordedAt} is not null)`,
      ),
      ...gatewayScopedTenantRlsPolicies(
        'party_relationships_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

export const counterparties = enableGovernedRls(
  partySchema.table(
    'counterparties',
    {
      counterpartyId: uuid('counterparty_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      partyId: uuid('party_id').notNull(),
      legalEntityId: uuid('legal_entity_id').notNull(),
      creationReason: text('creation_reason').notNull(),
      evidenceRefs: jsonb('evidence_refs').$type<readonly string[]>().notNull(),
      sourceRecordRefs: jsonb('source_record_refs').$type<readonly string[]>().notNull(),
      provenanceSource: text('provenance_source').notNull(),
      provenanceMethod: text('provenance_method').notNull(),
      acceptedByActionInvocationId: uuid('accepted_by_action_invocation_id').notNull(),
      acceptedByPrincipalId: uuid('accepted_by_principal_id').notNull(),
      policyVersion: text('policy_version').notNull(),
      recordedAt: recordedAt(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
      archivedAt: timestamp('archived_at', { withTimezone: true }),
    },
    (table) => [
      unique('party_counterparties_tenant_id_uk').on(table.tenantId, table.counterpartyId),
      unique('party_counterparties_scope_id_uk').on(table.tenantId, table.legalEntityId, table.counterpartyId),
      unique('party_counterparties_projection_source_uk').on(
        table.tenantId,
        table.counterpartyId,
        table.legalEntityId,
        table.partyId,
      ),
      unique('party_counterparties_context_uk').on(table.tenantId, table.partyId, table.legalEntityId),
      foreignKey({
        columns: [table.tenantId, table.partyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_counterparties_tenant_party_fk',
      }).onDelete('restrict'),
      index('party_counterparties_current_idx')
        .on(table.tenantId, table.legalEntityId, table.partyId)
        .where(sql`${table.archivedAt} is null`),
      // Ordered customer-list pages (including pages past the first 500 rows) scan this index.
      index('party_counterparties_scope_created_idx').on(
        table.tenantId,
        table.legalEntityId,
        table.createdAt,
        table.counterpartyId,
      ),
      check(
        'party_counterparties_creation_reason_ck',
        sql`${table.creationReason} = btrim(${table.creationReason}) and length(${table.creationReason}) > 0`,
      ),
      check(
        'party_counterparties_evidence_ck',
        sql`jsonb_typeof(${table.evidenceRefs}) = 'array' and jsonb_array_length(${table.evidenceRefs}) between 1 and 32 and jsonb_typeof(${table.sourceRecordRefs}) = 'array' and jsonb_array_length(${table.sourceRecordRefs}) <= 32`,
      ),
      ...gatewayScopedTenantLegalEntityRlsPolicies(
        'party_counterparties_scope',
        table.tenantId,
        table.legalEntityId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
      sessionScopedTenantLegalEntityReadRlsPolicy(
        'party_counterparties_scope',
        table.tenantId,
        table.legalEntityId,
        PARTY_REGISTRY_WORKER_IDENTITY.role,
      ),
    ],
  ),
);

export const counterpartyRolePeriods = enableGovernedRls(
  partySchema.table(
    'counterparty_role_periods',
    {
      rolePeriodId: uuid('role_period_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      legalEntityId: uuid('legal_entity_id').notNull(),
      counterpartyId: uuid('counterparty_id').notNull(),
      roleType: text('role_type').notNull(),
      addReason: text('add_reason').notNull(),
      addEvidenceRefs: jsonb('add_evidence_refs').$type<readonly string[]>().notNull(),
      validFrom: validFrom(),
      validTo: validTo(),
      recordedAt: recordedAt(),
      state: text('state').default('ACTIVE').notNull(),
      isCurrent: boolean('is_current').default(false).notNull(),
      endReason: text('end_reason'),
      endProvenanceSource: text('end_provenance_source'),
      endProvenanceMethod: text('end_provenance_method'),
      endEvidenceRefs: jsonb('end_evidence_refs').$type<readonly string[]>(),
      endedByActionInvocationId: uuid('ended_by_action_invocation_id'),
      endedByPrincipalId: uuid('ended_by_principal_id'),
      endedRecordedAt: timestamp('ended_recorded_at', { withTimezone: true }),
      provenanceSource: text('provenance_source').notNull(),
      provenanceMethod: text('provenance_method').notNull(),
      acceptedByActionInvocationId: uuid('accepted_by_action_invocation_id').notNull(),
      acceptedByPrincipalId: uuid('accepted_by_principal_id').notNull(),
      policyVersion: text('policy_version').notNull(),
    },
    (table) => [
      unique('party_counterparty_role_periods_tenant_id_uk').on(table.tenantId, table.rolePeriodId),
      unique('party_counterparty_role_periods_projection_source_uk').on(
        table.tenantId,
        table.counterpartyId,
        table.rolePeriodId,
      ),
      foreignKey({
        columns: [table.tenantId, table.legalEntityId, table.counterpartyId],
        foreignColumns: [counterparties.tenantId, counterparties.legalEntityId, counterparties.counterpartyId],
        name: 'party_role_periods_scope_counterparty_fk',
      }).onDelete('restrict'),
      // Current CUSTOMER role lookup for each Counterparty in the ordered list page.
      index('party_counterparty_role_periods_active_lookup_idx')
        .on(table.tenantId, table.legalEntityId, table.counterpartyId, table.roleType)
        .where(sql`${table.state} = 'ACTIVE'`),
      check('party_counterparty_role_periods_type_ck', sql`${table.roleType} in ('CUSTOMER', 'SUPPLIER')`),
      check(
        'party_counterparty_role_periods_interval_ck',
        sql`${table.validTo} is null or ${table.validTo} >= ${table.validFrom}`,
      ),
      check(
        'party_counterparty_role_periods_state_ck',
        sql`${table.state} in ('ACTIVE', 'ENDED', 'SUPERSEDED', 'RETRACTED', 'DISPUTED') and (${table.state} = 'ACTIVE' or not ${table.isCurrent})`,
      ),
      check(
        'party_counterparty_role_periods_add_evidence_ck',
        sql`${table.addReason} = btrim(${table.addReason}) and length(${table.addReason}) > 0 and jsonb_typeof(${table.addEvidenceRefs}) = 'array' and jsonb_array_length(${table.addEvidenceRefs}) between 1 and 32`,
      ),
      check(
        'party_counterparty_role_periods_end_evidence_ck',
        sql`((${table.state} = 'ACTIVE' and ((${table.validTo} is null and ${table.endReason} is null and ${table.endEvidenceRefs} is null and ${table.endedByActionInvocationId} is null and ${table.endedByPrincipalId} is null and ${table.endedRecordedAt} is null) or (${table.validTo} is not null and length(btrim(${table.endReason})) > 0 and jsonb_typeof(${table.endEvidenceRefs}) = 'array' and jsonb_array_length(${table.endEvidenceRefs}) between 1 and 32 and ${table.endedByActionInvocationId} is not null and ${table.endedByPrincipalId} is not null and ${table.endedRecordedAt} is not null))) or (${table.state} = 'ENDED' and ${table.validTo} is not null and length(btrim(${table.endReason})) > 0 and jsonb_typeof(${table.endEvidenceRefs}) = 'array' and jsonb_array_length(${table.endEvidenceRefs}) between 1 and 32 and ${table.endedByActionInvocationId} is not null and ${table.endedByPrincipalId} is not null and ${table.endedRecordedAt} is not null) or (${table.state} in ('SUPERSEDED', 'RETRACTED', 'DISPUTED'))) and ((${table.validTo} is null and ${table.endProvenanceSource} is null and ${table.endProvenanceMethod} is null) or (${table.validTo} is not null and ${table.endProvenanceSource} = btrim(${table.endProvenanceSource}) and length(${table.endProvenanceSource}) > 0 and ${table.endProvenanceMethod} = btrim(${table.endProvenanceMethod}) and length(${table.endProvenanceMethod}) > 0))`,
      ),
      ...gatewayScopedTenantLegalEntityRlsPolicies(
        'party_role_periods_scope',
        table.tenantId,
        table.legalEntityId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
      sessionScopedTenantLegalEntityReadRlsPolicy(
        'party_role_periods_scope',
        table.tenantId,
        table.legalEntityId,
        PARTY_REGISTRY_WORKER_IDENTITY.role,
      ),
    ],
  ),
);

export const counterpartyAdminReadModels = enableGovernedRls(
  partySchema.table(
    'counterparty_admin_read_models',
    {
      counterpartyId: uuid('counterparty_id').primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      legalEntityId: uuid('legal_entity_id').notNull(),
      storedPartyId: uuid('stored_party_id').notNull(),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
      archivedAt: timestamp('archived_at', { withTimezone: true }),
    },
    (table) => [
      unique('party_counterparty_admin_models_tenant_id_uk').on(table.tenantId, table.counterpartyId),
      foreignKey({
        columns: [table.tenantId, table.counterpartyId, table.legalEntityId, table.storedPartyId],
        foreignColumns: [
          counterparties.tenantId,
          counterparties.counterpartyId,
          counterparties.legalEntityId,
          counterparties.partyId,
        ],
        name: 'party_counterparty_admin_model_source_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.storedPartyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_counterparty_admin_model_party_fk',
      }).onDelete('restrict'),
      ...gatewayScopedTenantLegalEntityRlsPolicies(
        'counterparty_admin_read_models_tenant',
        table.tenantId,
        table.legalEntityId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

export const counterpartyRoleAdminReadModels = enableGovernedRls(
  partySchema.table(
    'counterparty_role_admin_read_models',
    {
      rolePeriodId: uuid('role_period_id').primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      counterpartyId: uuid('counterparty_id').notNull(),
      roleType: text('role_type').notNull(),
      addReason: text('add_reason').notNull(),
      addEvidenceRefs: jsonb('add_evidence_refs').$type<readonly string[]>().notNull(),
      validFrom: validFrom(),
      validTo: validTo(),
      recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
      state: text('state').notNull(),
      endReason: text('end_reason'),
      endProvenanceSource: text('end_provenance_source'),
      endProvenanceMethod: text('end_provenance_method'),
      endEvidenceRefs: jsonb('end_evidence_refs').$type<readonly string[]>(),
      provenanceSource: text('provenance_source').notNull(),
      provenanceMethod: text('provenance_method').notNull(),
    },
    (table) => [
      unique('party_counterparty_role_admin_models_tenant_id_uk').on(table.tenantId, table.rolePeriodId),
      foreignKey({
        columns: [table.tenantId, table.counterpartyId, table.rolePeriodId],
        foreignColumns: [
          counterpartyRolePeriods.tenantId,
          counterpartyRolePeriods.counterpartyId,
          counterpartyRolePeriods.rolePeriodId,
        ],
        name: 'party_counterparty_role_admin_model_source_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.counterpartyId],
        foreignColumns: [counterpartyAdminReadModels.tenantId, counterpartyAdminReadModels.counterpartyId],
        name: 'party_counterparty_role_admin_model_counterparty_fk',
      }).onDelete('restrict'),
      index('party_counterparty_role_admin_models_history_idx').on(
        table.tenantId,
        table.counterpartyId,
        table.validFrom,
        table.roleType,
      ),
      check('party_counterparty_role_admin_models_type_ck', sql`${table.roleType} in ('CUSTOMER', 'SUPPLIER')`),
      check(
        'party_counterparty_role_admin_models_state_ck',
        sql`${table.state} in ('ACTIVE', 'ENDED', 'SUPERSEDED', 'RETRACTED', 'DISPUTED')`,
      ),
      check(
        'party_counterparty_role_admin_models_interval_ck',
        sql`${table.validTo} is null or ${table.validTo} >= ${table.validFrom}`,
      ),
      check(
        'party_counterparty_role_admin_models_add_evidence_ck',
        sql`${table.addReason} = btrim(${table.addReason}) and length(${table.addReason}) > 0 and jsonb_typeof(${table.addEvidenceRefs}) = 'array' and jsonb_array_length(${table.addEvidenceRefs}) between 1 and 32`,
      ),
      check(
        'party_counterparty_role_admin_models_end_evidence_ck',
        sql`(${table.validTo} is null and ${table.endReason} is null and ${table.endProvenanceSource} is null and ${table.endProvenanceMethod} is null and ${table.endEvidenceRefs} is null) or (${table.validTo} is not null and length(btrim(${table.endReason})) > 0 and length(btrim(${table.endProvenanceSource})) > 0 and length(btrim(${table.endProvenanceMethod})) > 0 and jsonb_typeof(${table.endEvidenceRefs}) = 'array' and jsonb_array_length(${table.endEvidenceRefs}) between 1 and 32)`,
      ),
      pgPolicy('counterparty_role_admin_read_models_tenant_select', {
        for: 'select',
        to: PARTY_REGISTRY_REQUEST_IDENTITY.role,
        using: sql`${table.tenantId} = (select trust.current_tenant_id()) and exists (select 1 from party.counterparty_admin_read_models as parent where parent.tenant_id = ${table.tenantId} and parent.counterparty_id = ${table.counterpartyId})`,
      }),
      pgPolicy('counterparty_role_admin_read_models_tenant_insert', {
        for: 'insert',
        to: PARTY_REGISTRY_REQUEST_IDENTITY.role,
        withCheck: sql`${table.tenantId} = (select trust.current_tenant_id()) and exists (select 1 from party.counterparty_admin_read_models as parent where parent.tenant_id = ${table.tenantId} and parent.counterparty_id = ${table.counterpartyId})`,
      }),
      pgPolicy('counterparty_role_admin_read_models_tenant_update', {
        for: 'update',
        to: PARTY_REGISTRY_REQUEST_IDENTITY.role,
        using: sql`${table.tenantId} = (select trust.current_tenant_id()) and exists (select 1 from party.counterparty_admin_read_models as parent where parent.tenant_id = ${table.tenantId} and parent.counterparty_id = ${table.counterpartyId})`,
        withCheck: sql`${table.tenantId} = (select trust.current_tenant_id()) and exists (select 1 from party.counterparty_admin_read_models as parent where parent.tenant_id = ${table.tenantId} and parent.counterparty_id = ${table.counterpartyId})`,
      }),
      pgPolicy('counterparty_role_admin_read_models_tenant_delete', {
        for: 'delete',
        to: PARTY_REGISTRY_REQUEST_IDENTITY.role,
        using: sql`${table.tenantId} = (select trust.current_tenant_id()) and exists (select 1 from party.counterparty_admin_read_models as parent where parent.tenant_id = ${table.tenantId} and parent.counterparty_id = ${table.counterpartyId})`,
      }),
    ],
  ),
);

export const duplicateCandidateCases = enableGovernedRls(
  partySchema.table(
    'duplicate_candidate_cases',
    {
      candidateCaseId: uuid('candidate_case_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      candidateFingerprint: text('candidate_fingerprint').notNull(),
      evaluationFingerprint: text('evaluation_fingerprint').notNull(),
      priorCandidateCaseId: uuid('prior_candidate_case_id'),
      candidateSnapshot: jsonb('candidate_snapshot').$type<PartyCandidateSnapshot>().notNull(),
      evaluatedEvidence: jsonb('evaluated_evidence').$type<readonly PartyEvidenceExplanation[]>().notNull(),
      matchRuleVersion: text('match_rule_version').notNull(),
      lifecycleState: text('lifecycle_state').default('OPEN').notNull(),
      revision: integer('revision').default(1).notNull(),
      assignedPrincipalId: uuid('assigned_principal_id'),
      resolutionOutcome: text('resolution_outcome'),
      selectedPartyId: uuid('selected_party_id'),
      resolutionActionInvocationId: uuid('resolution_action_invocation_id'),
      resolutionReason: text('resolution_reason'),
      resolvedAt: timestamp('resolved_at', { withTimezone: true }),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (table) => [
      unique('party_duplicate_cases_tenant_id_uk').on(table.tenantId, table.candidateCaseId),
      uniqueIndex('party_duplicate_cases_fingerprint_uk')
        .on(table.tenantId, table.evaluationFingerprint, table.matchRuleVersion)
        .where(sql`${table.lifecycleState} in ('OPEN', 'NEEDS_EVIDENCE')`),
      index('party_duplicate_cases_input_history_idx').on(table.tenantId, table.candidateFingerprint, table.createdAt),
      foreignKey({
        columns: [table.tenantId, table.priorCandidateCaseId],
        foreignColumns: [table.tenantId, table.candidateCaseId],
        name: 'party_duplicate_cases_prior_case_fk',
      }).onDelete('restrict'),
      check(
        'party_duplicate_cases_prior_case_ck',
        sql`${table.priorCandidateCaseId} is null or ${table.priorCandidateCaseId} <> ${table.candidateCaseId}`,
      ),
      check('party_duplicate_cases_evaluation_fingerprint_ck', sql`${table.evaluationFingerprint} ~ '^[0-9a-f]{64}$'`),
      foreignKey({
        columns: [table.tenantId, table.selectedPartyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_duplicate_cases_selected_party_fk',
      }).onDelete('restrict'),
      check('party_duplicate_cases_fingerprint_ck', sql`${table.candidateFingerprint} ~ '^[0-9a-f]{64}$'`),
      check(
        'party_duplicate_cases_snapshot_ck',
        sql`coalesce(jsonb_typeof(${table.candidateSnapshot}), '') = 'object' and coalesce(jsonb_typeof(${table.candidateSnapshot}->'firstName'), '') in ('string', 'null') and (${table.candidateSnapshot}->'firstName' = 'null'::jsonb or ((${table.candidateSnapshot}->>'firstName') = btrim(${table.candidateSnapshot}->>'firstName') and length(${table.candidateSnapshot}->>'firstName') > 0)) and coalesce(jsonb_typeof(${table.candidateSnapshot}->'lastName'), '') in ('string', 'null') and (${table.candidateSnapshot}->'lastName' = 'null'::jsonb or ((${table.candidateSnapshot}->>'lastName') = btrim(${table.candidateSnapshot}->>'lastName') and length(${table.candidateSnapshot}->>'lastName') > 0)) and coalesce(jsonb_typeof(${table.candidateSnapshot}->'businessName'), '') in ('string', 'null') and (${table.candidateSnapshot}->'businessName' = 'null'::jsonb or ((${table.candidateSnapshot}->>'businessName') = btrim(${table.candidateSnapshot}->>'businessName') and length(${table.candidateSnapshot}->>'businessName') > 0)) and coalesce(jsonb_typeof(${table.candidateSnapshot}->'provenance'), '') = 'object' and coalesce(length(btrim(${table.candidateSnapshot}->'provenance'->>'source')), 0) between 1 and 500 and coalesce(length(btrim(${table.candidateSnapshot}->'provenance'->>'method')), 0) between 1 and 500 and coalesce(${table.candidateSnapshot}->>'validFrom', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{3})?Z$'`,
      ),
      check('party_duplicate_cases_revision_ck', sql`${table.revision} > 0`),
      check(
        'party_duplicate_cases_lifecycle_ck',
        sql`${table.lifecycleState} in ('OPEN', 'NEEDS_EVIDENCE', 'RESOLVED', 'DISMISSED')`,
      ),
      check(
        'party_duplicate_cases_resolution_ck',
        sql`${table.resolutionOutcome} is null or ${table.resolutionOutcome} in ('MATCH_EXISTING', 'CREATE_NEW', 'CORRECT_CLAIM_AND_MATCH', 'NEEDS_EVIDENCE', 'DISMISSED_AS_NON_SUBJECT', 'CONFIRMED_DUPLICATE_PARTIES')`,
      ),
      ...gatewayScopedTenantRlsPolicies(
        'party_duplicate_cases_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

export const duplicateCandidateCaseParties = enableGovernedRls(
  partySchema.table(
    'duplicate_candidate_case_parties',
    {
      candidateCasePartyId: uuid('candidate_case_party_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      candidateCaseId: uuid('candidate_case_id').notNull(),
      partyId: uuid('party_id').notNull(),
      rank: integer('rank').notNull(),
      evidenceExplanation: jsonb('evidence_explanation').$type<PartyEvidenceExplanation>().notNull(),
    },
    (table) => [
      unique('party_case_parties_tenant_id_uk').on(table.tenantId, table.candidateCasePartyId),
      unique('party_case_parties_candidate_party_uk').on(table.tenantId, table.candidateCaseId, table.partyId),
      foreignKey({
        columns: [table.tenantId, table.candidateCaseId],
        foreignColumns: [duplicateCandidateCases.tenantId, duplicateCandidateCases.candidateCaseId],
        name: 'party_case_parties_tenant_case_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.partyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_duplicate_candidate_case_parties_tenant_party_fk',
      }).onDelete('restrict'),
      check('party_case_parties_rank_ck', sql`${table.rank} > 0`),
      ...gatewayScopedTenantRlsPolicies(
        'party_case_parties_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

/**
 * The record a client source named in a match decision. Row security lets only a leakproof comparison reach an index,
 * which reading the evidence document is not; this owner function is, and the index is on it.
 */
export const decisionSourceRecordId = ({ evidenceEvaluation }: { readonly evidenceEvaluation: AnyPgColumn }) =>
  sql<string | null>`party.decision_source_record_id_v1(${evidenceEvaluation})`;

export const partyMatchDecisions = enableGovernedRls(
  partySchema.table(
    'party_match_decisions',
    {
      matchDecisionId: uuid('match_decision_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      actionInvocationId: uuid('action_invocation_id').notNull(),
      candidateFingerprint: text('candidate_fingerprint').notNull(),
      matchRuleVersion: text('match_rule_version').notNull(),
      operation: text('operation').notNull().default('LEGACY'),
      committedCreateOutcome: text('committed_create_outcome'),
      evidenceEvaluation: jsonb('evidence_evaluation').$type<typeof PartyEvidenceEvaluationSchema.Encoded>(),
      outcome: text('outcome').notNull(),
      partyId: uuid('party_id'),
      candidateCaseId: uuid('candidate_case_id'),
      evidenceExplanation: jsonb('evidence_explanation').$type<readonly PartyEvidenceExplanation[]>().notNull(),
      decidedAt: timestamp('decided_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
      index('party_match_decisions_source_record_idx')
        .on(table.tenantId, decisionSourceRecordId(table))
        .where(sql`${decisionSourceRecordId(table)} is not null`),
      unique('party_match_decisions_tenant_id_uk').on(table.tenantId, table.matchDecisionId),
      unique('party_match_decisions_action_invocation_uk').on(table.tenantId, table.actionInvocationId),
      foreignKey({
        columns: [table.tenantId, table.partyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_match_decisions_tenant_party_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.candidateCaseId],
        foreignColumns: [duplicateCandidateCases.tenantId, duplicateCandidateCases.candidateCaseId],
        name: 'party_match_decisions_tenant_case_fk',
      }).onDelete('restrict'),
      check('party_match_decisions_fingerprint_ck', sql`${table.candidateFingerprint} ~ '^[0-9a-f]{64}$'`),
      check(
        'party_match_decisions_outcome_ck',
        sql`${table.outcome} in ('CREATED', 'MATCHED', 'NO_MATCH', 'AMBIGUOUS')`,
      ),
      check(
        'party_match_decisions_result_ck',
        sql`(${table.outcome} in ('CREATED', 'MATCHED') and ${table.partyId} is not null and ${table.candidateCaseId} is null) or (${table.outcome} = 'AMBIGUOUS' and ${table.partyId} is null and ${table.candidateCaseId} is not null) or (${table.outcome} = 'NO_MATCH' and ${table.partyId} is null and ${table.candidateCaseId} is null)`,
      ),
      check(
        'party_match_decisions_operation_ck',
        sql`${table.operation} in ('CREATE', 'MATCH', 'REVIEW_MATCH', 'REVIEW_CREATE', 'LIFECYCLE', 'LEGACY')`,
      ),
      check(
        'party_match_decisions_create_result_ck',
        sql`case when ${table.operation} in ('CREATE', 'REVIEW_CREATE') then ${table.committedCreateOutcome} is not null and ${table.outcome} <> 'NO_MATCH' and ${table.committedCreateOutcome} = case when ${table.outcome} = 'MATCHED' then 'MATCHED_EXISTING' else ${table.outcome} end else ${table.committedCreateOutcome} is null end`,
      ),
      ...gatewayScopedTenantRlsPolicies(
        'party_match_decisions_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

/** An opaque owner version. Request and worker roles cannot publish a new epoch. */
export const partyIcoCorrelationEpochs = enableGovernedRls(
  partySchema.table(
    'party_ico_correlation_epochs',
    {
      tenantId: uuid('tenant_id').primaryKey(),
      epoch: uuid('epoch').defaultRandom().notNull(),
    },
    (table) => [
      ...gatewayScopedTenantRlsPolicies(
        'party_ico_correlation_epoch',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

/** A tenant cutover fence is immutable and has no expiry or implicit reset. */
export const partyLegacyIcoAuthorityFences = enableGovernedRls(
  partySchema.table(
    'party_legacy_ico_authority_fences',
    {
      tenantId: uuid('tenant_id').primaryKey(),
      fenceId: uuid('fence_id').defaultRandom().notNull(),
      snapshotVersion: text('snapshot_version').notNull(),
      fencedAt: timestamp('fenced_at', { withTimezone: true }).defaultNow().notNull(),
      actionInvocationId: uuid('action_invocation_id').notNull(),
      principalId: uuid('principal_id').notNull(),
      migrationPlanRef: text('migration_plan_ref').notNull(),
    },
    (table) => [
      unique('party_legacy_ico_authority_fences_tenant_id_uk').on(table.tenantId, table.fenceId),
      check('party_legacy_ico_authority_fences_version_ck', sql`${table.snapshotVersion} ~ '^[0-9a-f]{64}$'`),
      check('party_legacy_ico_authority_fences_plan_ck', sql`length(${table.migrationPlanRef}) between 1 and 300`),
      ...gatewayScopedTenantRlsPolicies(
        'party_legacy_ico_authority_fences_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

/** The source record of a receipt, by a leakproof function for the same reason as that of a match decision. */
export const receiptSourceRecordId = ({ sourceReference }: { readonly sourceReference: AnyPgColumn }) =>
  sql<string>`party.receipt_source_record_id_v1(${sourceReference})`;

/** Bounded owner effect receipts contain only the result projection, never the source payload. */
export const partySourceEffectReceipts = enableGovernedRls(
  partySchema.table(
    'party_source_effect_receipts',
    {
      tenantId: uuid('tenant_id').notNull(),
      sourceOccurrenceHash: text('source_occurrence_hash').notNull(),
      sourceReference: jsonb('source_reference')
        .$type<typeof PartyClientSourceReceiptReferenceSchema.Encoded>()
        .notNull(),
      requestHash: text('request_hash').notNull(),
      operation: text('operation').notNull(),
      partyId: uuid('party_id').notNull(),
      principalId: uuid('principal_id').notNull(),
      legalEntityId: uuid('legal_entity_id'),
      actionInvocationId: uuid('action_invocation_id').notNull(),
      result: jsonb('result').$type<Schema.Json>().notNull(),
      recordedAt: recordedAt(),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.sourceOccurrenceHash] }),
      index('party_source_effect_receipts_source_record_idx').on(table.tenantId, receiptSourceRecordId(table)),
      unique('party_source_effect_receipts_invocation_uk').on(table.tenantId, table.actionInvocationId),
      foreignKey({
        columns: [table.tenantId, table.partyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_source_effect_receipts_tenant_party_fk',
      }).onDelete('restrict'),
      check(
        'party_source_effect_receipts_hash_ck',
        sql`${table.sourceOccurrenceHash} ~ '^[0-9a-f]{64}$' and ${table.requestHash} ~ '^[0-9a-f]{64}$'`,
      ),
      check(
        'party_source_effect_receipts_operation_ck',
        sql`${table.operation} in ('UPDATE', 'CORRECTION', 'ONBOARD_COUNTERPARTY_CUSTOMER', 'ADD_CONTACT_POINT', 'UPDATE_CONTACT_POINT', 'END_CONTACT_POINT', 'REPLACE_OFFICIAL_IDENTIFIER')`,
      ),
      check(
        'party_source_effect_receipts_result_ck',
        sql`jsonb_typeof(${table.result}) = 'object' and octet_length(${table.result}::text) <= 4096`,
      ),
      ...gatewayScopedTenantRlsPolicies(
        'party_source_effect_receipts_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

export const partyCreateSourceReceipts = enableGovernedRls(
  partySchema.table(
    'party_create_source_receipts',
    {
      tenantId: uuid('tenant_id').notNull(),
      actionInvocationId: uuid('action_invocation_id').notNull(),
      principalId: uuid('principal_id').notNull(),
      legalEntityId: uuid('legal_entity_id'),
      matchDecisionId: uuid('match_decision_id').notNull(),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.actionInvocationId] }),
      index('party_create_source_receipts_tenant_decision_idx').on(table.tenantId, table.matchDecisionId),
      foreignKey({
        columns: [table.tenantId, table.matchDecisionId],
        foreignColumns: [partyMatchDecisions.tenantId, partyMatchDecisions.matchDecisionId],
        name: 'party_create_source_receipts_tenant_decision_fk',
      }).onDelete('restrict'),
      ...gatewayScopedTenantRlsPolicies(
        'party_create_source_receipts_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

export const partyMerges = enableGovernedRls(
  partySchema.table(
    'party_merges',
    {
      mergeId: uuid('merge_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      survivorPartyId: uuid('survivor_party_id').notNull(),
      status: text('status').notNull(),
      policyVersion: text('policy_version').notNull(),
      readinessEvidence: jsonb('readiness_evidence').$type<PartyMergeReadinessEvidence>().notNull(),
      createdAt: createdAt(),
    },
    (table) => [
      unique('party_merges_tenant_id_uk').on(table.tenantId, table.mergeId),
      foreignKey({
        columns: [table.tenantId, table.survivorPartyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_merges_tenant_survivor_fk',
      }).onDelete('restrict'),
      check('party_merges_status_ck', sql`${table.status} in ('PREPARED', 'BLOCKED')`),
      check(
        'party_merges_prepared_evidence_ck',
        sql`
        coalesce((jsonb_typeof(${table.readinessEvidence}) = 'object'
        and octet_length(${table.readinessEvidence}::text) <= 65536
        and ${table.readinessEvidence}->'version' = '1'::jsonb
        and coalesce(length(btrim(${table.readinessEvidence}->>'confirmedDuplicateDecisionId')), 0) between 1 and 300
        and coalesce(length(btrim(${table.readinessEvidence}->>'decisionActorPrincipalId')), 0) between 1 and 300
        and coalesce(length(btrim(${table.readinessEvidence}->>'selectionPolicyVersion')), 0) between 1 and 300
        and coalesce(${table.readinessEvidence}->>'selectionReason', '') in ('AUTHORITATIVE_EVIDENCE', 'REFERENCE_STABILITY', 'LIFECYCLE', 'DATA_COMPLETENESS', 'CREATION_AGE', 'STABLE_RESOURCE_IDENTITY')
        and coalesce(jsonb_typeof(${table.readinessEvidence}->'absorbedPartyRefs'), '') = 'array'
        and jsonb_array_length(${table.readinessEvidence}->'absorbedPartyRefs') between 1 and 100
        and coalesce(jsonb_typeof(${table.readinessEvidence}->'selectionEvidenceChain'), '') = 'array'
        and jsonb_array_length(${table.readinessEvidence}->'selectionEvidenceChain') between 3 and 8
        and not jsonb_path_exists(${table.readinessEvidence}->'selectionEvidenceChain', '$[*] ? (!exists(@.candidateSnapshots) || @.candidateSnapshots.type() != "array" || @.candidateSnapshots.size() < 2)')
        and not jsonb_path_exists(${table.readinessEvidence}->'absorbedPartyRefs', '$[*] ? (!exists(@.tenantId) || !exists(@.resourceId) || @.tenantId != $tenant || @.resourceId == $survivor || @.moduleId != "party.registry" || @.resourceType != "party.registry.party")', jsonb_build_object('tenant', ${table.tenantId}::text, 'survivor', ${table.survivorPartyId}::text))
        and ${table.readinessEvidence}->'selectionEvidenceChain'->0->>'criterion' = 'CONFIRMED_DUPLICATE_SET'
        and ${table.readinessEvidence}->'selectionEvidenceChain'->1->>'criterion' = 'IDENTITY_SAFETY'
        and ${table.readinessEvidence}->'selectionEvidenceChain'->-1->>'criterion' = ${table.readinessEvidence}->>'selectionReason'
        and ${table.readinessEvidence}->'selectionEvidenceChain'->-1->'winnerPartyRef'->>'resourceId' = ${table.survivorPartyId}::text
        and ${table.readinessEvidence}->'selectionEvidenceChain'->-1->'winnerPartyRef'->>'tenantId' = ${table.tenantId}::text
        ), false)
      `,
      ),
      ...gatewayScopedTenantRlsPolicies('party_merges_tenant', table.tenantId, PARTY_REGISTRY_REQUEST_IDENTITY.role),
    ],
  ),
);

export const partyAliases = enableGovernedRls(
  partySchema.table(
    'party_aliases',
    {
      partyAliasId: uuid('party_alias_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      aliasPartyId: uuid('alias_party_id').notNull(),
      canonicalPartyId: uuid('canonical_party_id').notNull(),
      mergeId: uuid('merge_id').notNull(),
      createdAt: createdAt(),
    },
    (table) => [
      unique('party_aliases_tenant_id_uk').on(table.tenantId, table.partyAliasId),
      unique('party_aliases_alias_uk').on(table.tenantId, table.aliasPartyId),
      index('party_aliases_canonical_idx').on(table.tenantId, table.canonicalPartyId),
      foreignKey({
        columns: [table.tenantId, table.aliasPartyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_aliases_tenant_alias_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.canonicalPartyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_aliases_tenant_canonical_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.mergeId],
        foreignColumns: [partyMerges.tenantId, partyMerges.mergeId],
        name: 'party_aliases_tenant_merge_fk',
      }).onDelete('restrict'),
      check('party_aliases_not_self_ck', sql`${table.aliasPartyId} <> ${table.canonicalPartyId}`),
      ...gatewayScopedTenantRlsPolicies('party_aliases_tenant', table.tenantId, PARTY_REGISTRY_REQUEST_IDENTITY.role),
      sessionScopedTenantReadRlsPolicy('party_aliases_tenant', table.tenantId, PARTY_REGISTRY_WORKER_IDENTITY.role),
    ],
  ),
);

export const partyCorrections = enableGovernedRls(
  partySchema.table(
    'party_corrections',
    {
      correctionId: uuid('correction_id').defaultRandom().primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      partyId: uuid('party_id').notNull(),
      partyFactAssertionId: uuid('party_fact_assertion_id'),
      officialIdentifierId: uuid('official_identifier_id'),
      contactPointId: uuid('contact_point_id'),
      relationshipId: uuid('relationship_id'),
      replacementPartyFactAssertionId: uuid('replacement_party_fact_assertion_id'),
      replacementOfficialIdentifierId: uuid('replacement_official_identifier_id'),
      replacementContactPointId: uuid('replacement_contact_point_id'),
      replacementRelationshipId: uuid('replacement_relationship_id'),
      reason: text('reason').notNull(),
      evidenceRefs: jsonb('evidence_refs').$type<readonly string[]>().notNull(),
      actingPrincipalId: uuid('acting_principal_id').notNull(),
      approvingPrincipalId: uuid('approving_principal_id'),
      actionInvocationId: uuid('action_invocation_id').notNull(),
      policyVersion: text('policy_version').notNull(),
      recordedAt: recordedAt(),
    },
    (table) => [
      unique('party_corrections_tenant_id_uk').on(table.tenantId, table.correctionId),
      index('party_corrections_contact_idx')
        .on(table.tenantId, table.contactPointId)
        .where(sql`${table.contactPointId} is not null`),
      // A bounded profile Action may correct both contact channels in one native invocation.
      // Keep one truthful audit row per corrected contact; all other correction kinds remain one per invocation.
      uniqueIndex('party_corrections_action_invocation_non_contact_uk')
        .on(table.tenantId, table.actionInvocationId)
        .where(sql`${table.contactPointId} is null`),
      uniqueIndex('party_corrections_action_invocation_contact_uk')
        .on(table.tenantId, table.actionInvocationId, table.contactPointId)
        .where(sql`${table.contactPointId} is not null`),
      foreignKey({
        columns: [table.tenantId, table.partyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_corrections_tenant_party_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.partyFactAssertionId],
        foreignColumns: [partyFactAssertionIdentities.tenantId, partyFactAssertionIdentities.assertionId],
        name: 'party_corrections_tenant_fact_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.officialIdentifierId],
        foreignColumns: [partyOfficialIdentifiers.tenantId, partyOfficialIdentifiers.officialIdentifierId],
        name: 'party_corrections_tenant_identifier_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.contactPointId],
        foreignColumns: [partyContactPoints.tenantId, partyContactPoints.contactPointId],
        name: 'party_corrections_tenant_contact_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.relationshipId],
        foreignColumns: [partyRelationships.tenantId, partyRelationships.relationshipId],
        name: 'party_corrections_tenant_relationship_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.replacementPartyFactAssertionId],
        foreignColumns: [partyFactAssertionIdentities.tenantId, partyFactAssertionIdentities.assertionId],
        name: 'party_corrections_tenant_replacement_fact_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.replacementOfficialIdentifierId],
        foreignColumns: [partyOfficialIdentifiers.tenantId, partyOfficialIdentifiers.officialIdentifierId],
        name: 'party_corrections_tenant_replacement_id_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.replacementContactPointId],
        foreignColumns: [partyContactPoints.tenantId, partyContactPoints.contactPointId],
        name: 'party_corrections_tenant_replacement_contact_fk',
      }).onDelete('restrict'),
      foreignKey({
        columns: [table.tenantId, table.replacementRelationshipId],
        foreignColumns: [partyRelationships.tenantId, partyRelationships.relationshipId],
        name: 'party_corrections_tenant_replacement_rel_fk',
      }).onDelete('restrict'),
      check(
        'party_corrections_target_ck',
        sql`num_nonnulls(${table.partyFactAssertionId}, ${table.officialIdentifierId}, ${table.contactPointId}, ${table.relationshipId}) = 1`,
      ),
      check(
        'party_corrections_replacement_ck',
        sql`num_nonnulls(${table.replacementPartyFactAssertionId}, ${table.replacementOfficialIdentifierId}, ${table.replacementContactPointId}, ${table.replacementRelationshipId}) <= 1`,
      ),
      check(
        'party_corrections_reason_ck',
        sql`${table.reason} = btrim(${table.reason}) and length(${table.reason}) > 0`,
      ),
      ...gatewayScopedTenantRlsPolicies(
        'party_corrections_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

/** Immutable owner receipt committed atomically with the exact Privacy Measure effect. */
export const privacyMeasureExecutions = enableGovernedRls(
  partySchema.table(
    'privacy_measure_executions',
    {
      outcomeId: uuid('outcome_id').primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      legalEntityId: uuid('legal_entity_id').notNull(),
      measureId: text('measure_id').notNull(),
      taskId: text('task_id').notNull(),
      owningCapability: text('owning_capability').notNull(),
      idempotencyKey: text('idempotency_key').notNull(),
      sourceDecisionRef: text('source_decision_ref').notNull(),
      sourceDecisionRevision: integer('source_decision_revision').notNull(),
      handoffFingerprint: text('handoff_fingerprint').notNull(),
      handoff: jsonb('handoff').$type<PrivacyMeasureHandoff>().notNull(),
      outcome: jsonb('outcome').$type<OwnerExecutionOutcome>().notNull(),
      actionInvocationId: uuid('action_invocation_id').notNull(),
      actorPrincipalId: uuid('actor_principal_id').notNull(),
      occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
      recordedAt: recordedAt(),
    },
    (table) => [
      unique('party_privacy_measure_executions_scope_outcome_uk').on(
        table.tenantId,
        table.legalEntityId,
        table.outcomeId,
      ),
      unique('party_privacy_measure_executions_idempotency_uk').on(
        table.tenantId,
        table.legalEntityId,
        table.idempotencyKey,
      ),
      unique('party_privacy_measure_executions_measure_owner_uk').on(
        table.tenantId,
        table.legalEntityId,
        table.measureId,
        table.owningCapability,
      ),
      check('party_privacy_measure_executions_revision_ck', sql`${table.sourceDecisionRevision} > 0`),
      check('party_privacy_measure_executions_handoff_ck', sql`jsonb_typeof(${table.handoff}) = 'object'`),
      check('party_privacy_measure_executions_outcome_ck', sql`jsonb_typeof(${table.outcome}) = 'object'`),
      check('party_privacy_measure_executions_fingerprint_ck', sql`${table.handoffFingerprint} ~ '^[a-f0-9]{64}$'`),
      ...gatewayScopedTenantLegalEntityRlsPolicies(
        'party_privacy_measure_executions_scope',
        table.tenantId,
        table.legalEntityId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
    ],
  ),
);

export const partyRegisterEnrichment = enableGovernedRls(
  partySchema.table(
    'party_register_enrichment',
    {
      tenantId: uuid('tenant_id').notNull(),
      partyId: uuid('party_id').notNull(),
      register: text('register', { enum: ['ARES', 'VIES'] }).notNull(),
      identifier: text('identifier').notNull(),
      status: text('status', { enum: ['pending', 'filled', 'no_difference', 'difference', 'not_found', 'failed'] })
        .notNull()
        .default('pending'),
      attempts: integer('attempts').notNull().default(0),
      nextAttempt: timestamp('next_attempt', { withTimezone: true }).defaultNow().notNull(),
      evidenceRef: uuid('evidence_ref'),
      observedAt: timestamp('observed_at', { withTimezone: true }),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.partyId, table.register] }),
      foreignKey({
        columns: [table.tenantId, table.partyId],
        foreignColumns: [parties.tenantId, parties.partyId],
        name: 'party_register_enrichment_party_fk',
      }).onDelete('restrict'),
      check(
        'party_register_enrichment_input',
        sql`(${table.register} = 'ARES' and ${table.identifier} ~ '^[0-9]{8}$') or (${table.register} = 'VIES' and ${table.identifier} ~ '^CZ([0-9]{8}|699[0-9]{6})$')`,
      ),
      index('party_register_enrichment_due')
        .on(table.tenantId, table.register, table.nextAttempt, table.partyId)
        .where(sql`${table.status} = 'pending'`),
      ...gatewayScopedTenantRlsPolicies(
        'party_register_enrichment_tenant',
        table.tenantId,
        PARTY_REGISTRY_REQUEST_IDENTITY.role,
      ),
      sessionScopedTenantReadRlsPolicy(
        'party_register_enrichment_tenant',
        table.tenantId,
        PARTY_REGISTRY_WORKER_IDENTITY.role,
      ),
    ],
  ),
);

export const partyDatabaseSchema = {
  counterparties,
  counterpartyAdminReadModels,
  counterpartyRoleAdminReadModels,
  counterpartyRolePeriods,
  duplicateCandidateCaseParties,
  duplicateCandidateCases,
  parties,
  partyAliases,
  partyContactPointPurposes,
  partyContactPoints,
  partyCorrections,
  partyFactAssertionIdentities,
  partyCreateSourceReceipts,
  partySourceEffectReceipts,
  partyIcoCorrelationEpochs,
  partyLegacyIcoAuthorityFences,
  partyFactAssertions,
  partyHistoricalNameAssertions,
  partyMatchDecisions,
  partyMerges,
  partyOfficialIdentifiers,
  partyRelationships,
  partyRegisterEnrichment,
  privacyMeasureExecutions,
} as const;

export const PARTY_TABLES = [
  counterparties,
  counterpartyAdminReadModels,
  counterpartyRoleAdminReadModels,
  counterpartyRolePeriods,
  duplicateCandidateCaseParties,
  duplicateCandidateCases,
  parties,
  partyAliases,
  partyContactPointPurposes,
  partyContactPoints,
  partyCorrections,
  partyFactAssertionIdentities,
  partyCreateSourceReceipts,
  partySourceEffectReceipts,
  partyIcoCorrelationEpochs,
  partyLegacyIcoAuthorityFences,
  partyFactAssertions,
  partyHistoricalNameAssertions,
  partyMatchDecisions,
  partyMerges,
  partyOfficialIdentifiers,
  partyRelationships,
  partyRegisterEnrichment,
  privacyMeasureExecutions,
] as const;

export type PartyRecord = typeof parties.$inferSelect;
export type NewPartyRecord = typeof parties.$inferInsert;
export type PartyFactAssertionRecord = typeof partyFactAssertions.$inferSelect;
export type NewPartyFactAssertionRecord = typeof partyFactAssertions.$inferInsert;
export type PartyFactAssertionIdentityRecord = typeof partyFactAssertionIdentities.$inferSelect;
export type NewPartyFactAssertionIdentityRecord = typeof partyFactAssertionIdentities.$inferInsert;
export type PartyHistoricalNameAssertionRecord = typeof partyHistoricalNameAssertions.$inferSelect;
export type NewPartyHistoricalNameAssertionRecord = typeof partyHistoricalNameAssertions.$inferInsert;
export type PartyOfficialIdentifierRecord = typeof partyOfficialIdentifiers.$inferSelect;
export type NewPartyOfficialIdentifierRecord = typeof partyOfficialIdentifiers.$inferInsert;
export type PartyContactPointRecord = typeof partyContactPoints.$inferSelect;
export type NewPartyContactPointRecord = typeof partyContactPoints.$inferInsert;
export type PartyRelationshipRecord = typeof partyRelationships.$inferSelect;
export type NewPartyRelationshipRecord = typeof partyRelationships.$inferInsert;
export type CounterpartyRecord = typeof counterparties.$inferSelect;
export type NewCounterpartyRecord = typeof counterparties.$inferInsert;

/** Relational Queries v2 entry point for the Party Registry owner. */
export const partyRelations = defineRelations(partyDatabaseSchema);
