import { fileURLToPath } from 'node:url';
import { NodeFileSystem } from '@effect/platform-node';
import { FileSystem, Effect } from 'effect';
import { getTableName, isTable } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { assert, expect, it } from 'effect-rstest';

import { PARTY_REGISTRY_WORKER_PARTY_TABLES } from '../../src/db/database-grants.ts';
import * as schemaExports from '../../src/db/schema.ts';
import {
  PARTY_SCHEMA_NAME,
  PARTY_TABLE_INVENTORY,
  counterpartyAdminReadModels,
  counterpartyRoleAdminReadModels,
  counterparties,
  counterpartyRolePeriods,
  duplicateCandidateCaseParties,
  duplicateCandidateCases,
  parties,
  partyAliases,
  partyContactPointPurposes,
  partyContactPoints,
  partyCorrections,
  partyFactAssertionIdentities,
  partyFactAssertions,
  partyHistoricalNameAssertions,
  partyMatchDecisions,
  partyMerges,
  partyOfficialIdentifiers,
  partyRelationships,
} from '../../src/db/schema.ts';

const configuredTables = [
  counterpartyAdminReadModels,
  counterpartyRoleAdminReadModels,
  counterparties,
  counterpartyRolePeriods,
  duplicateCandidateCaseParties,
  duplicateCandidateCases,
  parties,
  partyAliases,
  partyContactPointPurposes,
  partyContactPoints,
  partyCorrections,
  partyFactAssertions,
  partyMatchDecisions,
  partyMerges,
  partyOfficialIdentifiers,
  partyRelationships,
] as const;

const configOf = (table: (typeof configuredTables)[number]) => getTableConfig(table);

/** The referenced table of a named foreign key, for tables outside the blanket operational shape. */
const referencedTable = (config: ReturnType<typeof getTableConfig>, name: string) => {
  const result = config.foreignKeys.find((candidate) => candidate.getName() === name);
  expect(result, `Expected foreign key ${name}`).toBeTruthy();
  if (result === undefined) {
    throw new Error(`Expected foreign key ${name}`);
  }
  return result.reference().foreignTable;
};
const uniqueColumns = (table: (typeof configuredTables)[number], name: string) => {
  const config = configOf(table);
  const constraint = config.uniqueConstraints.find((candidate) => candidate.name === name);
  const tableIndex = config.indexes.find((candidate) => candidate.config.name === name);
  expect(constraint ?? tableIndex, `Expected unique key ${name}`).toBeTruthy();
  const columns = constraint?.columns ?? tableIndex?.config.columns ?? [];
  return columns.map((column) => ('name' in column ? column.name : false));
};

const foreignKey = (table: (typeof configuredTables)[number], name: string) => {
  const result = configOf(table).foreignKeys.find((candidate) => candidate.getName() === name);
  expect(result, `Expected foreign key ${name}`).toBeTruthy();
  if (result === undefined) {
    throw new Error(`Expected foreign key ${name}`);
  }
  return result;
};

it('owns the complete Party Registry operational catalog in the party schema', () => {
  const exportedTables = Object.values(schemaExports).flatMap((value) => (isTable(value) ? [value] : []));
  const qualifiedNames = exportedTables
    .map((table) => {
      const config = getTableConfig(table);
      return `${config.schema}.${config.name}`;
    })
    .toSorted();

  expect(PARTY_SCHEMA_NAME).toBe('party');
  expect(PARTY_TABLE_INVENTORY).toEqual([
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
  ]);
  expect(qualifiedNames).toEqual(PARTY_TABLE_INVENTORY.map((name) => `party.${name}`));
});

