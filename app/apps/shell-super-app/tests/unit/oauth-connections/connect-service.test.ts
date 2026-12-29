import {
  ConnectionGrantIdSchema,
  ConnectionLegalEntityIdSchema,
  ConnectionModuleIdSchema,
  ConnectionPrincipalIdSchema,
} from '@app/shared-contracts/oauth-connections';
import { Context, DateTime, Duration, Effect, Fiber, Layer, Logger, Option, Ref, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { TestClock } from 'effect/testing';
import type {
  ConnectCompanyOption,
  ConnectDraftRequest,
  ConnectionWritePolicy,
} from '@app/shared-contracts/oauth-connections';
import { OAuthAuthenticationAudit, OAuthGrantModulesSchema } from '@app/core-runtime';
import type { OAuthGrantRecord } from '@app/core-runtime';
import { expect, it, test } from 'effect-rstest';

import { OAuthGrantRegistry } from '../../../../../packages/core-runtime/src/auth/oauth-grant-registry-service.ts';
import { makeInstalledModuleCatalogLayer } from '../../../api/modules/installed-module-catalog.ts';
import { toProblem } from '../../../api/oauth-connections/connect-http.ts';
import {
  OPTIONS_BUDGET_CAUSE,
  approve,
  buildDenyRedirect,
  choosePreselect,
  connectOptionsWith,
  createDraft,
} from '../../../api/oauth-connections/connect-service.ts';
import type { ConnectOptionsPorts, ConnectSession } from '../../../api/oauth-connections/connect-service.ts';
import { connectionScopeOf } from '../../../api/oauth-connections/connection-scope.ts';
import {
  ConnectionForbidden,
  ConnectionInvalid,
  ConnectionUnavailable,
} from '../../../api/oauth-connections/errors.ts';
import { OAuthFlow } from '../../../api/oauth-connections/oauth-flow.ts';
import type { OAuthFlowService, VerifiedOAuthQuery } from '../../../api/oauth-connections/oauth-flow.ts';
import { toGrantRow } from '../../../api/oauth-connections/grant-store.ts';
import { makeCompositionSnapshot } from '../../fixtures/application-composition.ts';
import { SubjectAccessInspection } from '@app/core-runtime/access/enforcement';
import type { SubjectInspectionStages } from '@app/core-runtime/access/enforcement';
import { subjectInspectionFixture } from '../oauth-connections-admin/subject-inspection.fixture.ts';
import { grantRegistryFixture, retainedGrant } from './grant-registry-fixture.ts';
import { agentConnectionStoreDouble, unusedPeopleCommandsLayer } from '../../support/agent-connection-store-double.ts';

const ISSUER = 'http://localhost:3020/shell-super-app-api/oauth';

const verified = (state: string | null): VerifiedOAuthQuery => ({
  agent: null,
  clientId: 'https://claude.ai/oauth/mcp-client.json',
  company: null,
  redirectUri: 'http://localhost:5555/callback',
  resource: 'http://localhost:3020/mcp',
  scope: 'ontos',
  state,
});

const company = (legalEntityId: string, agentIds: readonly string[] = []): ConnectCompanyOption => ({
  agents: agentIds.map((principalId) => ({
    displayName: principalId,
    modules: [],
    principalId: ConnectionPrincipalIdSchema.make(principalId),
    writePolicy: 'approval',
  })),
  legalEntityId: ConnectionLegalEntityIdSchema.make(legalEntityId),
  legalName: `Firma ${legalEntityId}`,
  modules: [],
});

test('buildDenyRedirect adds access_denied, the original state and the issuer', () => {
  const href = buildDenyRedirect(verified('xyz'), ISSUER);
  expect(href.startsWith('http://localhost:5555/callback?')).toBe(true);
  expect(href).toContain('error=access_denied');
  expect(href).toContain('state=xyz');
  expect(href).toContain('iss=http%3A%2F%2Flocalhost%3A3020%2Fshell-super-app-api%2Foauth');
});

test('buildDenyRedirect leaves out state when the request had none', () => {
  const url = new URL(buildDenyRedirect(verified(null), ISSUER));
  expect(url.searchParams.has('state')).toBe(false);
  expect(url.searchParams.get('error')).toBe('access_denied');
  expect(url.searchParams.get('iss')).toBe(ISSUER);
});

test('choosePreselect prefers the requested company when it is offered', () => {
  expect(
    choosePreselect({
      activeLegalEntityId: 'le-a',
      companies: [company('le-a'), company('le-b')],
      requestedAgent: null,
      requestedCompany: 'le-b',
    }),
  ).toStrictEqual({ agentPrincipalId: Option.none(), legalEntityId: Option.some('le-b') });
});

test('choosePreselect falls back to the active company for an unknown requested company', () => {
  expect(
    choosePreselect({
      activeLegalEntityId: 'le-a',
      companies: [company('le-a'), company('le-b')],
      requestedAgent: null,
      requestedCompany: 'le-unknown',
    }),
  ).toStrictEqual({ agentPrincipalId: Option.none(), legalEntityId: Option.some('le-a') });
});

test('choosePreselect selects the only company and nothing when several are offered without a hint', () => {
  expect(
    choosePreselect({
      activeLegalEntityId: null,
      companies: [company('le-a')],
      requestedAgent: null,
      requestedCompany: null,
    }),
  ).toStrictEqual({ agentPrincipalId: Option.none(), legalEntityId: Option.some('le-a') });
  expect(
    choosePreselect({
      activeLegalEntityId: null,
      companies: [company('le-a'), company('le-b')],
      requestedAgent: null,
      requestedCompany: null,
    }),
  ).toStrictEqual({ agentPrincipalId: Option.none(), legalEntityId: Option.none() });
});

test('choosePreselect keeps the requested agent only when the chosen company offers it', () => {
  const companies = [company('le-a', ['agent-1']), company('le-b', ['agent-2'])];
  expect(
    choosePreselect({ activeLegalEntityId: null, companies, requestedAgent: 'agent-1', requestedCompany: 'le-a' }),
  ).toStrictEqual({ agentPrincipalId: Option.some('agent-1'), legalEntityId: Option.some('le-a') });
  expect(
    choosePreselect({ activeLegalEntityId: null, companies, requestedAgent: 'agent-2', requestedCompany: 'le-a' }),
  ).toStrictEqual({ agentPrincipalId: Option.none(), legalEntityId: Option.some('le-a') });
});

/** The person is signed in to le-a (tenant-1) and also belongs to le-b; both have agents the person may operate. */
const agents = [
  { displayName: 'Agent Eins', principalId: 'agent-1' },
  { displayName: 'Agent Dva', principalId: 'agent-2' },
];
const crm = { label: 'CRM', moduleId: ConnectionModuleIdSchema.make('crm'), read: true, write: false };
const session: ConnectSession = {
  activeLegalEntityId: 'le-a',
  authBindingId: 'binding-1',
  companies: [
    { legalEntityId: 'le-a', legalName: 'Firma A' },
    { legalEntityId: 'le-b', legalName: 'Firma B' },
  ],
  displayName: 'Ada',
  principalId: 'person-1',
  scope: { ...connectionScopeOf(toGrantRow(retainedGrant)), legalEntityId: 'le-a', tenantId: 'tenant-1' },
  sessionId: 'session-1',
  tenantId: 'tenant-1',
  userId: 'user-1',
};
const request = { oauthQuery: 'signed-query' };
const signedQuery: VerifiedOAuthQuery = {
  agent: null,
  clientId: 'https://claude.ai/oauth/mcp-client.json',
  company: null,
  redirectUri: 'http://localhost:5555/callback',
  resource: 'http://localhost:3020/mcp',
  scope: 'ontos',
  state: 'xyz',
};
const flow: OAuthFlowService = {
  deleteGrantTokens: () => Effect.void,
  findClient: () => Effect.succeed(Option.some({ clientId: signedQuery.clientId, logoUri: null, name: 'Claude' })),
  verifyQuery: () => Effect.succeed(signedQuery),
};
/** The registry as the connect flow reads it; every agent listing is recorded into `agentReads`. */
const servicesWith = (agentReads: string[]) =>
  Context.merge(
    Context.make(OAuthFlow, flow),
    Context.make(
      OAuthGrantRegistry,
      grantRegistryFixture({
        listAgentPrincipals: (tenantId) =>
          Effect.sync(() => {
            agentReads.push(tenantId);
            return agents;
          }),
      }),
    ),
  );

const policy: ConnectionWritePolicy = 'direct';
interface AuthorityRead {
  readonly actingKind: string;
  readonly legalEntityId: string;
}

/**
 * Human authority of the requester's company (le-a offers CRM). Like `loadActingAuthority`, it refuses a company other
 * than the requester's own and any agent; every read it is asked is recorded in `reads`.
 */
const authorityDouble =
  (reads: AuthorityRead[]): ConnectOptionsPorts<never>['authorityOf'] =>
  (asker, input) => {
    reads.push({ actingKind: input.actingKind, legalEntityId: input.legalEntityId });
    if (asker.tenantId !== input.tenantId || asker.legalEntityId !== input.legalEntityId) {
      return Effect.fail(new ConnectionUnavailable({ cause: 'Connection scope differs from requester scope' }));
    }
    if (input.actingKind === 'agent') {
      return Effect.fail(
        new ConnectionUnavailable({
          cause: 'OAuth agent has no credential-bound access connection and consent revision',
        }),
      );
    }
    return Effect.succeed({
      labelOf: () => 'CRM',
      live: { read: new Set<string>(), write: new Set<string>() },
      offered: [crm],
      policyCap: policy,
    });
  };

/** The agents the person operates in le-a, as the live port offers them: one, with what it can use there. */
const agentOffer = {
  displayName: 'Agent Eins',
  modules: [crm],
  principalId: ConnectionPrincipalIdSchema.make('agent-1'),
  writePolicy: 'approval' as const,
};
const agentsDouble =
  (asked: string[]): ConnectOptionsPorts<never>['agentsOf'] =>
  (asking) =>
    Effect.sync(() => {
      asked.push(asking.principalId);
      return [agentOffer];
    });
const noAgents: ConnectOptionsPorts<never>['agentsOf'] = () => Effect.succeed([]);

/** Everything `createDraft` names in its requirements. The inspection records each authority read it is asked. */
const draftServices = (agentReads: string[]) =>
  Effect.gen(function* draftDependencies() {
    const snapshot = yield* makeCompositionSnapshot([]);
    const inspection = subjectInspectionFixture({ snapshot, subjects: [] });
    const random = SecureRandom.make((size) => new Uint8Array(size).fill(7));
    return {
      inspection,
      services: (yield* Layer.build(
        Layer.mergeAll(
          inspection.layer,
          makeInstalledModuleCatalogLayer(Effect.succeed(snapshot)),
          agentConnectionStoreDouble().layer,
          unusedPeopleCommandsLayer,
        ),
      )).pipe(Context.merge(servicesWith(agentReads)), Context.add(SecureRandom.SecureRandom, random)),
    };
  });

it.effect('offers only the scoped company, with the agents the person operates there and what each can use', () => {
  const reads: AuthorityRead[] = [];
  const agentReads: string[] = [];
  const asked: string[] = [];
  return connectOptionsWith({ agentsOf: agentsDouble(asked), authorityOf: authorityDouble(reads) })(
    session,
    request,
  ).pipe(
    Effect.provideContext(servicesWith(agentReads)),
    Effect.flatMap((options) =>
      Effect.sync(() => {
        expect(options.state).toBe('ready');
        expect(options.companies).toStrictEqual([
          { agents: [agentOffer], legalEntityId: 'le-a', legalName: 'Firma A', modules: [crm] },
        ]);
        // The agent offer is asked once, for the session person and their own company only.
        expect(asked).toStrictEqual(['person-1']);
        expect(options.preselect).toStrictEqual({
          agentPrincipalId: Option.none(),
          legalEntityId: Option.some('le-a'),
        });
        expect(options.user).toStrictEqual({
          displayName: 'Ada',
          principalId: ConnectionPrincipalIdSchema.make('person-1'),
        });
        expect(reads).toStrictEqual([{ actingKind: 'human', legalEntityId: 'le-a' }]);
        expect(agentReads).toStrictEqual([]);
      }),
    ),
  );
});

it.effect('answers access_blocked, with no form, when the session is not scoped to a company it may offer', () => {
  const reads: AuthorityRead[] = [];
  const agentReads: string[] = [];
  const unscoped: ConnectSession = { ...session, scope: { ...session.scope, legalEntityId: 'le-unknown' } };
  return connectOptionsWith({ agentsOf: noAgents, authorityOf: authorityDouble(reads) })(unscoped, request).pipe(
    Effect.provideContext(servicesWith(agentReads)),
    Effect.flatMap((options) =>
      Effect.sync(() => {
        expect(options.state).toBe('access_blocked');
        expect(options.companies).toStrictEqual([]);
        expect(options.preselect).toStrictEqual({ agentPrincipalId: Option.none(), legalEntityId: Option.none() });
        expect(reads).toStrictEqual([]);
        expect(agentReads).toStrictEqual([]);
      }),
    ),
  );
});

it.effect('refuses a draft for an agent the person does not operate, before any authority read', () =>
  Effect.gen(function* agentDraftRefused() {
    const agentReads: string[] = [];
    const { inspection, services } = yield* draftServices(agentReads);
    const agentDraft: ConnectDraftRequest = {
      actingPrincipalId: Option.some(ConnectionPrincipalIdSchema.make('agent-1')),
      legalEntityId: ConnectionLegalEntityIdSchema.make('le-a'),
      modules: 'all',
      oauthQuery: 'signed-query',
      writePolicy: 'direct',
    };
    const refused = yield* createDraft(session, agentDraft).pipe(Effect.provideContext(services), Effect.result);
    expect(Result.isFailure(refused)).toBe(true);
    if (Result.isFailure(refused)) {
      expect(refused.failure).toStrictEqual(
        new ConnectionForbidden({ code: 'acting_principal_forbidden', reason: 'Za tohoto agenta nesmíte jednat.' }),
      );
    }
    expect(agentReads).toStrictEqual([]);
    expect(inspection.requesterScopes).toStrictEqual([]);
  }),
);

it.effect('refuses a draft for a company other than the scoped one before any authority read', () =>
  Effect.gen(function* otherCompanyDraftRefused() {
    const { inspection, services } = yield* draftServices([]);
    const otherCompany: ConnectDraftRequest = {
      actingPrincipalId: Option.none(),
      legalEntityId: ConnectionLegalEntityIdSchema.make('le-b'),
      modules: 'all',
      oauthQuery: 'signed-query',
      writePolicy: 'direct',
    };
    const refused = yield* createDraft(session, otherCompany).pipe(Effect.provideContext(services), Effect.result);
    expect(Result.isFailure(refused)).toBe(true);
    if (Result.isFailure(refused)) {
      expect(refused.failure).toStrictEqual(
        new ConnectionForbidden({ code: 'access_blocked', reason: 'K této firmě nemáte přístup.' }),
      );
    }
    expect(inspection.requesterScopes).toStrictEqual([]);
  }),
);

// The live authority reads validate scope identities as UUIDs, so approval uses UUID scope values throughout.
const tenantUuid = '00000000-0000-4000-8000-0000000000a1';
const companyUuid = '00000000-0000-4000-8000-0000000000a2';
const otherCompanyUuid = '00000000-0000-4000-8000-0000000000b2';
const personUuid = '00000000-0000-4000-8000-0000000000c1';
const agentUuid = '00000000-0000-4000-8000-0000000000c2';
const draftGrantId = '00000000-0000-4000-8000-0000000000d1';
const approveRequest = { grantId: ConnectionGrantIdSchema.make(draftGrantId), oauthQuery: 'signed-query' };
const approvalSession: ConnectSession = {
  ...session,
  activeLegalEntityId: companyUuid,
  companies: [{ legalEntityId: companyUuid, legalName: 'Firma A' }],
  principalId: personUuid,
  scope: { ...session.scope, legalEntityId: companyUuid, principalId: personUuid, tenantId: tenantUuid },
  tenantId: tenantUuid,
};

/** A draft of this session as the registry returns it to approval; by default a person's own read of `crm`. */
const draftRow = (createdAt: Date, overrides: Partial<OAuthGrantRecord> = {}): OAuthGrantRecord => ({
  ...retainedGrant,
  actingKind: 'human',
  actingPrincipalId: personUuid,
  clientId: signedQuery.clientId,
  createdAt,
  grantId: draftGrantId,
  legalEntityId: companyUuid,
  modules: Schema.decodeUnknownSync(OAuthGrantModulesSchema)([{ access: 'read', moduleId: 'crm' }]),
  sessionId: 'session-1',
  status: 'draft',
  tenantId: tenantUuid,
  userId: 'user-1',
  userPrincipalId: personUuid,
  writePolicy: 'read_only',
  ...overrides,
});

/**
 * The approval's dependencies: a fresh draft (`draftOverrides` on top), the authority the subjects give, and every
 * write recorded in `writes` instead of performed. A refusal that wrote anything is visible in `writes`.
 */
/** Inspection calls one step made: one authority description is one scope call and at most two capability batches. */
interface InspectionCalls {
  capabilities: number;
  scope: number;
}

/** The fixture's real inspection, counting each call it answers. */
/** The same stages, counting each scope and capability batch asked. */
const countedStages = (stages: SubjectInspectionStages, calls: InspectionCalls): SubjectInspectionStages => ({
  ...stages,
  capabilities: (asked) =>
    Effect.suspend(() => {
      calls.capabilities += 1;
      return stages.capabilities(asked);
    }),
  scope: Effect.suspend(() => {
    calls.scope += 1;
    return stages.scope;
  }),
});

const countingInspection = (inspection: ReturnType<typeof subjectInspectionFixture>, calls: InspectionCalls) =>
  Layer.effect(
    SubjectAccessInspection,
    Effect.gen(function* countedInspection() {
      const service = yield* SubjectAccessInspection;
      return {
        ...service,
        // The description runs its scope and capability batches as stages of one staged inspection.
        staged: (input, body) => service.staged(input, (stages) => body(countedStages(stages, calls))),
      };
    }),
  ).pipe(Layer.provideMerge(inspection.layer));

const approvalServices = (
  draftOverrides: Partial<OAuthGrantRecord>,
  writes: string[],
  subjects: Parameters<typeof subjectInspectionFixture>[0]['subjects'] = [],
  calls?: InspectionCalls,
) =>
  Effect.gen(function* approvalDependencies() {
    const row = draftRow(yield* DateTime.nowAsDate, draftOverrides);
    const snapshot = yield* makeCompositionSnapshot([]);
    const inspection = subjectInspectionFixture({ snapshot, subjects });
    return (yield* Layer.build(
      Layer.mergeAll(
        countingInspection(inspection, calls ?? { capabilities: 0, scope: 0 }),
        makeInstalledModuleCatalogLayer(Effect.succeed(snapshot)),
        agentConnectionStoreDouble().layer,
        unusedPeopleCommandsLayer,
      ),
    )).pipe(
      Context.add(OAuthFlow, flow),
      Context.add(
        OAuthGrantRegistry,
        grantRegistryFixture({
          approveDraftGrant: () =>
            Effect.sync(() => {
              writes.push('approve');
              return Option.none();
            }),
          findGrant: () => Effect.succeed(Option.some(row)),
          setGrantStatus: () =>
            Effect.sync(() => {
              writes.push('status');
              return Option.none();
            }),
        }),
      ),
      Context.add(OAuthAuthenticationAudit, {
        record: () =>
          Effect.sync(() => {
            writes.push('audit');
          }),
      }),
    );
  });

it.effect('a draft for all modules is refused when nothing is offered, before anything is inserted', () =>
  Effect.gen(function* allWithNothingOffered() {
    // No subject holds any right here, so the offer is empty and `all` has nothing to mean.
    const { services } = yield* draftServices([]);
    const everything: ConnectDraftRequest = {
      actingPrincipalId: Option.none(),
      legalEntityId: ConnectionLegalEntityIdSchema.make(companyUuid),
      modules: 'all',
      oauthQuery: 'signed-query',
      writePolicy: 'direct',
    };
    const refused = yield* createDraft(approvalSession, everything).pipe(
      Effect.provideContext(services),
      Effect.result,
    );
    expect(Result.isFailure(refused)).toBe(true);
    if (Result.isFailure(refused)) {
      expect(refused.failure).toStrictEqual(new ConnectionInvalid({ code: 'modules_invalid' }));
    }
  }),
);

it.effect('approval refuses a draft of another company before any authority read or write', () =>
  Effect.gen(function* otherCompanyApproval() {
    const writes: string[] = [];
    const services = yield* approvalServices({ legalEntityId: otherCompanyUuid }, writes, [
      { legalEntityId: otherCompanyUuid, principalId: personUuid, tenantId: tenantUuid },
    ]);
    const refused = yield* approve(approvalSession, approveRequest).pipe(
      Effect.provideContext(services),
      Effect.result,
    );
    expect(Result.isFailure(refused)).toBe(true);
    if (Result.isFailure(refused)) {
      expect(refused.failure).toStrictEqual(
        new ConnectionUnavailable({ cause: 'Retained connection scope differs from original requester' }),
      );
    }
    expect(writes).toStrictEqual([]);
  }),
);

it.effect('approval refuses an agent draft whose agent the person no longer operates, before any write', () =>
  Effect.gen(function* agentApprovalRefused() {
    const writes: string[] = [];
    const services = yield* approvalServices({ actingKind: 'agent', actingPrincipalId: agentUuid }, writes, [
      { kind: 'agent', legalEntityId: companyUuid, principalId: agentUuid, tenantId: tenantUuid },
    ]);
    const refused = yield* approve(approvalSession, approveRequest).pipe(
      Effect.provideContext(services),
      Effect.result,
    );
    expect(Result.isFailure(refused)).toBe(true);
    if (Result.isFailure(refused)) {
      expect(refused.failure).toStrictEqual(
        new ConnectionForbidden({ code: 'acting_principal_forbidden', reason: 'Za tohoto agenta nesmíte jednat.' }),
      );
    }
    expect(writes).toStrictEqual([]);
  }),
);

it.effect('approval re-checks the drafted modules against current authority and refuses a withdrawn right', () =>
  Effect.gen(function* withdrawnRightRefused() {
    // The person's subject is no longer offered any module, so the draft's `crm` read is not within authority now.
    const writes: string[] = [];
    const calls: InspectionCalls = { capabilities: 0, scope: 0 };
    const services = yield* approvalServices({}, writes, [], calls);
    const refused = yield* approve(approvalSession, approveRequest).pipe(
      Effect.provideContext(services),
      Effect.result,
    );
    expect(Result.isFailure(refused)).toBe(true);
    if (Result.isFailure(refused)) {
      expect(refused.failure).toStrictEqual(new ConnectionInvalid({ code: 'modules_invalid' }));
    }
    expect(writes).toStrictEqual([]);
    // The approval describes the person's live authority once; a person outside the company stops at the scope.
    expect(calls).toStrictEqual({ capabilities: 0, scope: 1 });
  }),
);

it.effect('approval describes a member of the company once: one scope and at most two capability batches', () =>
  Effect.gen(function* approvalDescribesOnce() {
    // A member of the company who holds no right: the description runs in full and finds nothing to offer.
    const writes: string[] = [];
    const calls: InspectionCalls = { capabilities: 0, scope: 0 };
    const services = yield* approvalServices(
      {},
      writes,
      [{ legalEntityId: companyUuid, principalId: personUuid, tenantId: tenantUuid }],
      calls,
    );
    const refused = yield* approve(approvalSession, approveRequest).pipe(
      Effect.provideContext(services),
      Effect.result,
    );
    expect(Result.isFailure(refused)).toBe(true);
    expect(writes).toStrictEqual([]);
    expect(calls.scope).toBe(1);
    expect(calls.capabilities).toBeLessThanOrEqual(2);
  }),
);

it.effect('ends a stalled options build at the 20 second budget as the retryable 503 problem', () => {
  const stalled: ConnectOptionsPorts<never> = { agentsOf: noAgents, authorityOf: () => Effect.never };
  return Effect.gen(function* stalledBuild() {
    const fiber = yield* connectOptionsWith(stalled)(session, request).pipe(
      Effect.provideContext(servicesWith([])),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.seconds(19));
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(Duration.seconds(1));
    const outcome = yield* Fiber.join(fiber).pipe(Effect.result);
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toStrictEqual(new ConnectionUnavailable({ cause: OPTIONS_BUDGET_CAUSE }));
      const problem = yield* toProblem(outcome.failure);
      expect(problem.status).toBe(503);
      expect(problem).toMatchObject({ retryable: true, status: 503 });
    }
  });
});

