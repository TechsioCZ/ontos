import { expect, it } from 'effect-rstest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Array as EffectArray, Order } from 'effect';

import {
  PRIVACY_SCHEMA_NAME,
  PRIVACY_TABLE_INVENTORY,
  PRIVACY_TABLES,
  PRIVACY_GOVERNED_TABLES,
  PRIVACY_INGRESS_TABLE_INVENTORY,
  PRIVACY_TENANT_SCOPED_TABLE_INVENTORY,
  gatewayAssertionRedemptions,
  preVerificationBindings,
  antiResurrectionProtections,
  applicabilityDecisions,
  consentDecisions,
  demoSourceProcessingPolicies,
  dsrDeliveryAccess,
  eligibilityEvidence,
  externalObligations,
  legalBasisAssignments,
  legalHolds,
  noticeAcknowledgements,
  noticeProvisions,
  processingActivities,
  purposeVersions,
  responsibilityAssignments,
  retentionExceptions,
  retentionRules,
} from '../../src/database/schema.ts';

it('includes scoped Consent Subject bindings', () => {
  expect(PRIVACY_TABLE_INVENTORY).toContain('consent_scope_bindings');
});

interface ForeignKeyContract {
  readonly columns: readonly string[];
  readonly foreignColumns: readonly string[];
  readonly foreignTable: string;
  readonly name: string;
}

const foreignKeyOrder = Order.mapInput(Order.String, (foreignKey: ForeignKeyContract) => foreignKey.name);

it('owns the complete Privacy persistence inventory in one schema', () => {
  const qualifiedNames = EffectArray.sort(
    PRIVACY_TABLES.map((table) => {
      const config = getTableConfig(table);
      return `${config.schema}.${config.name}`;
    }),
    Order.String,
  );

  expect(PRIVACY_SCHEMA_NAME).toBe('privacy');
  expect(new Set(PRIVACY_TABLE_INVENTORY).size).toBe(PRIVACY_TABLE_INVENTORY.length);
  expect(qualifiedNames).toEqual(PRIVACY_TABLE_INVENTORY.map((name) => `privacy.${name}`));
});

it('enables tenant and legal-entity RLS on every governed Privacy table', () => {
  /* jscpd:ignore-start -- Every owner schema must independently prove the same mandatory tenant and Legal Entity RLS contract. */
  // fallow-ignore-next-line code-duplication -- Mandatory owner-local RLS acceptance loop mirrors the repository contract by design.
  const tenantScoped = new Set<string>(PRIVACY_TENANT_SCOPED_TABLE_INVENTORY);
  for (const table of PRIVACY_GOVERNED_TABLES) {
    const config = getTableConfig(table);
    expect(config.enableRLS, `${config.name} must enable RLS`).toBe(true);
    expect(config.columns.some((column) => column.name === 'tenant_id' && column.notNull)).toBe(true);
    // a Tenant-scoped table keeps the column but leaves it optional; its RLS is proven exact in the next test
    expect(config.columns.some((column) => column.name === 'legal_entity_id' && column.notNull)).toBe(
      !tenantScoped.has(config.name),
    );
    expect(
      config.policies.map((policy) => policy.for),
      config.name,
    ).toEqual(table === demoSourceProcessingPolicies ? ['select'] : ['select', 'insert', 'update', 'delete']);
    for (const policy of config.policies) {
      expect(policy.to).toBe('ontos_runtime');
    }
  }
  /* jscpd:ignore-end */

  const readOnlyPolicy = getTableConfig(demoSourceProcessingPolicies);
  expect(
    readOnlyPolicy.columns.map((column) => ({
      name: column.name,
      notNull: column.notNull,
      type: column.getSQLType(),
    })),
  ).toEqual([
    { name: 'legal_entity_id', notNull: true, type: 'uuid' },
    { name: 'tenant_id', notNull: true, type: 'uuid' },
    { name: 'policy_id', notNull: true, type: 'text' },
    { name: 'policy_record', notNull: true, type: 'jsonb' },
    { name: 'recorded_at', notNull: true, type: 'timestamp with time zone' },
    { name: 'recorded_by', notNull: true, type: 'text' },
  ]);
  expect(readOnlyPolicy.primaryKeys.map(({ columns }) => columns.map(({ name }) => name))).toEqual([
    ['tenant_id', 'legal_entity_id', 'policy_id'],
  ]);
  const [select] = readOnlyPolicy.policies;
  expect(select?.name).toBe('privacy_demo_source_processing_policies_select');
  expect(select?.using).toBeDefined();
  expect(select?.withCheck).toBeUndefined();
});