it('keeps tenant-admin Counterparty reads on an atomic owner-local projection', () => {
  const snapshotConfig = configOf(counterpartyAdminReadModels);
  const roleConfig = configOf(counterpartyRoleAdminReadModels);
  for (const column of [
    'tenant_id',
    'counterparty_id',
    'legal_entity_id',
    'stored_party_id',
    'created_at',
    'archived_at',
  ]) {
    expect(
      snapshotConfig.columns.some((candidate) => candidate.name === column),
      column,
    ).toBeTruthy();
  }
  for (const column of [
    'tenant_id',
    'counterparty_id',
    'role_period_id',
    'role_type',
    'add_reason',
    'add_evidence_refs',
    'valid_from',
    'valid_to',
    'recorded_at',
    'state',
    'end_reason',
    'end_provenance_source',
    'end_provenance_method',
    'end_evidence_refs',
    'provenance_source',
    'provenance_method',
  ]) {
    expect(
      roleConfig.columns.some((candidate) => candidate.name === column),
      column,
    ).toBeTruthy();
  }
  expect(
    getTableName(
      foreignKey(counterpartyAdminReadModels, 'party_counterparty_admin_model_source_fk').reference().foreignTable,
    ),
  ).toBe(getTableName(counterparties));
  expect(
    getTableName(
      foreignKey(counterpartyRoleAdminReadModels, 'party_counterparty_role_admin_model_source_fk').reference()
        .foreignTable,
    ),
  ).toBe(getTableName(counterpartyRolePeriods));
  expect(
    roleConfig.indexes.some(
      (candidate) => candidate.config.name === 'party_counterparty_role_admin_models_history_idx',
    ),
  ).toBeTruthy();
  for (const config of [snapshotConfig, roleConfig]) {
    expect(config.policies.map((policy) => policy.name)).toEqual([
      `${config.name}_tenant_select`,
      `${config.name}_tenant_insert`,
      `${config.name}_tenant_update`,
      `${config.name}_tenant_delete`,
    ]);
  }
});

it('gives every tenant-owned record a tenant-qualified identity and forced-RLS policy shape', () => {
  for (const table of configuredTables) {
    const config = configOf(table);
    expect(config.enableRLS, `${config.name} must enable RLS`).toBe(true);
    expect(
      config.columns.some((column) => column.name === 'tenant_id' && column.notNull),
      `${config.name} needs a required tenant_id`,
    ).toBeTruthy();
    const requestPolicies = config.policies.filter((policy) => policy.to === 'party_registry_runtime');
    const workerPolicies = config.policies.filter((policy) => policy.to === 'party_registry_worker');
    expect(
      requestPolicies.map((policy) => policy.for),
      `${config.name} needs complete CRUD policies`,
    ).toEqual(['select', 'insert', 'update', 'delete']);
    expect(requestPolicies.length + workerPolicies.length, `${config.name} has a policy for another role`).toBe(
      config.policies.length,
    );
    for (const policy of workerPolicies) {
      expect(policy.for).toBe('select');
      expect(policy.name).toMatch(/_worker_select$/u);
    }
    expect(workerPolicies.length > 0, `${config.name} worker read policy`).toBe(
      PARTY_REGISTRY_WORKER_PARTY_TABLES.some((workerTable) => workerTable === `party.${config.name}`),
    );
    const tenantIdentity = [...config.uniqueConstraints, ...config.indexes].find((candidate) => {
      const columns = 'columns' in candidate ? candidate.columns : (candidate.config.columns ?? []);
      return columns.some((column) => 'name' in column && column.name === 'tenant_id');
    });
    expect(tenantIdentity, `${config.name} needs a tenant-qualified unique key`).toBeTruthy();
    if (tenantIdentity === undefined) {
      throw new Error(`${config.name} needs a tenant-qualified unique key`);
    }
  }
});

it('keeps the assertion identity registry and its archive outside the blanket operational shape', () => {
  const identityConfig = getTableConfig(partyFactAssertionIdentities);
  expect(identityConfig.enableRLS).toBe(true);
  expect(identityConfig.columns.map((column) => column.name).toSorted()).toEqual([
    'assertion_id',
    'party_id',
    'tenant_id',
  ]);
  expect(
    identityConfig.uniqueConstraints
      .find((candidate) => candidate.name === 'party_fact_assertion_identities_tenant_assertion_uk')
      ?.columns.map((column) => column.name),
  ).toEqual(['tenant_id', 'assertion_id']);
  expect(getTableName(referencedTable(identityConfig, 'party_fact_assertion_identities_tenant_party_fk'))).toBe(
    getTableName(parties),
  );

  const archiveConfig = getTableConfig(partyHistoricalNameAssertions);
  expect(archiveConfig.enableRLS).toBe(true);
  expect(archiveConfig.columns.map((column) => column.name).toSorted()).toEqual([
    'archived_at',
    'assertion_id',
    'original_assertion',
    'party_id',
    'tenant_id',
  ]);
  // The archive stores the whole retired row, so the payload is required and never nullable.
  expect(archiveConfig.columns.find((column) => column.name === 'original_assertion')?.notNull).toBe(true);
  expect(getTableName(referencedTable(archiveConfig, 'party_historical_name_assertions_tenant_assertion_fk'))).toBe(
    getTableName(partyFactAssertionIdentities),
  );

  for (const config of [identityConfig, archiveConfig]) {
    const requestPolicies = config.policies.filter((policy) => policy.to === 'party_registry_runtime');
    expect(
      requestPolicies.map((policy) => policy.for),
      config.name,
    ).toEqual(['select', 'insert', 'update', 'delete']);
    expect(config.policies.length, config.name).toBe(requestPolicies.length);
  }
});