it.effect('logs one structured line with each phase duration and the counts when the build is slow', () => {
  const entries: unknown[] = [];
  const slow: ConnectOptionsPorts<never> = {
    agentsOf: noAgents,
    authorityOf: (asker, input, trace) =>
      TestClock.adjust(Duration.seconds(4)).pipe(Effect.andThen(authorityDouble([])(asker, input, trace))),
  };
  return connectOptionsWith(slow)(session, request).pipe(
    Effect.provideContext(servicesWith([])),
    Effect.provideService(
      Logger.CurrentLoggers,
      new Set([
        Logger.make((options) => {
          entries.push(Logger.formatStructured.log(options));
        }),
      ]),
    ),
    Effect.flatMap(() =>
      Effect.sync(() => {
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          annotations: {
            activePhase: 'none',
            companies: 2,
            companyAuthorityMs: 4000,
            outcome: 'ok',
            totalMs: 4000,
            verifyClientMs: 0,
          },
        });
      }),
    ),
  );
});

/** A slow-options line may carry only null, numbers and fixed lower-camel names: never an identifier or secret. */
const SlowOptionsLogSchema = Schema.Struct({
  annotations: Schema.Record(
    Schema.String,
    Schema.Union([Schema.Null, Schema.Number, Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z_]*$/u))]),
  ),
});