it('scopes a Tenant-scoped table to the exact, possibly absent, Legal Entity of the operation', () => {
  const governed = new Set(PRIVACY_GOVERNED_TABLES.map((table) => getTableConfig(table).name));
  for (const name of PRIVACY_TENANT_SCOPED_TABLE_INVENTORY) {
    expect(governed.has(name), `${name} must be a governed table`).toBe(true);
  }
  const config = getTableConfig(preVerificationBindings);
  expect(config.columns.some((column) => column.name === 'legal_entity_id' && !column.notNull)).toBe(true);
  for (const policy of config.policies) {
    const predicate = [policy.using, policy.withCheck].filter((expression) => expression !== undefined);
    expect(predicate.length).toBeGreaterThan(0);
  }
});

it('keeps pre-tenant redemption evidence separate from governed personal records', () => {
  const config = getTableConfig(gatewayAssertionRedemptions);
  expect(PRIVACY_INGRESS_TABLE_INVENTORY).toEqual(['gateway_assertion_redemptions']);
  expect(config.enableRLS).toBe(false);
  expect(
    EffectArray.sort(
      config.columns.map(({ name }) => name),
      Order.String,
    ),
  ).toEqual(['audience', 'expires_at', 'issuer', 'jti', 'redeemed_at']);
  expect(config.uniqueConstraints.map(({ columns }) => columns.map(({ name }) => name))).toEqual([
    ['issuer', 'audience', 'jti'],
  ]);
  expect(config.checks.map(({ name }) => name)).toContain('privacy_gateway_redemptions_audience_ck');
});

it('matches the typed Action repository row contracts', () => {
  const requiredColumns = [
    [
      responsibilityAssignments,
      ['assignment_ref', 'scope_ref', 'role', 'assignment_record', 'effective_from', 'effective_to'],
    ],
    [
      applicabilityDecisions,
      ['decision_id', 'processing_scope_ref', 'operation', 'outcome', 'decision_record', 'evaluated_at'],
    ],
    [
      legalBasisAssignments,
      ['assignment_ref', 'processing_scope_ref', 'decision', 'assignment_record', 'effective_from', 'effective_to'],
    ],
    [eligibilityEvidence, ['evidence_id', 'processing_scope_ref', 'outcome', 'evidence_record', 'evaluated_at']],
    [
      retentionRules,
      ['rule_ref', 'rule_version', 'content_scope_ref', 'rule_record', 'effective_from', 'effective_to'],
    ],
    [retentionExceptions, ['exception_ref', 'exception_record', 'effective_from', 'effective_to', 'released_at']],
    [legalHolds, ['hold_ref', 'hold_record', 'effective_from', 'effective_to', 'released_at']],
    [
      dsrDeliveryAccess,
      ['access_id', 'delivery_output_ref', 'idempotency_key', 'access_record', 'expires_at', 'revoked_at'],
    ],
    [externalObligations, ['obligation_id', 'measure_id', 'revision', 'status', 'obligation_record', 'updated_at']],
  ] as const;

  for (const [table, businessColumns] of requiredColumns) {
    const config = getTableConfig(table);
    const actual = new Set(config.columns.map(({ name }) => name));
    for (const column of ['tenant_id', 'legal_entity_id', 'action_invocation_id', ...businessColumns]) {
      expect(actual.has(column), `${config.name}.${column}`).toBe(true);
    }
  }
});

it('declares exact owner-local uniqueness and idempotency keys', () => {
  const expectedKeys = new Map([
    [
      'applicability_decisions',
      ['privacy_applicability_decisions_invocation_uk', 'privacy_applicability_decisions_scope_id_uk'],
    ],
    [
      'dsr_delivery_access',
      [
        'privacy_dsr_delivery_access_current_uk',
        'privacy_dsr_delivery_access_idempotency_uk',
        'privacy_dsr_delivery_access_invocation_uk',
        'privacy_dsr_delivery_access_scope_id_uk',
      ],
    ],
    [
      'eligibility_evidence',
      ['privacy_eligibility_evidence_invocation_uk', 'privacy_eligibility_evidence_scope_id_uk'],
    ],
    [
      'external_obligations',
      ['privacy_external_obligations_invocation_uk', 'privacy_external_obligations_scope_id_uk'],
    ],
    [
      'legal_basis_assignments',
      ['privacy_legal_basis_assignments_invocation_uk', 'privacy_legal_basis_assignments_scope_id_uk'],
    ],
    ['legal_holds', ['privacy_legal_holds_invocation_uk', 'privacy_legal_holds_scope_id_uk']],
    [
      'responsibility_assignments',
      ['privacy_responsibility_assignments_invocation_uk', 'privacy_responsibility_assignments_scope_id_uk'],
    ],
    [
      'retention_exceptions',
      ['privacy_retention_exceptions_invocation_uk', 'privacy_retention_exceptions_scope_id_uk'],
    ],
    [
      'retention_rules',
      [
        'privacy_retention_rules_invocation_uk',
        'privacy_retention_rules_scope_id_uk',
        'privacy_retention_rules_version_uk',
      ],
    ],
  ]);

  for (const table of [
    applicabilityDecisions,
    dsrDeliveryAccess,
    eligibilityEvidence,
    externalObligations,
    legalBasisAssignments,
    legalHolds,
    responsibilityAssignments,
    retentionExceptions,
    retentionRules,
  ]) {
    const config = getTableConfig(table);
    const actual = [
      ...config.uniqueConstraints.map(({ name }) => name ?? ''),
      ...config.indexes.filter(({ config: value }) => value.unique).map(({ config: value }) => value.name ?? ''),
    ];
    expect(EffectArray.sort(actual, Order.String), config.name).toEqual(expectedKeys.get(config.name));
  }

  const currentAccess = getTableConfig(dsrDeliveryAccess).indexes.find(
    ({ config }) => config.name === 'privacy_dsr_delivery_access_current_uk',
  );
  expect(currentAccess?.config.unique).toBe(true);
  expect(currentAccess?.config.where).toBeDefined();
});

