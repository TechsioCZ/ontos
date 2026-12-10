import { getTableName, isTable } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';

import { coreIdentityPolicyDescriptors } from '../../src/db/identity-policies.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import {
  ACTION_INVOCATION_STATUSES,
  CORE_SCHEMA_NAME,
  CORE_TABLE_INVENTORY,
  actionInvocations,
  applicationCompositionAuthority,
  applicationCompositionDurableWork,
  domainEvents,
  principals,
} from '../../src/db/schema.ts';

const schemaExports = await import('../../src/db/schema.ts');

const actionConfig = getTableConfig(actionInvocations);
const dialect = new PgDialect();
type SchemaExport = (typeof schemaExports)[keyof typeof schemaExports];
const isPgTable = (value: SchemaExport): value is Extract<SchemaExport, PgTable> => isTable(value);
const getColumn = (name: string) => {
  const column = actionConfig.columns.find((candidate) => candidate.name === name);
  if (column === undefined) {
    expect.unreachable(`Expected action_invocations.${name}`);
  }
  return column;
};
it('exports exactly the Core table inventory in PostgreSQL schema core', () => {
  const exportedTables: PgTable[] = [];
  for (const value of Object.values(schemaExports)) {
    if (isPgTable(value)) {
      exportedTables.push(value);
    }
  }
  const qualifiedNames = exportedTables
    .map((table) => {
      const config = getTableConfig(table);
      return `${config.schema}.${config.name}`;
    })
    .toSorted();
  // Core's migrations also own the platform mail ledger, which lives in its own schema.
  const expectedQualifiedNames = [
    ...CORE_TABLE_INVENTORY.map((tableName) => `${CORE_SCHEMA_NAME}.${tableName}`),
    'demo_email.deliveries',
    'demo_email.settings',
  ].toSorted();

  expect(qualifiedNames).toEqual(expectedQualifiedNames);
  expect(new Set(qualifiedNames).size).toBe(expectedQualifiedNames.length);
  expect(qualifiedNames.some((name) => name.startsWith('public.'))).toBe(false);
  expect(qualifiedNames.some((name) => /^(?:auth|ticketing|properties|property|accounting)\./u.test(name))).toBe(false);
});
it('keeps the mail ledger protected by tenant and legal entity row policies', () => {
  const config = getTableConfig(schemaExports.emailDeliveries);
  expect(config.enableRLS).toBe(true);
  // A delivery key is unique within one company only: another company's row never suppresses its e-mail.
  expect(config.primaryKeys.map((key) => key.columns.map((column) => column.name))).toEqual([
    ['tenant_id', 'legal_entity_id', 'dedupe_key'],
  ]);
  expect(config.columns.find((column) => column.name === 'dedupe_key')?.primary).toBe(false);
  expect(config.policies.map(({ name }) => name).toSorted()).toEqual([
    'demo_email_deliveries_scope_insert',
    'demo_email_deliveries_scope_select',
    'demo_email_deliveries_scope_update',
  ]);
  expect(
    config.policies.map((policy) => ({
      for: policy.for,
      hasUsing: policy.using !== undefined,
      hasWithCheck: policy.withCheck !== undefined,
      to: policy.to,
    })),
  ).toEqual([
    { for: 'select', hasUsing: true, hasWithCheck: false, to: 'ontos_runtime' },
    { for: 'insert', hasUsing: false, hasWithCheck: true, to: 'ontos_runtime' },
    { for: 'update', hasUsing: true, hasWithCheck: true, to: 'ontos_runtime' },
  ]);
  for (const policy of config.policies) {
    for (const predicate of [policy.using, policy.withCheck]) {
      if (predicate !== undefined) {
        const { sql: predicateSql } = dialect.sqlToQuery(predicate);
        expect(predicateSql).toContain("current_setting('ontos.tenant_id', true)");
        expect(predicateSql).toContain("current_setting('ontos.legal_entity_id', true)");
      }
    }
  }
});
it('keeps publication authority singleton state admin-owned with one read-only runtime policy', () => {
  const config = getTableConfig(applicationCompositionAuthority);
  const policies = [
    ...config.policies,
    ...coreIdentityPolicyDescriptors(FIXTURE_DATABASE_IDENTITY_ENROLLMENT)
      .filter(({ table }) => table === applicationCompositionAuthority)
      .map(({ policy }) => policy),
  ];
  const columns = new Map(config.columns.map((column) => [column.name, column]));
  expect(config.enableRLS).toBe(true);
  expect(policies).toHaveLength(1);
  const [policy] = policies;
  expect(policy?.name).toBe('core_application_composition_authority_select');
  expect(policy?.for).toBe('select');
  expect(policy?.to).toEqual([
    'ontos_runtime',
    'party_registry_runtime',
    'party_registry_worker',
    'assortment_runtime',
  ]);
  expect(policy?.withCheck).toBeUndefined();
  for (const name of [
    'authority_key',
    'revision',
    'phase',
    'durable_work_admission',
    'valid_until',
    'subscriptions_json',
    'updated_at',
  ]) {
    expect(columns.get(name)?.notNull).toBe(true);
  }
  const checks = new Map(
    config.checks.map((constraint) => [constraint.name, dialect.sqlToQuery(constraint.value).sql]),
  );
  expect(checks.get('core_application_composition_authority_key_ck')).toContain("= 'active'");
  expect(checks.get('core_application_composition_authority_revision_ck')).toContain('^[a-f0-9]{64}$');
  expect(checks.get('core_application_composition_authority_phase_ck')).toContain(
    "('active', 'draining', 'sealed', 'migrated')",
  );
  expect(checks.get('core_application_composition_authority_durable_admission_ck')).toContain("('open', 'closed')");
});
it('keeps durable owner work keyed by owner, original release, and work identity with runtime read-only access', () => {
  const config = getTableConfig(applicationCompositionDurableWork);
  expect(config.enableRLS).toBe(true);
  expect(config.primaryKeys).toHaveLength(1);
  expect(config.primaryKeys[0]?.columns.map((column) => column.name)).toEqual([
    'owner_module_key',
    'original_revision',
    'work_id',
  ]);
  expect(config.policies).toHaveLength(1);
  expect(config.policies[0]?.name).toBe('core_application_composition_durable_work_select');
  expect(config.policies[0]?.for).toBe('select');
  expect(config.policies[0]?.to).toBe('ontos_runtime');
  expect(config.policies[0]?.withCheck).toBeUndefined();
});
it('supports pre-authentication Action Invocation rows, proposal receipts and indeterminate outcomes', () => {
  expect(getColumn('principal_id').notNull).toBe(false);
  expect(getColumn('auth_binding_id').notNull).toBe(false);
  expect(getColumn('auth_context_ref').notNull).toBe(false);
  expect(getColumn('auth_method').notNull).toBe(false);
  expect(getColumn('anonymous_session_ref').notNull).toBe(false);
  expect(getColumn('correlation_id').notNull).toBe(false);

  expect(ACTION_INVOCATION_STATUSES).toEqual([
    'received',
    'proposed',
    'rejected',
    'running',
    'succeeded',
    'failed',
    'indeterminate',
    'replayed',
  ]);

  const statusCheck = actionConfig.checks.find((candidate) => candidate.name === 'core_action_invocations_status_ck');
  if (statusCheck === undefined) {
    expect.unreachable('Expected value to be present');
  }
  const statusSql = dialect.sqlToQuery(statusCheck.value).sql;

  for (const status of ACTION_INVOCATION_STATUSES) {
    expect(statusSql).toMatch(new RegExp(`'${status}'`, 'u'));
  }
});
it('preserves critical Action foreign keys and unique idempotency index', () => {
  const principalForeignKey = actionConfig.foreignKeys.find((foreignKey) =>
    foreignKey.reference().columns.some((column) => column.name === 'principal_id'),
  );
  if (principalForeignKey === undefined) {
    expect.unreachable('Expected value to be present');
  }
  expect(getTableName(principalForeignKey.reference().foreignTable)).toBe(getTableName(principals));
  expect(principalForeignKey.onDelete).toBe('restrict');
  expect(principalForeignKey.reference().columns.map((column) => column.name)).toEqual(['tenant_id', 'principal_id']);

  const idempotencyIndex = actionConfig.indexes.find(
    (candidate) => candidate.config.name === 'core_action_invocations_idempotency_uk',
  );
  if (idempotencyIndex === undefined) {
    expect.unreachable('Expected value to be present');
  }
  expect(idempotencyIndex.config.unique).toBe(true);
  expect(idempotencyIndex.config.where).toBeDefined();
  expect(idempotencyIndex.config.columns.map((column) => ('name' in column ? column.name : false))).toEqual([
    'tenant_id',
    'action_key',
    'principal_id',
    'idempotency_key',
  ]);
});
it('allocates Domain Event order through a database-owned monotonic sequence', () => {
  const domainEventConfig = getTableConfig(domainEvents);
  const sequenceColumn = domainEventConfig.columns.find((candidate) => candidate.name === 'tenant_sequence_no');

  if (sequenceColumn === undefined) {
    expect.unreachable('Expected value to be present');
  }
  expect(sequenceColumn.notNull).toBe(true);
  expect(sequenceColumn.hasDefault).toBe(true);
  expect(sequenceColumn.getSQLType()).toBe('bigint');

  const sequenceIndex = domainEventConfig.indexes.find(
    (candidate) => candidate.config.name === 'core_domain_events_tenant_sequence_uk',
  );
  if (sequenceIndex === undefined) {
    expect.unreachable('Expected value to be present');
  }
  expect(sequenceIndex.config.unique).toBe(true);
  expect(sequenceIndex.config.columns.map((column) => ('name' in column ? column.name : false))).toEqual([
    'tenant_id',
    'tenant_sequence_no',
  ]);
});
it('keeps the inferred Action status type aligned with the lifecycle union', () => {
  type ActionInsert = typeof actionInvocations.$inferInsert;
  const status: ActionInsert['status'] = 'indeterminate';

  expect(status).toBe('indeterminate');
});
it('keeps the saved reply on the invocation row and only on a succeeded one', () => {
  const column = getColumn('committed_reply_json');
  expect(column.getSQLType()).toBe('jsonb');
  expect(column.notNull).toBe(false);

  const replyCheck = actionConfig.checks.find(
    (candidate) => candidate.name === 'core_action_invocations_committed_reply_ck',
  );
  if (replyCheck === undefined) {
    expect.unreachable('Expected value to be present');
  }
  const replySql = dialect.sqlToQuery(replyCheck.value).sql;
  expect(replySql).toMatch(/"committed_reply_json" is null or \(\S*"status" = 'succeeded'/u);
  expect(replySql).toContain(`in ('result', 'rejection')`);
  // A missing or JSON-null `kind` makes the envelope UNKNOWN; only IS TRUE refuses it.
  expect(replySql).toMatch(/"committed_reply_json" is null or \(.*\) is true$/u);
});
