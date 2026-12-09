import {
  AgentAccessClientIdSchema,
  AgentAccessGrantIdSchema,
  ConnectionSummarySchema,
} from '@app/shared-contracts/agent-access';
import { AgentModuleKeySchema, AgentPrincipalIdSchema } from '@app/shared-contracts/agent-proposals';
import type { ConnectionLimits, ConnectionSummary, PrincipalRef } from '@app/shared-contracts/agent-access';
import { Effect, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { CompanyDirectoryPort } from '../../../api/oauth-connections-admin/company-directory.ts';
import { ConnectionsUnavailable } from '../../../api/oauth-connections-admin/connections-unavailable.ts';
import type {
  CompanyAgent,
  ConnectionsAdminDeps,
  ConnectionsCaller,
  GrantAdminPort,
} from '../../../api/oauth-connections-admin/ports.ts';
import {
  listForAdmin,
  listMine,
  replaceAgentOperators,
  revokeConnection,
  updateConnection,
} from '../../../api/oauth-connections-admin/handlers.ts';

const tenantId = 'tenant-1';
const companyA = { legalEntityId: 'company-a', legalName: 'Firma A' };
const companyB = { legalEntityId: 'company-b', legalName: 'Firma B' };

const limits: ConnectionLimits = {
  maxWritePolicy: 'approval',
  modules: [
    { label: 'Sklad', moduleId: AgentModuleKeySchema.make('warehouse'), read: true, write: true },
    { label: 'Účetnictví', moduleId: AgentModuleKeySchema.make('finance'), read: true, write: false },
  ],
};

const summary = (overrides: Partial<typeof ConnectionSummarySchema.Encoded> = {}): ConnectionSummary =>
  Schema.decodeUnknownSync(ConnectionSummarySchema)({
    acting: { displayName: 'Agent Sklad', kind: 'agent', principalId: AgentPrincipalIdSchema.make('agent-1') },
    allModules: false,
    client: {
      clientId: AgentAccessClientIdSchema.make('client-a'),
      host: 'claude.ai',
      kind: 'cimd',
      logoUri: null,
      name: 'Claude',
    },
    createdAt: '2026-10-01T10:00:00.000Z',
    delegatedBy: { displayName: 'Jana Nováková', principalId: AgentPrincipalIdSchema.make('person-1') },
    granted: {
      modules: [
        { access: 'write', moduleId: AgentModuleKeySchema.make('warehouse') },
        { access: 'read', moduleId: AgentModuleKeySchema.make('finance') },
      ],
      writePolicy: 'approval',
    },
    grantId: AgentAccessGrantIdSchema.make('g1'),
    lastUsedAt: null,
    legalEntityId: companyA.legalEntityId,
    legalName: companyA.legalName,
    limits,
    live: true,
    modules: [],
    profileId: 'profile-1',
    revokedAt: null,
    revokeNote: null,
    revokeReason: null,
    status: 'active',
    tenantId,
    user: { displayName: 'Jana Nováková', principalId: AgentPrincipalIdSchema.make('person-1') },
    writePolicy: 'approval',
    ...overrides,
  });

type Person = PrincipalRef & { readonly legalEntityId: string };
type Agent = CompanyAgent & { readonly legalEntityId: string };

interface Fixture {
  readonly agents: Agent[];
  readonly connections: ConnectionSummary[];
  readonly operators: Record<string, string[]>;
  readonly people: Person[];
}

const caller = (overrides: Partial<ConnectionsCaller>): ConnectionsCaller => ({
  isCompanyAdmin: false,
  legalEntityId: companyA.legalEntityId,
  legalName: companyA.legalName,
  principal: {
    authMethod: 'session',
    legalEntityId: companyA.legalEntityId,
    principalId: AgentPrincipalIdSchema.make('person-1'),
    tenantId,
  },
  principalId: AgentPrincipalIdSchema.make('person-1'),
  tenantId,
  ...overrides,
});

const fixture = (): Fixture => ({
  agents: [
    {
      description: null,
      displayName: 'Agent Sklad',
      hasProfile: false,
      legalEntityId: companyA.legalEntityId,
      modules: [{ access: 'read', moduleId: AgentModuleKeySchema.make('warehouse') }],
      ownerPrincipalId: null,
      principalId: AgentPrincipalIdSchema.make('agent-1'),
      status: 'active',
      writePolicy: 'approval',
    },
    {
      description: null,
      displayName: 'Agent Účet',
      hasProfile: false,
      legalEntityId: companyA.legalEntityId,
      modules: [{ access: 'read', moduleId: AgentModuleKeySchema.make('finance') }],
      ownerPrincipalId: null,
      principalId: AgentPrincipalIdSchema.make('agent-2'),
      status: 'active',
      writePolicy: 'direct',
    },
    {
      description: null,
      displayName: 'Agent B',
      hasProfile: false,
      legalEntityId: companyB.legalEntityId,
      modules: [],
      ownerPrincipalId: null,
      principalId: AgentPrincipalIdSchema.make('agent-b'),
      status: 'active',
      writePolicy: 'read_only',
    },
  ],
  connections: [
    summary({ grantId: AgentAccessGrantIdSchema.make('g1') }),
    summary({ grantId: AgentAccessGrantIdSchema.make('g2'), revokedAt: '2026-10-02T10:00:00.000Z', status: 'revoked' }),
    summary({
      acting: { displayName: 'Agent Účet', kind: 'agent', principalId: AgentPrincipalIdSchema.make('agent-2') },
      delegatedBy: { displayName: 'Petr Svoboda', principalId: AgentPrincipalIdSchema.make('person-2') },
      grantId: AgentAccessGrantIdSchema.make('g3'),
      user: { displayName: 'Petr Svoboda', principalId: AgentPrincipalIdSchema.make('person-2') },
      writePolicy: 'direct',
    }),
    summary({
      grantId: AgentAccessGrantIdSchema.make('g4'),
      legalEntityId: companyB.legalEntityId,
      legalName: companyB.legalName,
      user: { displayName: 'Karel Černý', principalId: AgentPrincipalIdSchema.make('person-3') },
    }),
  ],
  operators: { 'agent-1': ['person-1'], 'agent-2': [] },
  people: [
    {
      displayName: 'Jana Nováková',
      legalEntityId: companyA.legalEntityId,
      principalId: AgentPrincipalIdSchema.make('person-1'),
    },
    {
      displayName: 'Petr Svoboda',
      legalEntityId: companyA.legalEntityId,
      principalId: AgentPrincipalIdSchema.make('person-2'),
    },
    {
      displayName: 'Karel Černý',
      legalEntityId: companyB.legalEntityId,
      principalId: AgentPrincipalIdSchema.make('person-3'),
    },
  ],
});

interface Calls {
  readonly operatorReplacements: Parameters<CompanyDirectoryPort<never>['replaceOperators']>[0][];
  readonly revokes: Parameters<GrantAdminPort<never>['revoke']>[0][];
  snapshots: number;
  readonly updates: Parameters<GrantAdminPort<never>['update']>[0][];
}

const makeDeps = (state: Fixture) => {
  const calls: Calls = { operatorReplacements: [], revokes: [], snapshots: 0, updates: [] };
  const directory: CompanyDirectoryPort<never> = {
    confirmArchived: () => Effect.void,
    replaceOperators: (input) => {
      calls.operatorReplacements.push(input);
      state.operators[input.agentPrincipalId] = [...input.operatorPrincipalIds];
      return Effect.void;
    },
    snapshot: Effect.sync(() => {
      calls.snapshots += 1;
      return {
        agents: state.agents
          .filter((agent) => agent.legalEntityId === companyA.legalEntityId)
          .map((agent) => ({
            ...agent,
            operatorCommand: null,
            operatorPrincipalIds: state.operators[agent.principalId] ?? [],
          })),
        members: [...state.agents, ...state.people]
          .filter((member) => member.legalEntityId === companyA.legalEntityId)
          .map((member) => member.principalId),
        people: state.people
          .filter((person) => person.legalEntityId === companyA.legalEntityId)
          .map(({ displayName, principalId }) => ({ displayName, principalId })),
      };
    }),
  };
  const grants: GrantAdminPort<never> = {
    get: (grantId) =>
      Effect.succeed(Option.fromUndefinedOr(state.connections.find((connection) => connection.grantId === grantId))),
    list: (filter) =>
      Effect.succeed(
        state.connections.filter(
          (connection) =>
            connection.tenantId === filter.tenantId &&
            filter.statuses.includes(connection.status) &&
            (filter.legalEntityId === undefined || connection.legalEntityId === filter.legalEntityId) &&
            (filter.userPrincipalId === undefined || connection.user.principalId === filter.userPrincipalId) &&
            (filter.actingPrincipalId === undefined || connection.acting.principalId === filter.actingPrincipalId),
        ),
      ),
    revoke: (input) => {
      calls.revokes.push(input);
      return Effect.void;
    },
    update: (input) => {
      calls.updates.push(input);
      return Effect.void;
    },
  };
  const deps: ConnectionsAdminDeps<never> = {
    directory,
    grants,
    mcpUrl: 'http://localhost:3020/mcp',
  };
  return { calls, deps };
};

const narrowing = (
  overrides: Partial<Parameters<typeof updateConnection>[2]> = {},
): Parameters<typeof updateConnection>[2] => ({
  allModules: false,
  grantId: AgentAccessGrantIdSchema.make('g1'),
  modules: [{ access: 'read', moduleId: AgentModuleKeySchema.make('warehouse') }],
  writePolicy: 'read_only',
  ...overrides,
});

it.effect('lists only the caller active connections with the MCP URL', () =>
  Effect.gen(function* listMineTest() {
    const { deps } = makeDeps(fixture());
    const response = yield* listMine(caller({}), deps);
    expect(response.connections.map((connection) => connection.grantId)).toEqual(['g1']);
    expect(response.mcpUrl).toBe('http://localhost:3020/mcp');
  }),
);

it.effect('refuses the company list to a person who is not a company admin', () =>
  Effect.gen(function* forbiddenListTest() {
    const { deps } = makeDeps(fixture());
    const error = yield* Effect.flip(listForAdmin(caller({}), deps, { filter: {} }));
    expect(Predicate.isTagged(error, 'ConnectionsForbidden')).toBe(true);
  }),
);

it.effect('filters the company list and counts the active tiles', () =>
  Effect.gen(function* adminListTest() {
    const { deps } = makeDeps(fixture());
    const response = yield* listForAdmin(caller({ isCompanyAdmin: true }), deps, { filter: { status: 'active' } });
    expect(response.company).toEqual(companyA);
    expect(response.mcpUrl).toBe(deps.mcpUrl);
    expect(response.connections.map((connection) => connection.grantId)).toEqual(['g1', 'g3']);
    expect(response.stats).toEqual({ active: 2, agentsConnected: 2, directWrite: 1 });
    expect(response.filterOptions.people.map((person) => person.principalId)).toEqual(['person-1', 'person-2']);
  }),
);

it.effect('rejects a write on a module the connection may only read', () =>
  Effect.gen(function* readOnlyModuleTest() {
    const state = fixture();
    const { calls, deps } = makeDeps(state);
    const error = yield* Effect.flip(
      updateConnection(
        caller({}),
        deps,
        narrowing({ modules: [{ access: 'write', moduleId: AgentModuleKeySchema.make('finance') }] }),
      ),
    );
    expect(Predicate.isTagged(error, 'ConnectionsInvalid')).toBe(true);
    expect(calls.updates).toHaveLength(0);
  }),
);

it.effect('rejects a write policy above the connection maximum', () =>
  Effect.gen(function* policyAboveMaxTest() {
    const { calls, deps } = makeDeps(fixture());
    const error = yield* Effect.flip(updateConnection(caller({}), deps, narrowing({ writePolicy: 'direct' })));
    expect(Predicate.isTagged(error, 'ConnectionsInvalid')).toBe(true);
    expect(calls.updates).toHaveLength(0);
  }),
);

it.effect('refuses to update a connection of another person', () =>
  Effect.gen(function* otherPersonUpdateTest() {
    const { calls, deps } = makeDeps(fixture());
    const error = yield* Effect.flip(
      updateConnection(caller({ principalId: AgentPrincipalIdSchema.make('person-2') }), deps, narrowing()),
    );
    expect(Predicate.isTagged(error, 'ConnectionsForbidden')).toBe(true);
    expect(calls.updates).toHaveLength(0);
  }),
);

it.effect('keeps "Vše" when the connection was approved for everything', () =>
  Effect.gen(function* allModulesKeptTest() {
    const state = fixture();
    state.connections[0] = summary({ allModules: true, granted: { modules: [], writePolicy: 'approval' } });
    const { calls, deps } = makeDeps(state);
    const response = yield* updateConnection(
      caller({}),
      deps,
      narrowing({ allModules: true, modules: [], writePolicy: 'read_only' }),
    );
    expect(response).toEqual({ grantId: AgentAccessGrantIdSchema.make('g1'), status: 'active' });
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0]?.modules).toBe('all');
    expect(calls.updates[0]?.writePolicy).toBe('read_only');
  }),
);

