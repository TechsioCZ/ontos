import { getTableConfig, PgDialect, PgRole } from 'drizzle-orm/pg-core';
import type { PgPolicy } from 'drizzle-orm/pg-core';
import { is, sql } from 'drizzle-orm';
import { Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ACCESS_TABLES,
  ACCESS_TABLE_INVENTORY,
  CORE_SCHEMA_NAME,
  CORE_TABLE_INVENTORY,
  CORE_TABLES,
  accessAssignments,
  accessCatalogEntries,
  accessCatalogFieldPaths,
  accessCatalogSnapshots,
  accessChangeItems,
  accessConsentSnapshots,
  accessDatabaseSchema,
  accessDecisionLogs,
  accessAgentConnections,
  accessDelegations,
  accessFrozenCommands,
  accessGrantIncarnations,
  accessMandates,
  accessMandateGrants,
  accessMemberships,
  accessOperationJournals,
  accessProposals,
  accessRoleRevisions,
  accessScopes,
  accessTeamMembers,
  accessTeams,
  accessWorkloadCompanyBindings,
  accessWorkloadBindings,
  coreDatabaseSchema,
} from '../../src/db/schema.ts';

/*
 * SQL can only hold part of the access intent. This contract pins the half it holds: the scope and
 * holder XORs, the identity-bearing unique keys, the same-tenant foreign keys, per-tenant RLS, and
 * the immutability triggers the migration adds because no column check can carry them.
 */
const dialect = new PgDialect();
/** A release is global, so the catalog tables never carry tenant row security. */

const checks = (table: Parameters<typeof getTableConfig>[0]) =>
  new Map(
    getTableConfig(table).checks.map((constraint) => [constraint.name, dialect.sqlToQuery(constraint.value).sql]),
  );
const constraintNames = (table: Parameters<typeof getTableConfig>[0]) => ({
  foreignKeys: getTableConfig(table).foreignKeys.map((key) => key.getName() ?? ''),
  indexes: getTableConfig(table).indexes.map((index) => index.config.name ?? ''),
  uniqueConstraints: getTableConfig(table).uniqueConstraints.map((unique) => unique.name ?? ''),
});
const nullArms = (value: string) => (value.match(/is null/gu) ?? []).length;
/** One policy target as a role name; an omitted target means PUBLIC. */
const policyRoleName = (role: Exclude<PgPolicy['to'], undefined>): string => {
  if (Predicate.isString(role)) {
    return role;
  }
  if (is(role, PgRole)) {
    return role.name;
  }
  return '';
};
/** The roles a Drizzle policy targets, normalized. */
const policyRolesOf = (policy: PgPolicy): readonly string[] => {
  const { to } = policy;
  if (to === undefined) {
    return ['public'];
  }
  return (Array.isArray(to) ? to : [to]).flatMap((role) => [policyRoleName(role)]);
};
/**
 * The Core tables one access decision reads, and the one table it appends evidence to, as the gate's
 * ports touch them. `core.legal_entities` and `core.principals` already carry a Party request policy,
 * so only the access intent tables are named here.
 */
const INITIAL_GATEWAY_REQUEST_READ_TABLES: ReadonlySet<string> = new Set([
  'access_scopes',
  'access_memberships',
  'access_assignments',
  'access_role_revisions',
  'access_grant_incarnations',
  'access_delegations',
  'access_agent_connections',
  'access_consent_snapshots',
  'access_team_members',
  'access_teams',
  'access_workload_bindings',
  'access_frozen_commands',
]);
const GATEWAY_REQUEST_READ_TABLES: ReadonlySet<string> = new Set([
  ...INITIAL_GATEWAY_REQUEST_READ_TABLES,
  'access_scope_fences',
  // The explicit company registrations (D6) are read on the same request path as the bindings.
  'access_workload_company_bindings',
]);
const GATEWAY_REQUEST_INSERT_TABLES: ReadonlySet<string> = new Set(['access_decision_logs']);
/** Evidence the runtime may only read and append. */
const APPEND_ONLY_POLICY_TABLES: ReadonlySet<string> = new Set(['access_frozen_commands', 'access_write_provenance']);
const GATEWAY_REQUEST_ROLES = ['assortment_runtime', 'party_registry_runtime'];
const sealedTenantPredicate = (table: string) => `"core"."${table}"."tenant_id" = (select trust.current_tenant_id())`;

/**
 * The access tables the authorization-v2-access-intent migration creates. The explicit workload
 * company registrations (D6), the write provenance and the field paths of older releases arrive in later
 * access migrations,
 * so this suite names those additions explicitly instead of reading the live inventory as if one
 * migration still created it all.
 */