it('preserves only meaningful owner-local foreign keys', () => {
  const actual = EffectArray.sort(
    PRIVACY_TABLES.flatMap((table) =>
      getTableConfig(table).foreignKeys.map((foreignKey) => {
        const reference = foreignKey.reference();
        return {
          columns: reference.columns.map(({ name }) => name),
          foreignColumns: reference.foreignColumns.map(({ name }) => name),
          foreignTable: getTableConfig(reference.foreignTable).name,
          name: foreignKey.getName(),
        };
      }),
    ),
    foreignKeyOrder,
  );

  expect(actual).toEqual([
    {
      columns: ['tenant_id', 'legal_entity_id', 'processing_activity_id'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'processing_activity_id'],
      foreignTable: 'processing_activities',
      name: 'privacy_activity_lifecycle_activity_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'privacy_subject_id'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'privacy_subject_id'],
      foreignTable: 'privacy_subjects',
      name: 'privacy_consent_scope_bindings_subject_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'rule_ref', 'rule_version'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'rule_ref', 'rule_version'],
      foreignTable: 'retention_rules',
      name: 'privacy_disposition_rule_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignTable: 'dsr_cases',
      name: 'privacy_dsr_deadlines_case_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'access_id'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'access_id'],
      foreignTable: 'dsr_delivery_access',
      name: 'privacy_dsr_delivery_evidence_access_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignTable: 'dsr_cases',
      name: 'privacy_dsr_owner_tasks_case_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignTable: 'dsr_cases',
      name: 'privacy_dsr_resolver_assignments_case_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignTable: 'dsr_cases',
      name: 'privacy_dsr_responses_case_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignTable: 'dsr_cases',
      name: 'privacy_dsr_substantive_decisions_case_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'case_ref'],
      foreignTable: 'dsr_cases',
      name: 'privacy_dsr_verifications_case_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'measure_id'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'measure_id'],
      foreignTable: 'privacy_measure_dispatches',
      name: 'privacy_external_obligations_measure_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'notice_version_id'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'notice_version_id'],
      foreignTable: 'notice_versions',
      name: 'privacy_notice_ack_notice_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'privacy_subject_id'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'privacy_subject_id'],
      foreignTable: 'privacy_subjects',
      name: 'privacy_notice_ack_subject_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'measure_id'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'measure_id'],
      foreignTable: 'privacy_measure_dispatches',
      name: 'privacy_owner_outcomes_measure_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'processing_purpose_id'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'processing_purpose_id'],
      foreignTable: 'processing_purposes',
      name: 'privacy_purpose_versions_purpose_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'rule_ref', 'rule_version'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'rule_ref', 'rule_version'],
      foreignTable: 'retention_rules',
      name: 'privacy_retention_work_rule_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'authorization_id'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'authorization_id'],
      foreignTable: 'source_processing_authorizations',
      name: 'privacy_source_admissions_authorization_fk',
    },
    {
      columns: ['tenant_id', 'legal_entity_id', 'privacy_subject_id'],
      foreignColumns: ['tenant_id', 'legal_entity_id', 'privacy_subject_id'],
      foreignTable: 'privacy_subjects',
      name: 'privacy_source_admissions_subject_fk',
    },
  ]);
});