it.effect('refuses to widen a connection beyond what was approved, even within live rights', () =>
  Effect.gen(function* wideningTest() {
    const state = fixture();
    state.connections[0] = summary({
      granted: {
        modules: [{ access: 'read', moduleId: AgentModuleKeySchema.make('warehouse') }],
        writePolicy: 'read_only',
      },
    });
    const { calls, deps } = makeDeps(state);
    const attempts = [
      narrowing({ writePolicy: 'approval' }),
      narrowing({ allModules: true, modules: [] }),
      narrowing({ modules: [{ access: 'write', moduleId: AgentModuleKeySchema.make('warehouse') }] }),
      narrowing({ modules: [{ access: 'read', moduleId: AgentModuleKeySchema.make('finance') }] }),
    ];
    for (const attempt of attempts) {
      const error = yield* Effect.flip(updateConnection(caller({}), deps, attempt));
      expect(Predicate.isTagged(error, 'ConnectionsInvalid')).toBe(true);
    }
    expect(calls.updates).toHaveLength(0);
    yield* updateConnection(caller({}), deps, narrowing());
    expect(calls.updates).toHaveLength(1);
  }),
);

it.effect('answers an absent Option with ConnectionsNotFound without updating or revoking', () =>
  Effect.gen(function* absentConnectionTest() {
    const { calls, deps } = makeDeps(fixture());
    const update = yield* Effect.flip(
      updateConnection(caller({}), deps, narrowing({ grantId: AgentAccessGrantIdSchema.make('missing') })),
    );
    const revoke = yield* Effect.flip(
      revokeConnection(caller({}), deps, { grantId: AgentAccessGrantIdSchema.make('missing') }),
    );
    expect(Predicate.isTagged(update, 'ConnectionsNotFound')).toBe(true);
    expect(Predicate.isTagged(revoke, 'ConnectionsNotFound')).toBe(true);
    expect(calls.updates).toEqual([]);
    expect(calls.revokes).toEqual([]);
  }),
);