it('registers every access intent table once in the Core schema inventory', () => {
  const tables = Object.values(accessDatabaseSchema);
  expect(new Set(ACCESS_TABLE_INVENTORY).size).toBe(ACCESS_TABLE_INVENTORY.length);
  expect(tables.map((table) => getTableConfig(table).name).toSorted()).toEqual([...ACCESS_TABLE_INVENTORY].toSorted());
  expect(ACCESS_TABLES).toEqual(tables);
  for (const table of tables) {
    const config = getTableConfig(table);
    expect(config.schema).toBe(CORE_SCHEMA_NAME);
    expect(config.name.startsWith('access_')).toBe(true);
    expect(new Set<string>(ACCESS_TABLE_INVENTORY).has(config.name)).toBe(true);
    expect(new Set<string>(CORE_TABLE_INVENTORY).has(config.name)).toBe(true);
    expect(CORE_TABLES.includes(table)).toBe(true);
    expect(Object.values(coreDatabaseSchema).includes(table)).toBe(true);
  }
});

it('keeps the global release catalog outside tenant RLS and every intent table inside it', () => {
  const releaseTables = [accessCatalogSnapshots, accessCatalogEntries, accessCatalogFieldPaths];
  for (const table of releaseTables) {
    const config = getTableConfig(table);
    expect(config.enableRLS).toBe(false);
    expect(config.policies).toHaveLength(0);
  }
  const tenantTables = Object.values(accessDatabaseSchema).filter(
    (table) => !releaseTables.some((release) => release === table),
  );
  for (const table of tenantTables) {
    const config = getTableConfig(table);
    expect(config.enableRLS).toBe(true);
    // The shared runtime keeps its session-setting policies on every tenant table; evidence tables are append-only.
    const sharedActions = APPEND_ONLY_POLICY_TABLES.has(config.name)
      ? ['select', 'insert']
      : ['select', 'insert', 'update', 'delete'];
    const requestActions = [
      ...(GATEWAY_REQUEST_READ_TABLES.has(config.name) ? ['select'] : []),
      ...(GATEWAY_REQUEST_INSERT_TABLES.has(config.name) ? ['insert'] : []),
    ];
    // Compare every policy, not just policies found by role: neither request identity may appear
    // on a shared policy, and no other identity may appear on a gateway policy.
    const expected = [
      ...sharedActions.map((action) => `${config.name}_${action}:${action}:ontos_runtime`),
      ...requestActions.map(
        (action) => `${config.name}_gateway_request_${action}:${action}:${GATEWAY_REQUEST_ROLES.join(',')}`,
      ),
    ];
    expect(
      config.policies
        .map((policy) => `${policy.name}:${policy.for}:${policyRolesOf(policy).toSorted().join(',')}`)
        .toSorted(),
    ).toEqual(expected.toSorted());

    const sealedTenant = sealedTenantPredicate(config.name);
    for (const policy of config.policies.filter((candidate) =>
      policyRolesOf(candidate).includes('assortment_runtime'),
    )) {
      const using = policy.using && dialect.sqlToQuery(policy.using).sql;
      const withCheck = policy.withCheck && dialect.sqlToQuery(policy.withCheck).sql;
      expect(using).toBe(policy.for === 'select' ? sealedTenant : undefined);
      expect(withCheck).toBe(policy.for === 'insert' ? sealedTenant : undefined);
    }
  }
});

it('pins the registered workload bindings to one live row per principal and key (O73)', () => {
  const workloadChecks = checks(accessWorkloadBindings);
  // The key grammar of the contract: a module namespace and one kebab name.
  expect(workloadChecks.get('access_workload_bindings_key_ck')).toContain('workload_key');
  expect(workloadChecks.get('access_workload_bindings_key_ck')).toContain('length');
  // A revoked binding names its revocation instant; an active one never does.
  expect(workloadChecks.get('access_workload_bindings_revoked_ck')).toContain('revoked_at');
  expect(workloadChecks.get('access_workload_bindings_status_ck')).toContain("'revoked'");
  const indexes = constraintNames(accessWorkloadBindings);
  expect(indexes.indexes).toEqual(
    expect.arrayContaining([
      'access_workload_bindings_active_uk',
      'access_workload_bindings_incarnation_uk',
      'access_workload_bindings_tenant_id_uk',
    ]),
  );
  // At most one live binding per principal and key, so a revoked one never blocks a re-bind.
  const activeIndex = getTableConfig(accessWorkloadBindings).indexes.find(
    (index) => index.config.name === 'access_workload_bindings_active_uk',
  );
  const activeWhere = activeIndex?.config.where;
  expect(activeWhere).toBeDefined();
  expect(dialect.sqlToQuery(activeWhere ?? sql`false`).sql).toBe(
    '"core"."access_workload_bindings"."status" = \'active\'',
  );
  // The binding's principal is a person or a workload of this same tenant, never another tenant's.
  expect(constraintNames(accessWorkloadBindings).foreignKeys).toEqual(
    expect.arrayContaining([
      'access_workload_bindings_principal_fk',
      'access_workload_bindings_tenant_id_tenants_tenant_id_fk',
    ]),
  );
});