it('retains acceptance and lifecycle evidence without classifying Party assertions by verification', () => {
  for (const table of [partyFactAssertions, partyOfficialIdentifiers, partyContactPoints, partyContactPointPurposes]) {
    const config = configOf(table);
    for (const columnName of ['accepted_by_action_invocation_id', 'accepted_by_principal_id', 'policy_version']) {
      expect(
        config.columns.some((column) => column.name === columnName && column.notNull),
        columnName,
      ).toBe(true);
    }
    for (const columnName of [
      'verification_state',
      'verification_method',
      'verifier_reference',
      'verified_by_principal_id',
      'verified_at',
    ]) {
      expect(
        config.columns.some((column) => column.name === columnName),
        columnName,
      ).toBe(false);
    }
    expect(config.checks.some((constraint) => constraint.name.endsWith('_verification_ck'))).toBe(false);
    expect(config.checks.some((constraint) => constraint.name.endsWith('_interval_ck'))).toBe(true);
  }
});

it('models Party identity and assertion history without conflating effective and recorded time', () => {
  const partyConfig = configOf(parties);
  for (const name of ['current_display_name', 'first_name', 'last_name', 'business_name']) {
    expect(partyConfig.columns.some((column) => column.name === name && !column.notNull)).toBeTruthy();
  }
  expect(uniqueColumns(parties, 'party_parties_tenant_id_uk')).toEqual(['tenant_id', 'party_id']);
  expect(partyConfig.checks.map((candidate) => candidate.name).toSorted()).toEqual([
    'party_parties_business_name_ck',
    'party_parties_display_name_ck',
    'party_parties_first_name_ck',
    'party_parties_last_name_ck',
    'party_parties_revision_ck',
    'party_parties_staff_entry_revision_ck',
    'party_parties_type_ck',
  ]);
  // The OntOS Search staff entry revision is a durable owner counter, never a clock reading.
  expect(
    partyConfig.columns.some(
      (column) => column.name === 'staff_entry_revision' && column.notNull && column.getSQLType() === 'bigint',
    ),
  ).toBe(true);
  const assertionConfig = configOf(partyFactAssertions);
  for (const column of [
    'valid_from',
    'valid_to',
    'recorded_at',
    'state',
    'provenance_source',
    'provenance_method',
    'accepted_by_action_invocation_id',
    'accepted_by_principal_id',
    'policy_version',
    'supersedes_assertion_id',
    'retracts_assertion_id',
  ]) {
    expect(
      assertionConfig.columns.some((candidate) => candidate.name === column),
      column,
    ).toBeTruthy();
  }
  expect(
    getTableName(foreignKey(partyFactAssertions, 'party_fact_assertions_tenant_party_fk').reference().foreignTable),
  ).toBe(getTableName(parties));
});

it('keeps official assertions historical without exclusive identifier identity claims', () => {
  expect(
    configOf(partyOfficialIdentifiers)
      .checks.map((candidate) => candidate.name)
      .toSorted(),
  ).toEqual([
    'party_official_identifiers_external_evidence_ck',
    'party_official_identifiers_interval_ck',
    'party_official_identifiers_normalized_value_ck',
    'party_official_identifiers_original_input_digits_ck',
    'party_official_identifiers_state_ck',
    'party_official_identifiers_type_ck',
  ]);
  expect(configuredTables.map((table) => getTableName(table))).not.toContain('party_identifier_claims');
});

it('preserves bounded external observation evidence separately from trusted actor and effective time', () => {
  for (const table of [partyFactAssertions, partyOfficialIdentifiers, partyContactPoints, partyContactPointPurposes]) {
    const config = configOf(table);
    expect(config.columns.some((column) => column.name === 'external_evidence' && !column.notNull)).toBeTruthy();
    const evidenceCheck = config.checks.find((candidate) => candidate.name === `${config.name}_external_evidence_ck`);
    expect(evidenceCheck).toBeTruthy();
  }
});