it.effect('hides a present connection belonging to another tenant', () =>
  Effect.gen(function* otherTenantConnectionTest() {
    const state = fixture();
    state.connections[0] = summary({ tenantId: 'another-tenant' });
    const { calls, deps } = makeDeps(state);
    const update = yield* Effect.flip(updateConnection(caller({}), deps, narrowing()));
    const revoke = yield* Effect.flip(
      revokeConnection(caller({}), deps, { grantId: AgentAccessGrantIdSchema.make('g1') }),
    );
    expect(Predicate.isTagged(update, 'ConnectionsNotFound')).toBe(true);
    expect(Predicate.isTagged(revoke, 'ConnectionsNotFound')).toBe(true);
    expect(calls.updates).toEqual([]);
    expect(calls.revokes).toEqual([]);
  }),
);

it.effect('answers a stale update or revoke with ConnectionsGone', () =>
  Effect.gen(function* staleTest() {
    const { calls, deps } = makeDeps(fixture());
    const update = yield* Effect.flip(
      updateConnection(caller({}), deps, narrowing({ grantId: AgentAccessGrantIdSchema.make('g2') })),
    );
    expect(Predicate.isTagged(update, 'ConnectionsGone')).toBe(true);
    const revoke = yield* Effect.flip(
      revokeConnection(caller({}), deps, { grantId: AgentAccessGrantIdSchema.make('g2') }),
    );
    expect(Predicate.isTagged(revoke, 'ConnectionsGone')).toBe(true);
    expect(calls.updates.length + calls.revokes.length).toBe(0);
  }),
);