it('pins the explicit company registrations to one live company per binding (D6)', () => {
  const companyChecks = checks(accessWorkloadCompanyBindings);
  // A revoked registration names its revocation instant; an active one never does.
  expect(companyChecks.get('access_workload_company_bindings_status_ck')).toContain("'revoked'");
  expect(companyChecks.get('access_workload_company_bindings_revoked_ck')).toContain('revoked_at');
  const indexes = constraintNames(accessWorkloadCompanyBindings);
  expect(indexes.indexes).toEqual(
    expect.arrayContaining([
      'access_workload_company_bindings_active_uk',
      'access_workload_company_bindings_incarnation_uk',
      'access_workload_company_bindings_tenant_id_uk',
    ]),
  );
  // At most one live company per binding, so a second company is refused and a revoked one never
  // blocks a fresh registration.
  const activeIndex = getTableConfig(accessWorkloadCompanyBindings).indexes.find(
    (index) => index.config.name === 'access_workload_company_bindings_active_uk',
  );
  const activeWhere = activeIndex?.config.where;
  expect(activeWhere).toBeDefined();
  expect(dialect.sqlToQuery(activeWhere ?? sql`false`).sql).toBe(
    '"core"."access_workload_company_bindings"."status" = \'active\'',
  );
  // The registration names a binding and a company of this same tenant, never another tenant's.
  expect(indexes.foreignKeys).toEqual(
    expect.arrayContaining([
      'access_workload_company_bindings_binding_fk',
      'access_workload_company_bindings_company_fk',
      'access_workload_company_bindings_tenant_id_tenants_tenant_id_fk',
    ]),
  );
});

it('binds each frozen command to the exact proposal and its digest, with no mutation policy (O75/O90)', () => {
  const frozen = getTableConfig(accessFrozenCommands);
  expect(frozen.primaryKeys.map((key) => key.getName())).toContain('access_frozen_commands_pk');
  expect(
    frozen.foreignKeys
      .find((key) => key.getName() === 'access_frozen_commands_proposal_fk')
      ?.reference()
      .columns.map((column) => column.name),
  ).toEqual(['tenant_id', 'proposal_id', 'scope_id', 'capability_key', 'command_digest']);
  expect(checks(accessFrozenCommands).get('access_frozen_commands_digest_ck')).toContain('command_digest');
  expect(checks(accessFrozenCommands).get('access_frozen_commands_command_ck')).toContain('jsonb_typeof');
  expect(constraintNames(accessProposals).indexes).toContain('access_proposals_invocation_uk');
  expect(getTableConfig(accessProposals).columns.map((column) => column.name)).toContain('action_invocation_id');
});

it('holds exactly one scope and one holder in SQL', () => {
  const scopeChecks = checks(accessScopes);
  expect(scopeChecks.get('access_scopes_xor_ck')).toContain('is null');
  expect(scopeChecks.get('access_scopes_xor_ck')).toContain('<>');
  expect(scopeChecks.get('access_scopes_tenant_context_ck')).toContain('"tenant_context_id" is null or');
  expect(nullArms(scopeChecks.get('access_scopes_xor_ck') ?? '')).toBe(2);
  const assignmentChecks = checks(accessAssignments);
  expect(assignmentChecks.get('access_assignments_holder_xor_ck')).toContain('<>');
  expect(nullArms(assignmentChecks.get('access_assignments_holder_xor_ck') ?? '')).toBe(2);
  // Membership and team membership carry the same holder XOR: a person and an agent never share a row.
  for (const table of [accessMemberships, accessTeamMembers]) {
    const config = getTableConfig(table);
    const holderCheck = checks(table).get(`${config.name}_holder_xor_ck`);
    expect(holderCheck).toContain('<>');
    expect(nullArms(holderCheck ?? '')).toBe(2);
  }
  // An invalid control: the XOR is not a tautology over one column pair.
  expect(assignmentChecks.get('access_assignments_holder_xor_ck')).not.toBe(scopeChecks.get('access_scopes_xor_ck'));
});