it('models typed contact point lifecycles with owner-local references', () => {
  for (const column of [
    'display_value',
    'normalization_version',
    'phone_country_code',
    'phone_extension',
    'provenance_authoritative',
    'evidence_reference',
    'additional_evidence_refs',
    'end_reason',
    'end_provenance_source',
    'end_provenance_method',
    'end_evidence_refs',
    'ended_by_action_invocation_id',
    'ended_by_principal_id',
    'ended_recorded_at',
    'revision',
  ]) {
    assert.ok(
      configOf(partyContactPoints).columns.some((candidate) => candidate.name === column),
      column,
    );
  }
  const preferredIndex = configOf(partyContactPoints).indexes.find(
    (candidate) => candidate.config.name === 'party_contact_points_current_preferred_uk',
  );
  assert.equal(preferredIndex?.config.unique, true);
  assert.ok(preferredIndex?.config.where);
});

it('models contact point purpose lifecycles with owner-local references', () => {
  const purposeConfig = configOf(partyContactPointPurposes);
  for (const column of [
    'registry_context',
    'jurisdiction',
    'provenance_authoritative',
    'evidence_reference',
    'end_reason',
    'end_provenance_source',
    'end_provenance_method',
    'end_evidence_refs',
    'ended_by_action_invocation_id',
    'ended_by_principal_id',
    'ended_recorded_at',
    'revision',
  ]) {
    assert.ok(
      purposeConfig.columns.some((candidate) => candidate.name === column),
      column,
    );
  }
  assert.equal(
    getTableName(
      foreignKey(partyContactPointPurposes, 'party_contact_point_purposes_contact_fk').reference().foreignTable,
    ),
    getTableName(partyContactPoints),
  );
  const preferredPurpose = purposeConfig.indexes.find(
    (candidate) => candidate.config.name === 'party_contact_point_purposes_current_preferred_uk',
  );
  assert.equal(preferredPurpose?.config.unique, true);
  assert.ok(preferredPurpose?.config.where);
  assert.ok(
    purposeConfig.indexes.find(
      (candidate) => candidate.config.name === 'party_contact_point_purposes_current_registered_uk',
    )?.config.where,
  );
});

it('models relationship lifecycles with owner-local references', () => {
  assert.ok(
    configOf(partyRelationships).columns.some(
      (column) => column.name === 'revision' && column.notNull && column.hasDefault,
    ),
  );
  assert.ok(configOf(partyRelationships).columns.some((column) => column.name === 'valid_from' && !column.notNull));
  assert.ok(
    configOf(partyRelationships).columns.some(
      (column) => column.name === 'assertion_state' && column.notNull && column.hasDefault,
    ),
  );
  assert.equal(
    configOf(partyRelationships).columns.some((column) => column.name === 'is_current'),
    false,
  );
  assert.equal(
    configOf(partyRelationships).columns.some((column) => column.name === 'state'),
    false,
  );
  const relationshipIntervalIndex = configOf(partyRelationships).indexes.find(
    (candidate) => candidate.config.name === 'party_relationships_interval_idx',
  );
  assert.equal(relationshipIntervalIndex?.config.unique, false);
  assert.equal(relationshipIntervalIndex?.config.where, undefined);
  for (const column of [
    'end_reason',
    'end_provenance_source',
    'end_provenance_method',
    'end_evidence_reference',
    'ended_by_action_invocation_id',
    'ended_by_principal_id',
    'ended_recorded_at',
  ]) {
    assert.ok(
      configOf(partyRelationships).columns.some((candidate) => candidate.name === column),
      column,
    );
  }
  assert.equal(
    getTableName(foreignKey(partyRelationships, 'party_relationships_tenant_from_party_fk').reference().foreignTable),
    getTableName(parties),
  );
});