it.effect('rejects an over-long revoke reason and an unknown status filter with Czech messages', () =>
  Effect.gen(function* validationTest() {
    const { calls, deps } = makeDeps(fixture());
    const long = yield* Effect.flip(
      revokeConnection(caller({}), deps, { grantId: AgentAccessGrantIdSchema.make('g1'), reason: 'x'.repeat(501) }),
    );
    expect(Predicate.isTagged(long, 'ConnectionsInvalid')).toBe(true);
    expect(calls.revokes).toHaveLength(0);
    const status = yield* Effect.flip(
      listForAdmin(caller({ isCompanyAdmin: true }), deps, { filter: { status: 'draft' } }),
    );
    expect(Predicate.isTagged(status, 'ConnectionsInvalid')).toBe(true);
  }),
);

it.effect('keeps a company B admin from revoking a company A connection', () =>
  Effect.gen(function* crossCompanyRevokeTest() {
    const { calls, deps } = makeDeps(fixture());
    const error = yield* Effect.flip(
      revokeConnection(
        caller({
          isCompanyAdmin: true,
          legalEntityId: companyB.legalEntityId,
          legalName: companyB.legalName,
          principalId: AgentPrincipalIdSchema.make('person-3'),
        }),
        deps,
        { grantId: AgentAccessGrantIdSchema.make('g1'), reason: 'Odebrání přístupu' },
      ),
    );
    expect(Predicate.isTagged(error, 'ConnectionsForbidden')).toBe(true);
    expect(calls.revokes).toHaveLength(0);
  }),
);