it('keeps incarnations, envelopes and approvals in named unique keys and checks', () => {
  const revisions = constraintNames(accessRoleRevisions);
  expect(revisions.indexes).toContain('access_role_revisions_number_uk');
  expect(checks(accessRoleRevisions).get('access_role_revisions_provenance_ck')).toContain(
    "('template', 'customer_changed', 'manual', 'imported')",
  );
  // O47: only the template-derived provenances name a template.
  expect(checks(accessRoleRevisions).get('access_role_revisions_template_ck')).toContain(
    "('template', 'customer_changed')",
  );
  const mandates = constraintNames(accessMandates);
  expect(mandates.indexes).toContain('access_mandates_proposal_uk');
  expect(mandates.indexes).toContain('access_mandates_scope_uk');
  const proposalColumns = getTableConfig(accessProposals).columns.map((column) => column.name);
  const mandateColumns = getTableConfig(accessMandates).columns.map((column) => column.name);
  // M5/O52: exactly one table owns the lifecycle status, the proposal row, and exactly one table owns
  // the approval, the approval record: no approval fact exists on both sides and no witness set is
  // stored twice, so there is nothing that could ever diverge.
  expect(mandateColumns).not.toContain('status');
  expect(mandateColumns).not.toContain('authority_json');
  expect(mandateColumns).toEqual(
    expect.arrayContaining([
      'approved_at',
      'approval_expires_at',
      'approver_assignment_incarnation_id',
      'approver_id',
      'execution_assignment_incarnation_id',
    ]),
  );
  expect(proposalColumns).toEqual(expect.arrayContaining(['ended_at', 'executed_at', 'status']));
  for (const approvalColumn of [
    'approval_expires_at',
    'approved_at',
    'approver_assignment_incarnation_id',
    'approver_id',
    'execution_assignment_incarnation_id',
  ]) {
    expect(proposalColumns).not.toContain(approvalColumn);
  }
  const proposalChecks = checks(accessProposals);
  expect(proposalChecks.get('access_proposals_execution_ck')).toContain('execution_operation_id');
  // The approval record points at the one frozen command of one proposal, so it can never claim
  // another scope, capability or digest than the proposal it approves (R3b-N3c).
  expect(constraintNames(accessProposals).indexes).toContain('access_proposals_command_uk');
  const proposalKey = getTableConfig(accessMandates).foreignKeys.find(
    (key) => key.getName() === 'access_mandates_proposal_fk',
  );
  expect(proposalKey?.reference().columns.map((column) => column.name)).toEqual([
    'tenant_id',
    'proposal_id',
    'scope_id',
    'capability_key',
    'command_digest',
  ]);
  expect(checks(accessMandates).get('access_mandates_ttl_ck')).toContain('approval_expires_at');
  // R3b-N3a: a witness row carries the grant's real mode, so a propose-mode grant can never stand in
  // for an approval witness.
  const witnessKey = getTableConfig(accessMandateGrants).foreignKeys.find(
    (key) => key.getName() === 'access_mandate_grants_grant_fk',
  );
  expect(witnessKey?.reference().columns.map((column) => column.name)).toContain('mode');
  expect(constraintNames(accessProposals).indexes).toContain('access_proposals_execution_uk');
  // O52: the grant identity omits the role revision and names the exact cell.
  const grantColumns = getTableConfig(accessGrantIncarnations).columns.map((column) => column.name);
  expect(grantColumns).toEqual(expect.arrayContaining(['capability_key', 'mode', 'role_id', 'slot']));
  expect(grantColumns).not.toContain('role_revision_id');
  expect(checks(accessGrantIncarnations).get('access_grants_cell_identity_ck')).toContain('capability_key');
  // R2-H1: a witness carries the mode its purpose requires and the grant's real capability.
  const witnessColumns = getTableConfig(accessMandateGrants).columns.map((column) => column.name);
  expect(witnessColumns).toEqual(expect.arrayContaining(['mode', 'scope_id']));
  expect(checks(accessMandateGrants).get('access_mandate_grants_mode_ck')).toContain("'approve'");
  const delegationChecks = checks(accessDelegations);
  expect(delegationChecks.get('access_delegations_self_ck')).toContain('manager_id');
  expect(delegationChecks.get('access_delegations_redelegate_ck')).toBe(
    'not "core"."access_delegations"."can_redelegate"',
  );
  expect(delegationChecks.get('access_delegations_envelope_ck')).toContain('cardinality');
  expect(checks(accessProposals).get('access_proposals_requester_ck')).toContain('principalId');
  expect(checks(accessDecisionLogs).get('access_decision_logs_actor_ck')).toContain('principalId');
  expect(checks(accessChangeItems).get('access_change_items_status_ck')).toContain("'undone'");
  expect(checks(accessAgentConnections).get('access_connections_status_ck')).toContain("'expired'");
  expect(checks(accessAgentConnections).get('access_connections_period_ck')).toContain('<');
  expect(checks(accessConsentSnapshots).get('access_consent_snapshots_revision_ck')).toContain('> 0');
  expect(checks(accessProposals).get('access_proposals_end_ck')).toContain('rejected_by');
  const journalChecks = checks(accessOperationJournals);
  expect(journalChecks.get('access_operation_journals_phase_ck')).toContain("'committed'");
  expect(journalChecks.get('access_operation_journals_time_ck')).toContain('<=');
  expect(journalChecks.get('access_operation_journals_projection_ck')).toContain('projection_token');
  expect(checks(accessDecisionLogs).get('access_decision_logs_correlation_ck')).toContain('correlation_id');
  expect(checks(accessChangeItems).get('access_change_items_lineage_ck')).toContain('lineage_from');
});