it('models Counterparty lifecycles with owner-local references', () => {
  assert.deepEqual(uniqueColumns(counterparties, 'party_counterparties_context_uk'), [
    'tenant_id',
    'party_id',
    'legal_entity_id',
  ]);
  for (const column of ['creation_reason', 'evidence_refs', 'source_record_refs', 'recorded_at']) {
    assert.ok(
      configOf(counterparties).columns.some((candidate) => candidate.name === column),
      column,
    );
  }
  for (const column of [
    'add_reason',
    'add_evidence_refs',
    'end_reason',
    'end_provenance_source',
    'end_provenance_method',
    'end_evidence_refs',
    'ended_by_action_invocation_id',
    'ended_by_principal_id',
    'ended_recorded_at',
  ]) {
    assert.ok(
      configOf(counterpartyRolePeriods).columns.some((candidate) => candidate.name === column),
      column,
    );
  }
  assert.equal(
    configOf(counterpartyRolePeriods).indexes.some(
      (candidate) => candidate.config.name === 'party_counterparty_role_periods_current_uk',
    ),
    false,
    'effective intervals, not an is_current unique index, own role-period uniqueness',
  );
});

it('persists one recoverable match decision per Action and bounded duplicate review state', () => {
  expect(uniqueColumns(partyMatchDecisions, 'party_match_decisions_action_invocation_uk')).toEqual([
    'tenant_id',
    'action_invocation_id',
  ]);
  expect(configOf(duplicateCandidateCases).columns.some((column) => column.name === 'revision')).toBeTruthy();
  const activeCaseIndex = configOf(duplicateCandidateCases).indexes.find(
    (candidate) => candidate.config.name === 'party_duplicate_cases_fingerprint_uk',
  );
  expect(activeCaseIndex?.config.unique).toBe(true);
  expect(uniqueColumns(duplicateCandidateCases, 'party_duplicate_cases_fingerprint_uk')).toEqual([
    'tenant_id',
    'evaluation_fingerprint',
    'match_rule_version',
  ]);
  expect(
    getTableName(foreignKey(duplicateCandidateCases, 'party_duplicate_cases_prior_case_fk').reference().foreignTable),
  ).toBe('duplicate_candidate_cases');
  expect(activeCaseIndex?.config.where).toBeTruthy();
  const snapshotCheck = configOf(duplicateCandidateCases).checks.find(
    (candidate) => candidate.name === 'party_duplicate_cases_snapshot_ck',
  );
  expect(snapshotCheck).toBeTruthy();
  expect(
    getTableName(
      foreignKey(duplicateCandidateCaseParties, 'party_duplicate_candidate_case_parties_tenant_party_fk').reference()
        .foreignTable,
    ),
  ).toBe(getTableName(parties));
});

it('prepares append-only correction and non-executable merge records with safe aliases', () => {
  const correctionConfig = configOf(partyCorrections);
  expect(correctionConfig.columns.some((column) => column.name === 'reason')).toBeTruthy();
  expect(correctionConfig.columns.some((column) => column.name === 'evidence_refs')).toBeTruthy();
  expect(correctionConfig.columns.some((column) => column.name === 'acting_principal_id')).toBeTruthy();
  expect(correctionConfig.columns.some((column) => column.name === 'approving_principal_id')).toBeTruthy();
  expect(correctionConfig.columns.some((column) => column.name === 'policy_version')).toBeTruthy();
  expect(correctionConfig.checks.some((candidate) => candidate.name === 'party_corrections_target_ck')).toBeTruthy();

  const mergeStatus = configOf(partyMerges).checks.find((candidate) => candidate.name === 'party_merges_status_ck');
  expect(mergeStatus).toBeTruthy();
  const preparedEvidence = configOf(partyMerges).checks.find(
    (candidate) => candidate.name === 'party_merges_prepared_evidence_ck',
  );
  expect(preparedEvidence).toBeTruthy();
  expect(uniqueColumns(partyAliases, 'party_aliases_alias_uk')).toEqual(['tenant_id', 'alias_party_id']);
  expect(
    configOf(partyAliases).checks.some((candidate) => candidate.name === 'party_aliases_not_self_ck'),
  ).toBeTruthy();
});

const dialect = new PgDialect();