it.effect('requires a reason when an admin revokes someone else connection', () =>
  Effect.gen(function* adminReasonTest() {
    const state = fixture();
    const { calls, deps } = makeDeps(state);
    const error = yield* Effect.flip(
      revokeConnection(caller({ isCompanyAdmin: true, principalId: AgentPrincipalIdSchema.make('person-4') }), deps, {
        grantId: AgentAccessGrantIdSchema.make('g3'),
      }),
    );
    expect(Predicate.isTagged(error, 'ConnectionsInvalid')).toBe(true);
    expect(calls.revokes).toHaveLength(0);

    const response = yield* revokeConnection(
      caller({ isCompanyAdmin: true, principalId: AgentPrincipalIdSchema.make('person-4') }),
      deps,
      {
        grantId: AgentAccessGrantIdSchema.make('g3'),
        reason: '  Odchod z firmy  ',
      },
    );
    expect(response).toEqual({ grantId: AgentAccessGrantIdSchema.make('g3'), status: 'revoked' });
    expect(calls.revokes[0]?.reasonCode).toBe('admin');
    expect(calls.revokes[0]?.reasonText).toBe('Odchod z firmy');
  }),
);

it.effect('records a self-service revoke as reason user', () =>
  Effect.gen(function* ownerRevokeTest() {
    const { calls, deps } = makeDeps(fixture());
    const response = yield* revokeConnection(caller({}), deps, {
      grantId: AgentAccessGrantIdSchema.make('g1'),
      reason: 'user',
    });
    expect(response).toEqual({ grantId: AgentAccessGrantIdSchema.make('g1'), status: 'revoked' });
    expect(calls.revokes[0]?.reasonCode).toBe('user');
    expect(calls.revokes[0]?.reasonText).toBeNull();
  }),
);

it.effect('refuses operator changes to a person who is not a company admin', () =>
  Effect.gen(function* operatorForbiddenTest() {
    const { deps } = makeDeps(fixture());
    const error = yield* Effect.flip(
      replaceAgentOperators(caller({}), deps, {
        agentPrincipalId: AgentPrincipalIdSchema.make('agent-1'),
        operatorPrincipalIds: [],
      }),
    );
    expect(Predicate.isTagged(error, 'ConnectionsForbidden')).toBe(true);
  }),
);

it.effect('does not find an agent of another company', () =>
  Effect.gen(function* operatorAgentNotFoundTest() {
    const { deps } = makeDeps(fixture());
    const error = yield* Effect.flip(
      replaceAgentOperators(caller({ isCompanyAdmin: true }), deps, {
        agentPrincipalId: AgentPrincipalIdSchema.make('agent-b'),
        operatorPrincipalIds: [],
      }),
    );
    expect(Predicate.isTagged(error, 'ConnectionsNotFound')).toBe(true);
  }),
);