it('uses safe checks for versions, periods, decisions, outcomes, and current workflow state', () => {
  const expectedChecks = new Map([
    [
      'applicability_decisions',
      ['privacy_applicability_decisions_operation_ck', 'privacy_applicability_decisions_outcome_ck'],
    ],
    ['dsr_delivery_access', ['privacy_dsr_delivery_access_expiry_ck']],
    ['eligibility_evidence', ['privacy_eligibility_evidence_outcome_ck']],
    ['external_obligations', ['privacy_external_obligations_revision_ck', 'privacy_external_obligations_status_ck']],
    [
      'legal_basis_assignments',
      ['privacy_legal_basis_assignments_decision_ck', 'privacy_legal_basis_assignments_period_ck'],
    ],
    ['legal_holds', ['privacy_legal_holds_governance_ck', 'privacy_legal_holds_period_ck']],
    [
      'responsibility_assignments',
      ['privacy_responsibility_assignments_period_ck', 'privacy_responsibility_assignments_role_ck'],
    ],
    ['retention_exceptions', ['privacy_retention_exceptions_governance_ck', 'privacy_retention_exceptions_period_ck']],
    ['retention_rules', ['privacy_retention_rules_period_ck', 'privacy_retention_rules_version_ck']],
  ]);

  for (const table of [
    applicabilityDecisions,
    dsrDeliveryAccess,
    eligibilityEvidence,
    externalObligations,
    legalBasisAssignments,
    legalHolds,
    responsibilityAssignments,
    retentionExceptions,
    retentionRules,
  ]) {
    const config = getTableConfig(table);
    expect(
      EffectArray.sort(
        config.checks.map(({ name }) => name),
        Order.String,
      ),
      config.name,
    ).toEqual(expectedChecks.get(config.name));
  }

  const antiResurrection = getTableConfig(antiResurrectionProtections);
  expect(antiResurrection.columns.map(({ name }) => name)).not.toContain('active');
  expect(antiResurrection.checks.map(({ name }) => name)).toEqual(['privacy_anti_resurrection_measure_ck']);
});

it('retains existing identities and Action idempotency constraints', () => {
  expect(
    getTableConfig(processingActivities).columns.find(({ name }) => name === 'processing_activity_id')?.dataType,
  ).toBe('string');
  expect(getTableConfig(purposeVersions).uniqueConstraints.map(({ name }) => name)).toContain(
    'privacy_purpose_versions_invocation_uk',
  );
  expect(getTableConfig(noticeProvisions).uniqueConstraints.map(({ name }) => name)).toContain(
    'privacy_notice_provisions_invocation_uk',
  );
  expect(getTableConfig(consentDecisions).uniqueConstraints.map(({ name }) => name)).toContain(
    'privacy_consent_decisions_idempotency_uk',
  );
});

it('keeps pre-authentication assertion replay identities global and separate from business RLS', () => {
  const config = getTableConfig(gatewayAssertionRedemptions);
  expect(config.schema).toBe(PRIVACY_SCHEMA_NAME);
  expect(config.name).toBe('gateway_assertion_redemptions');
  expect(config.enableRLS).toBe(false);
  expect(config.policies).toEqual([]);
  expect(config.primaryKeys).toEqual([]);
  expect(config.columns.map(({ name, notNull }) => ({ name, notNull }))).toEqual([
    { name: 'audience', notNull: true },
    { name: 'expires_at', notNull: true },
    { name: 'issuer', notNull: true },
    { name: 'jti', notNull: true },
    { name: 'redeemed_at', notNull: true },
  ]);
  expect(config.columns.find(({ name }) => name === 'jti')?.getSQLType()).toBe('uuid');
  expect(
    config.uniqueConstraints.map(({ columns, name }) => ({ columns: columns.map((column) => column.name), name })),
  ).toEqual([{ columns: ['issuer', 'audience', 'jti'], name: 'privacy_gateway_redemptions_identity_uk' }]);
  expect(config.indexes.map(({ config: index }) => index.name)).toEqual(['privacy_gateway_redemptions_expiry_idx']);
});

it('retains one immutable acknowledgement per scoped presentation and invocation with opaque owner profile IDs', () => {
  const config = getTableConfig(noticeAcknowledgements);
  expect(
    EffectArray.sort(
      config.uniqueConstraints.map(({ name }) => name ?? ''),
      Order.String,
    ),
  ).toEqual([
    'privacy_notice_ack_invocation_uk',
    'privacy_notice_ack_presentation_uk',
    'privacy_notice_ack_scope_id_uk',
  ]);
  expect(config.columns.find(({ name }) => name === 'retail_profile_id')?.getSQLType()).toBe('text');
  expect(
    EffectArray.sort(
      config.checks.map(({ name }) => name),
      Order.String,
    ),
  ).toEqual([
    'privacy_notice_ack_period_ck',
    'privacy_notice_ack_record_binding_ck',
    'privacy_notice_ack_session_digest_ck',
  ]);
});