it.layer(NodeFileSystem.layer)('schema-contract', (suite) => {
  suite.effect('ships an independent Party migration with forced RLS and append-only correction evidence', () =>
    Effect.gen(function* testScenario() {
      const drizzleConfig = yield* FileSystem.FileSystem.use((fs) =>
        fs.readFileString(fileURLToPath(new URL('../../drizzle.config.ts', import.meta.url))),
      );
      expect(drizzleConfig).toMatch(/__drizzle_migrations_party/u);
      expect(drizzleConfig).toMatch(/\.\/src\/db\/schema\.ts/u);

      const migrationDirectory = new URL('../../drizzle/', import.meta.url);
      const fileSystem = yield* FileSystem.FileSystem;
      const migrationDirectoryEntries = yield* fileSystem.readDirectory(fileURLToPath(migrationDirectory));
      const migrationDirectories: string[] = [];
      for (const entry of migrationDirectoryEntries) {
        const info = yield* fileSystem.stat(fileURLToPath(new URL(entry, migrationDirectory)));
        if (info.type === 'Directory') {
          migrationDirectories.push(entry);
        }
      }
      const migrationFolders = migrationDirectories.toSorted();
      const remediationFolder = migrationFolders.find((name) => name.endsWith('_nebulous_cardiac'));
      expect(remediationFolder).toBeTruthy();
      if (remediationFolder === undefined) {
        throw new Error('Expected value to be present');
      }
      const remediation = yield* FileSystem.FileSystem.use((fs) =>
        fs.readFileString(fileURLToPath(new URL(`${remediationFolder}/migration.sql`, migrationDirectory))),
      );
      expect(remediation).toMatch(/party_match_decisions_create_result_ck/u);
      expect(remediation).toMatch(/committed_create_outcome/u);
      const migration = yield* FileSystem.FileSystem.use((fs) =>
        fs.readFileString(fileURLToPath(new URL(`${migrationFolders[0] ?? ''}/migration.sql`, migrationDirectory))),
      );
      const tables = [...migration.matchAll(/CREATE TABLE (?<table>"party"\."[^"]+")/gu)].map(
        (match) => match.groups?.['table'],
      );
      expect(tables.length).toBeGreaterThan(0);
      for (const table of tables) {
        expect(migration).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
        expect(migration).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      }
      expect(migration).not.toMatch(/REFERENCES "(?:core|auth|contacts)"\./u);
      expect(migration).toMatch(/party_reject_correction_mutation/u);
      expect(migration).toMatch(/before update or delete on "party"\."party_corrections"/iu);
      expect(migration).toMatch(/CREATE EXTENSION IF NOT EXISTS btree_gist/iu);
      expect(migration).toMatch(
        /party_relationships_no_overlap_excl[\s\S]*EXCLUDE USING gist[\s\S]*tstzrange[\s\S]*-infinity[\s\S]*assertion_state[\s\S]*ACTIVE/iu,
      );
      expect(migration).toMatch(
        /party_counterparty_role_periods_no_overlap_excl[\s\S]*EXCLUDE USING gist[\s\S]*tstzrange/iu,
      );
    }),
  );
});

it('narrows every Counterparty projection policy to the sealed entity without excluding tenant-wide grants', () => {
  for (const table of [counterparties, counterpartyRolePeriods, counterpartyAdminReadModels]) {
    for (const policy of configOf(table).policies.filter((candidate) => candidate.to === 'party_registry_runtime')) {
      for (const expression of [policy.using, policy.withCheck]) {
        if (expression === undefined) {
          continue;
        }
        const predicate = dialect.sqlToQuery(expression).sql;
        expect(predicate).toContain('trust.current_tenant_id()');
        expect(predicate).toContain('(select trust.current_legal_entity_id()) is null or');
        expect(predicate).toContain('"legal_entity_id" is null or');
        expect(predicate).toContain('"legal_entity_id" = (select trust.current_legal_entity_id())');
      }
    }
  }
  for (const policy of configOf(counterpartyRoleAdminReadModels).policies) {
    for (const expression of [policy.using, policy.withCheck]) {
      if (expression === undefined) {
        continue;
      }
      const predicate = dialect.sqlToQuery(expression).sql;
      expect(predicate).toContain('exists (select 1 from party.counterparty_admin_read_models as parent');
      expect(predicate).toContain('parent.tenant_id = "party"."counterparty_role_admin_read_models"."tenant_id"');
      expect(predicate).toContain(
        'parent.counterparty_id = "party"."counterparty_role_admin_read_models"."counterparty_id"',
      );
    }
  }
});

it('bounds retained ICO source digits while leaving historical unknown evidence nullable', () => {
  const config = configOf(partyOfficialIdentifiers);
  const original = config.columns.find((column) => column.name === 'original_input_digits');
  expect(original?.notNull).toBe(false);
  expect(original?.hasDefault).toBe(false);
});