it.effect('names the authority step that was running, with its timings and counts, when the budget cuts it off', () => {
  const entries: unknown[] = [];
  // The authority read finishes its catalog and scope steps, then stalls inside the capability batch.
  const stalledInBatch: ConnectOptionsPorts<never> = {
    agentsOf: noAgents,
    authorityOf: (_asker, _input, trace) =>
      Effect.gen(function* stalledAuthority() {
        yield* Ref.set(trace, {
          actions: 240,
          active: 'capabilities',
          carriers: 334,
          durations: { modules: 12, scope: 340 },
          inspectionCalls: 2,
        });
        return yield* Effect.never;
      }),
  };
  return Effect.gen(function* cutOffBuild() {
    const fiber = yield* connectOptionsWith(stalledInBatch)(session, request).pipe(
      Effect.provideContext(servicesWith([])),
      Effect.provideService(
        Logger.CurrentLoggers,
        new Set([
          Logger.make((options) => {
            entries.push(Logger.formatStructured.log(options));
          }),
        ]),
      ),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.seconds(20));
    const outcome = yield* Fiber.join(fiber).pipe(Effect.result);
    expect(Result.isFailure(outcome)).toBe(true);
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    // Fixed names, counts and milliseconds only: no person, tenant, company, token or cookie value is logged.
    const logged = yield* Schema.decodeUnknownEffect(SlowOptionsLogSchema)(entry);
    expect(Object.values(logged.annotations)).not.toContain(session.principalId);
    expect(Object.values(logged.annotations)).not.toContain(session.scope.tenantId);
    expect(entry).toMatchObject({
      annotations: {
        activePhase: 'companyAuthority',
        authorityActions: 240,
        authorityActivePhase: 'capabilities',
        authorityCapabilitiesMs: null,
        authorityCarriers: 334,
        authorityCatalogMs: 12,
        authorityInspectionCalls: 2,
        authorityScopeMs: 340,
        companies: 2,
        companyAuthorityMs: null,
        outcome: 'budget_exceeded',
        totalMs: 20_000,
      },
      message: 'OAuth connect options slow',
    });
  });
});