it.effect('rejects an operator from another company', () =>
  Effect.gen(function* foreignOperatorTest() {
    const { deps } = makeDeps(fixture());
    const error = yield* Effect.flip(
      replaceAgentOperators(caller({ isCompanyAdmin: true }), deps, {
        agentPrincipalId: AgentPrincipalIdSchema.make('agent-1'),
        operatorPrincipalIds: ['person-3'].map((id) => AgentPrincipalIdSchema.make(id)),
      }),
    );
    expect(Predicate.isTagged(error, 'ConnectionsInvalid')).toBe(true);
  }),
);

it.effect('revokes the delegated connection of a removed operator', () =>
  Effect.gen(function* removedOperatorTest() {
    const { calls, deps } = makeDeps(fixture());
    const response = yield* replaceAgentOperators(caller({ isCompanyAdmin: true }), deps, {
      agentPrincipalId: AgentPrincipalIdSchema.make('agent-1'),
      operatorPrincipalIds: ['person-2', 'person-2'].map((id) => AgentPrincipalIdSchema.make(id)),
    });
    expect(response.operators.map((person) => person.principalId)).toEqual(['person-2']);
    expect(response.revokedConnections).toBe(1);
    expect(calls.revokes.map((revoke) => [revoke.grantId, revoke.reasonCode])).toEqual([['g1', 'operator_removed']]);
    expect(calls.operatorReplacements[0]?.operatorPrincipalIds).toEqual(['person-2']);
    expect(calls.snapshots).toBe(1);
    expect(calls.operatorReplacements[0]?.snapshot.agents[0]?.operatorPrincipalIds).toEqual(['person-1']);
    expect(calls.operatorReplacements[0]).not.toHaveProperty('actorPrincipalId');
    expect(calls.operatorReplacements[0]).not.toHaveProperty('tenantId');
    expect(calls.operatorReplacements[0]).not.toHaveProperty('legalEntityId');
  }),
);

it.effect('finishes removed-delegator revocation after a previously committed operator projection', () =>
  Effect.gen(function* retryRevocationTest() {
    const state = fixture();
    state.operators['agent-1'] = ['person-2'];
    const { calls, deps } = makeDeps(state);
    yield* replaceAgentOperators(caller({ isCompanyAdmin: true }), deps, {
      agentPrincipalId: AgentPrincipalIdSchema.make('agent-1'),
      operatorPrincipalIds: ['person-2'].map((id) => AgentPrincipalIdSchema.make(id)),
    });
    expect(calls.revokes.map(({ grantId }) => grantId)).toEqual(['g1']);
    expect(calls.snapshots).toBe(1);
  }),
);

it.effect('rejects inactive agents before operator changes or connection revocation', () =>
  Effect.gen(function* inactiveAgentTest() {
    const state = fixture();
    for (const [index, agent] of state.agents.entries()) {
      if (agent.principalId === 'agent-1') {
        state.agents[index] = { ...agent, status: 'disabled' };
      }
    }
    const { calls, deps } = makeDeps(state);
    const error = yield* Effect.flip(
      replaceAgentOperators(caller({ isCompanyAdmin: true }), deps, {
        agentPrincipalId: AgentPrincipalIdSchema.make('agent-1'),
        operatorPrincipalIds: [],
      }),
    );
    expect(Predicate.isTagged(error, 'ConnectionsInvalid')).toBe(true);
    expect(calls.operatorReplacements).toEqual([]);
    expect(calls.revokes).toEqual([]);
  }),
);

it.effect('does not revoke connections or report success before operator projection confirmation', () =>
  Effect.gen(function* projectionFailureTest() {
    const { calls, deps } = makeDeps(fixture());
    const failing = {
      ...deps,
      directory: {
        ...deps.directory,
        replaceOperators: () => Effect.fail(new ConnectionsUnavailable({ cause: 'Projection still pending' })),
      },
    };
    const error = yield* Effect.flip(
      replaceAgentOperators(caller({ isCompanyAdmin: true }), failing, {
        agentPrincipalId: AgentPrincipalIdSchema.make('agent-1'),
        operatorPrincipalIds: [],
      }),
    );
    expect(Predicate.isTagged(error, 'ConnectionsUnavailable')).toBe(true);
    expect(calls.revokes).toEqual([]);
  }),
);