it('keeps every reference tenant-qualified inside one tenant', () => {
  for (const table of [
    accessAssignments,
    accessDelegations,
    accessMandates,
    accessMandateGrants,
    accessMemberships,
    accessProposals,
    accessConsentSnapshots,
    accessDecisionLogs,
    accessScopes,
    accessTeamMembers,
    accessTeams,
    accessWorkloadCompanyBindings,
    accessWorkloadBindings,
  ]) {
    const { foreignKeys } = constraintNames(table);
    expect(foreignKeys.some((name) => name.endsWith('_tenant_id_tenants_tenant_id_fk'))).toBe(true);
  }
  for (const table of [
    accessAssignments,
    accessMandates,
    accessMandateGrants,
    accessConsentSnapshots,
    accessMemberships,
    accessTeamMembers,
    accessWorkloadCompanyBindings,
    accessWorkloadBindings,
  ]) {
    for (const key of getTableConfig(table).foreignKeys) {
      const reference = key.reference();
      const scoped = reference.columns.length === reference.foreignColumns.length;
      expect([key.getName(), scoped]).toEqual([key.getName(), true]);
      if (reference.foreignTable !== undefined) {
        expect(reference.columns.map((column) => column.name)).toContain('tenant_id');
      }
    }
  }
});

it('pins membership and team intent to one scope, one holder and one live row', () => {
  const membershipChecks = checks(accessMemberships);
  expect(membershipChecks.get('access_memberships_kind_ck')).toContain("'access_admin'");
  expect(membershipChecks.get('access_memberships_status_ck')).toContain("'suspended'");
  // O46: owner and access_admin are a verified human's relations, never an agent's.
  expect(membershipChecks.get('access_memberships_manager_ck')).toContain("'member'");
  expect(membershipChecks.get('access_memberships_period_ck')).toContain('<');
  const membershipIndexes = constraintNames(accessMemberships).indexes;
  expect(membershipIndexes).toEqual(
    expect.arrayContaining(['access_memberships_subject_uk', 'access_memberships_agent_uk']),
  );
  const teamChecks = checks(accessTeams);
  expect(teamChecks.get('access_teams_name_ck')).toContain('200');
  expect(constraintNames(accessTeams).indexes).toContain('access_teams_name_uk');
  // A team belongs to exactly one scope, and a team membership reaches its team inside that tenant.
  const teamKey = getTableConfig(accessTeamMembers).foreignKeys.find(
    (key) => key.getName() === 'access_team_members_team_fk',
  );
  expect(teamKey?.reference().columns.map((column) => column.name)).toEqual(['tenant_id', 'team_id']);
  expect(teamKey?.reference().foreignColumns.map((column) => column.name)).toEqual(['tenant_id', 'team_id']);
  const scopeKey = getTableConfig(accessMemberships).foreignKeys.find(
    (key) => key.getName() === 'access_memberships_scope_fk',
  );
  expect(scopeKey?.reference().foreignColumns.map((column) => column.name)).toEqual(['tenant_id', 'scope_id']);
  // A team membership is current intent: it is removed, so no status column narrows it.
  expect(checks(accessTeamMembers).has('access_team_members_status_ck')).toBe(false);
});
