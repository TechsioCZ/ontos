import { PlanningEvidenceSchema, PlanningPredicateIdSchema } from '@app/core-runtime/search/planning/contract';
import {
  SearchPlanningBudgetExceeded,
  SearchPlanningClarification,
  SearchPlanningInvalid,
  SearchPlanningUnavailable,
  SearchPlanningUnsupported,
} from '@app/core-runtime/search/planning/errors';
import {
  OntosSearchDescriptorSchema,
  OntosShellContributionsSchema,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { declaredCall, declaredWriteCall, moduleOperation } from '@app/core-runtime/sdk';
import { bindPlanningReadCall } from '@app/core-runtime/search/planning/governed-call';
import { makeSearchPlanningRuntime } from '@app/core-runtime/search/planning/runtime';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { toOntosSearchEvidence } from '../../api/ontos-search/governed-search/evidence.ts';
import {
  ontosPlanningContext,
  proposeOntosSearchPlan,
  registerOntosSearchProvider,
  validateOntosSearchPlan,
} from '../../api/ontos-search/governed-search/plan.ts';

import { LegalEntityIdSchema, TenantIdSchema } from '../../shared/browser-api.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const moduleId = 'party.registry';
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '40000000-0000-4000-8000-000000000009',
  authContextRef: 'better-auth-session:ontos-search-test',
  authMethod: 'session',
  legalEntityId: '20000000-0000-4000-8000-000000000001',
  principalId: '40000000-0000-4000-8000-000000000008',
  tenantId,
});
const context = ontosPlanningContext({ ...principal, correlationId: 'ontos-search-test' });
const provider = (
  name: 'counterparty' | 'party',
  requestFilters: readonly ('includeArchived' | 'role')[],
  key = `${moduleId}.${name}.search`,
) => ({
  appId: 'party-registry',
  contribution: Schema.decodeUnknownSync(OntosShellContributionsSchema.fields.search.value)({
    accessDeclaration: {
      key,
      kind: 'read',
      modes: ['run'],
      placement: { group: 'search', level: 'basic' },
      risk: 'sensitive',
      selectors: ['all'],
    },
    contributionKey: key,
    entrypoint: {
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: key,
      moduleKey: moduleId,
      role: 'search',
      scope: 'tenant',
    },
    searchKey: key,
  }),
  descriptor: Schema.decodeUnknownSync(OntosSearchDescriptorSchema)({
    accessFiltering: 'resource_permission',
    accessKey: key,
    key,
    legalEntityScope: 'required',
    owningModuleId: moduleId,
    requestFilters,
    resourceType: `${moduleId}.${name}`,
  }),
  moduleId,
});
const counterparties = provider('counterparty', ['includeArchived', 'role']);
const parties = provider('party', ['includeArchived']);
const allowed = { outcome: 'ALLOWED', provider: counterparties } as const;
const request = { includeArchived: false, query: 'ACME', role: 'CUSTOMER' } as const;
const planningFixture = proposeOntosSearchPlan(context, request, [allowed]).pipe(Effect.flatMap(Effect.fromNullishOr));

const readRequest = Schema.Struct({
  limit: Schema.Number,
  predicateIds: Schema.Array(PlanningPredicateIdSchema),
  query: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1)),
});
const readResponse = Schema.Struct({
  appliedPredicateIds: Schema.Array(PlanningPredicateIdSchema),
  evidence: Schema.Array(PlanningEvidenceSchema),
  mode: Schema.Literal('candidates'),
});
const evidenceRef = (owner: typeof counterparties, id: string) =>
  Schema.decodeSync(PlanningEvidenceSchema.fields.ref)({
    moduleId: owner.moduleId,
    resourceId: id,
    resourceType: owner.descriptor.resourceType,
    tenantId,
  });
const registration = (
  owner: typeof counterparties,
  {
    count = () => {},
    fill = false,
    kind = 'read',
  }: {
    readonly count?: () => void;
    readonly fill?: boolean;
    readonly kind?: 'read' | 'write';
  } = {},
) => {
  const providerId = { entrypointKey: owner.descriptor.key, moduleId: owner.moduleId, schemaVersion: '1' };
  const read = declaredCall(
    moduleOperation({
      kind: 'read',
      path: '/search-test',
      provider: providerId,
      request: readRequest,
      response: readResponse,
    }),
    'ontos-search.test',
  );
  const write = declaredWriteCall(
    moduleOperation({
      kind: 'write',
      path: '/write-test',
      provider: providerId,
      request: readRequest,
      response: readResponse,
    }),
    'ontos-search.test-write',
    'read',
  );
  // Simulate a miswired registration: the write declaration overwrites every read declaration field.
  const candidate = { ...read };
  const declaration = kind === 'read' ? candidate : Object.assign(candidate, write);
  return registerOntosSearchProvider(owner, {
    evidenceAllowed: ({ allowed: value }) => value,
    evidenceCall: bindPlanningReadCall({
      declaration: declaredCall(
        moduleOperation({
          kind: 'read',
          path: '/evidence-test',
          provider: providerId,
          request: Schema.Struct({}),
          response: Schema.Struct({ allowed: Schema.Boolean }),
        }),
        'ontos-search.test',
      ),
      invoke: () =>
        Effect.sync(() => {
          count();
          return { _tag: 'Ok', value: { allowed: true } } as const;
        }),
      scope: context.scope,
    }),
    readCall: bindPlanningReadCall<typeof readRequest.Type, typeof readResponse.Type>({
      declaration,
      invoke: ({ limit, predicateIds }) =>
        Effect.sync(() => {
          count();
          return {
            _tag: 'Ok',
            value: {
              appliedPredicateIds: predicateIds,
              evidence: fill
                ? Array.from({ length: limit }, (_, index) => ({
                    fields: [],
                    locator: 'fixture',
                    ref: evidenceRef(owner, `30000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`),
                    sourceRevision: 'fixture-revision',
                  }))
                : [],
              mode: 'candidates',
            },
          } as const;
        }),
      scope: context.scope,
    }),
    toEvidenceRequest: () => ({}),
    toReadRequest: ({ limit, predicates, preferences }) => ({
      limit,
      predicateIds: predicates.map(({ id }) => id),
      query: preferences.map(({ text }) => text).join(' '),
    }),
    toReadResult: (response) => response,
  });
};
const propose = (query: string) => proposeOntosSearchPlan(context, { query }, [allowed]);
const runtime = makeSearchPlanningRuntime([registration(counterparties), registration(parties)]);

it.effect('emits one deterministic step per gate-allowed provider', () =>
  Effect.gen(function* testPlanning() {
    const archiveRequest = { includeArchived: false, query: 'ACME' };
    const partyAdmission = { outcome: 'ALLOWED', provider: parties } as const;
    const first = yield* proposeOntosSearchPlan(context, archiveRequest, [partyAdmission, allowed]);
    const second = yield* proposeOntosSearchPlan(context, archiveRequest, [allowed, partyAdmission]);
    expect(first?.proposal.steps).toHaveLength(2);
    expect(first?.proposal).toEqual(second?.proposal);
    const filtered = yield* proposeOntosSearchPlan(context, archiveRequest, [
      { ...partyAdmission, outcome: 'DENIED' },
      allowed,
    ]);
    expect(filtered?.providers).toEqual([counterparties]);
    expect(filtered?.proposal.steps).toHaveLength(1);
    const approval = yield* proposeOntosSearchPlan(context, archiveRequest, [
      allowed,
      { ...partyAdmission, outcome: 'NEEDS_APPROVAL' },
    ]);
    expect(approval?.proposal.steps).toEqual(filtered?.proposal.steps);
    expect(approval?.requirements.requiredOperations).toEqual(
      filtered?.proposal.steps.map(({ operation }) => operation),
    );
    const outage = yield* Effect.flip(
      proposeOntosSearchPlan(context, archiveRequest, [allowed, { ...partyAdmission, outcome: 'UNAVAILABLE' }]),
    );
    expect(Schema.is(SearchPlanningUnavailable)(outage)).toBe(true);
    expect(outage).toMatchObject({ code: 'current-access', retryable: true });
  }),
);

it.effect('rejects required fan-out beyond the step budget before constructing a proposal', () =>
  Effect.gen(function* testProviderFanOut() {
    const admissions = Array.from({ length: 33 }, (_, index) => ({
      outcome: allowed.outcome,
      provider: provider('counterparty', [], `${moduleId}.counterparty.search-${index + 1}`),
    }));
    const withinBudget = yield* proposeOntosSearchPlan(context, { query: 'ACME' }, admissions.slice(0, 32));
    expect(withinBudget?.proposal.steps).toHaveLength(32);
    const overBudget = yield* Effect.flip(proposeOntosSearchPlan(context, { query: 'ACME' }, admissions));
    expect(Schema.is(SearchPlanningBudgetExceeded)(overBudget)).toBe(true);
    expect(overBudget).toMatchObject({ code: 'reservation' });
  }),
);

it.effect('validates both explicit filters as hard requirements and rejects changes in meaning', () =>
  Effect.gen(function* testPlanning() {
    const planning = yield* planningFixture;
    const core = yield* runtime;
    const { proposal } = planning;
    expect(proposal.predicates).toMatchObject([
      {
        key: 'includeArchived',
        operator: 'eq',
        origin: { kind: 'explicit-filter' },
        value: { kind: 'boolean', value: false },
      },
      {
        key: 'role',
        operator: 'eq',
        origin: { kind: 'explicit-filter', locator: 'role' },
        owner: moduleId,
        value: { kind: 'text', value: 'CUSTOMER' },
      },
    ]);
    yield* validateOntosSearchPlan(core, planning, proposal);
    const weakened = yield* Effect.flip(
      validateOntosSearchPlan(core, planning, { ...proposal, predicates: proposal.predicates.slice(1) }),
    );
    expect(Schema.is(SearchPlanningInvalid)(weakened)).toBe(true);
    expect(Schema.is(SearchPlanningInvalid)(weakened) && weakened.code).toBe('requirements-changed');
    const unavailable = yield* Effect.flip(
      proposeOntosSearchPlan(context, request, [allowed, { outcome: 'ALLOWED', provider: parties }]),
    );
    expect(Schema.is(SearchPlanningUnavailable)(unavailable)).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect('interprets bounded filter clauses without dropping conflicts into lexical text', () =>
  Effect.gen(function* testPlanning() {
    const plan = yield* proposeOntosSearchPlan(context, { query: 'ACME role:CUSTOMER includeArchived:false' }, [
      allowed,
    ]);
    expect(plan?.proposal.preferences).toEqual([{ kind: 'text', text: 'ACME' }]);
    expect(plan?.proposal.predicates).toMatchObject([
      { origin: { kind: 'interpreted' } },
      { origin: { kind: 'interpreted' } },
    ]);
    const conflict = yield* Effect.flip(
      proposeOntosSearchPlan(context, { ...request, query: 'ACME role:SUPPLIER' }, [allowed]),
    );
    expect(Schema.is(SearchPlanningClarification)(conflict)).toBe(true);
  }),
);

it.effect('rejects unknown and registered but non-admitted operations, scope overrides and Commerce policy', () =>
  Effect.gen(function* testPlanning() {
    const planning = yield* planningFixture;
    const core = yield* runtime;
    const { proposal } = planning;
    const step = yield* Effect.fromNullishOr(proposal.steps[0]);
    const errors = yield* Effect.forEach(
      ['ontos-search:missing', registration(parties).operation],
      (operation) =>
        Effect.flip(validateOntosSearchPlan(core, planning, { ...proposal, steps: [{ ...step, operation }] })),
      { concurrency: 1 },
    );
    expect(errors.every(Schema.is(SearchPlanningUnsupported))).toBe(true);
    const forged = { ...proposal, scope: { tenantId } };
    const rejected = yield* Effect.flip(validateOntosSearchPlan(core, planning, forged));
    expect(Schema.is(SearchPlanningInvalid)(rejected)).toBe(true);
    const injected = yield* Effect.flip(
      validateOntosSearchPlan(core, planning, {
        ...proposal,
        steps: [{ ...step, arguments: { tenantId } }],
      }),
    );
    expect(Schema.is(SearchPlanningInvalid)(injected)).toBe(true);
    expect(context.consumer).toBe('ontos-search');
    const commerce = yield* Effect.flip(
      proposeOntosSearchPlan({ ...context, consumer: 'commerce-search' }, request, [allowed]),
    );
    expect(commerce).toMatchObject({ code: 'context-override' });
  }).pipe(Effect.scoped),
);

it.effect('maps only visible title evidence and requires the owner source to match the row', () =>
  Effect.gen(function* testPlanning() {
    const resourceId = '30000000-0000-4000-8000-000000000001';
    const ref = Schema.decodeSync(PlanningEvidenceSchema.fields.ref)({
      moduleId,
      resourceId,
      resourceType: parties.descriptor.resourceType,
      tenantId,
    });
    const row = { archived: false, kind: 'party', matchedViaAlias: true, ref } as const;
    const source = { locator: 'party-name', ref, sourceRevision: 'party-revision-5' };
    expect(yield* toOntosSearchEvidence(context.scope, parties, row, source)).toEqual({ ...source, fields: [] });
    expect((yield* toOntosSearchEvidence(context.scope, parties, { ...row, title: 'ACME' }, source)).fields).toEqual([
      { key: 'title', value: 'ACME' },
    ]);
    const unrelated = yield* Effect.flip(
      toOntosSearchEvidence(context.scope, parties, row, {
        ...source,
        ref: {
          ...ref,
          resourceType: Schema.decodeSync(PlanningEvidenceSchema.fields.ref.fields.resourceType)(
            counterparties.descriptor.resourceType,
          ),
        },
      }),
    );
    expect(unrelated).toMatchObject({ code: 'owner-contract' });
  }),
);

it.effect('reserves reads, per-hit authorizations and the combined release check', () =>
  Effect.gen(function* testBudget() {
    let calls = 0;
    const options = {
      count: () => {
        calls += 1;
      },
      fill: true,
    };
    const core = yield* makeSearchPlanningRuntime([
      registration(counterparties, options),
      registration(parties, options),
    ]);
    const planning = yield* proposeOntosSearchPlan(context, { query: 'ACME' }, [
      allowed,
      { outcome: 'ALLOWED', provider: parties },
    ]).pipe(Effect.flatMap(Effect.fromNullishOr));
    const { proposal } = planning;
    const receipt = yield* validateOntosSearchPlan(core, planning, proposal);
    const execution = yield* core.executePlan(receipt);
    const released = execution.steps.flatMap(({ result }) => result.evidence);
    expect(released).toHaveLength(62);
    expect(calls).toBe(2 + 2 * released.length);
    // Retrieval uses one additional combined authority read before release.
    expect(calls + 1).toBeLessThanOrEqual(128);
    const oversized = yield* Effect.flip(
      validateOntosSearchPlan(core, planning, {
        ...proposal,
        steps: proposal.steps.map((step, index) => ({ ...step, limit: 31 + Number(index === 0) })),
      }),
    );
    expect(Schema.is(SearchPlanningBudgetExceeded)(oversized)).toBe(true);
    expect(oversized).toMatchObject({ code: 'reservation' });
  }).pipe(Effect.scoped),
);

it.effect('admits only an empty plain arguments record', () =>
  Effect.gen(function* testArguments() {
    const planning = yield* planningFixture;
    const core = yield* runtime;
    const { proposal } = planning;
    const step = yield* Effect.fromNullishOr(proposal.steps[0]);
    const validate = (args: string | readonly never[] | { readonly pageSize?: number }) =>
      validateOntosSearchPlan(core, planning, {
        ...proposal,
        steps: [{ ...step, arguments: args }],
      });
    yield* validate({});
    yield* Effect.forEach([{ pageSize: 500 }, 'empty', []], (args) =>
      Effect.flip(validate(args)).pipe(
        Effect.tap((failure) =>
          Effect.sync(() => {
            expect(Schema.is(SearchPlanningInvalid)(failure)).toBe(true);
          }),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect('rejects a write declaration at execution without invoking the owner', () =>
  Effect.gen(function* testReadOnly() {
    let calls = 0;
    const core = yield* makeSearchPlanningRuntime([
      registration(counterparties, {
        count: () => {
          calls += 1;
        },
        kind: 'write',
      }),
    ]);
    const planning = yield* planningFixture;
    const validated = yield* validateOntosSearchPlan(core, planning, planning.proposal);
    const failure = yield* Effect.flip(core.executePlan(validated));
    expect(Schema.is(SearchPlanningInvalid)(failure)).toBe(true);
    expect(failure).toMatchObject({
      code: 'owner-contract',
    });
    expect(calls).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect('requires residual text for owner reads and canonicalizes reserved directives', () =>
  Effect.gen(function* testDirectives() {
    let calls = 0;
    const core = yield* makeSearchPlanningRuntime([
      registration(counterparties, {
        count: () => {
          calls += 1;
        },
      }),
    ]);
    const unsupported = yield* Effect.flip(propose('role:CUSTOMER'));
    expect(Schema.is(SearchPlanningUnsupported)(unsupported)).toBe(true);
    expect(unsupported).toMatchObject({
      code: 'capability',
    });
    expect(calls).toBe(0);
    const admitted = yield* propose('ACME role:CUSTOMER').pipe(Effect.flatMap(Effect.fromNullishOr));
    expect(admitted.proposal).toMatchObject({ mode: 'candidates', preferences: [{ kind: 'text', text: 'ACME' }] });
    yield* core.executePlan(yield* validateOntosSearchPlan(core, admitted, admitted.proposal));
    expect(calls).toBe(1);
    expect((yield* propose('role model'))?.proposal.preferences).toEqual([{ kind: 'text', text: 'role model' }]);
    expect(Schema.is(SearchPlanningClarification)(yield* Effect.flip(propose('role:')))).toBe(true);
    const canonical = yield* propose('ACME Role:customer includearchived:true');
    expect(canonical?.proposal.preferences).toEqual([{ kind: 'text', text: 'ACME' }]);
    expect(canonical?.proposal.predicates).toMatchObject([
      { key: 'role', value: { kind: 'text', value: 'CUSTOMER' } },
      { key: 'includeArchived', value: { kind: 'boolean', value: true } },
    ]);
  }).pipe(Effect.scoped),
);

it.effect('keeps bounded mandatory phrases hard and refuses to assign mixed-owner authority', () =>
  Effect.gen(function* testMandatory() {
    const core = yield* runtime;
    const planning = yield* propose('ACME customers only').pipe(Effect.flatMap(Effect.fromNullishOr));
    const { proposal, requirements } = planning;
    expect(proposal.preferences).toEqual([{ kind: 'text', text: 'ACME' }]);
    expect(proposal.predicates).toMatchObject([
      {
        key: 'role',
        operator: 'eq',
        origin: { kind: 'interpreted', locator: 'role' },
        owner: moduleId,
        value: { kind: 'text', value: 'CUSTOMER' },
      },
    ]);
    yield* validateOntosSearchPlan(core, planning, proposal);
    const weakened = { ...proposal, predicates: [] };
    const changed = { ...weakened, preferences: [{ kind: 'text', text: 'ACME customers only' }] as const };
    expect(yield* Effect.flip(validateOntosSearchPlan(core, planning, weakened))).toMatchObject({
      code: 'requirements-changed',
    });
    expect(yield* Effect.flip(validateOntosSearchPlan(core, planning, changed))).toMatchObject({
      code: 'requirements-changed',
    });
    yield* Effect.forEach(['ontos-search', 'foreign.owner'], (owner) =>
      Effect.gen(function* testAuthority() {
        const predicates = proposal.predicates.map((predicate) => ({ ...predicate, owner }));
        expect(
          yield* Effect.flip(core.validatePlan({ ...proposal, predicates }, { ...requirements, predicates })),
        ).toMatchObject({ code: 'owner-contract' });
      }),
    );
    const foreign = {
      ...parties,
      descriptor: Schema.decodeUnknownSync(OntosSearchDescriptorSchema)({
        ...parties.descriptor,
        owningModuleId: 'foreign.owner',
        requestFilters: ['includeArchived', 'role'],
      }),
    };
    expect(
      yield* Effect.flip(
        proposeOntosSearchPlan(context, { query: 'ACME customers only' }, [
          allowed,
          { outcome: 'ALLOWED', provider: foreign },
        ]),
      ),
    ).toMatchObject({ code: 'owner-read' });
    const includeArchived = yield* propose('ACME include archived');
    expect(includeArchived?.proposal.preferences).toEqual([{ kind: 'text', text: 'ACME' }]);
    expect(includeArchived?.proposal.predicates).toMatchObject([
      { key: 'includeArchived', value: { kind: 'boolean', value: true } },
    ]);
    const embedded = yield* propose('ReadOnly include archived');
    expect(embedded?.proposal.preferences).toEqual([{ kind: 'text', text: 'ReadOnly' }]);
    expect(embedded?.proposal.predicates).toMatchObject([
      { key: 'includeArchived', value: { kind: 'boolean', value: true } },
    ]);
    const archive = yield* propose('ACME exclude archived');
    expect(archive?.proposal.preferences).toEqual([{ kind: 'text', text: 'ACME' }]);
    expect(archive?.proposal.predicates).toMatchObject([
      { key: 'includeArchived', value: { kind: 'boolean', value: false } },
    ]);
    const archiveConflict = yield* Effect.flip(
      proposeOntosSearchPlan(context, { includeArchived: true, query: 'ACME exclude archived' }, [allowed]),
    );
    expect(Schema.is(SearchPlanningClarification)(archiveConflict)).toBe(true);
    expect(Schema.is(SearchPlanningClarification)(yield* Effect.flip(propose('ACME archived only')))).toBe(true);
    yield* Effect.forEach(
      ['ACME include archived only', 'ACME only include archived', 'ACME do not include archived'],
      (query) =>
        Effect.gen(function* testArchiveClarification() {
          const failure = yield* Effect.flip(propose(query));
          expect(Schema.is(SearchPlanningClarification)(failure)).toBe(true);
          expect(failure).toMatchObject({
            questions: [
              { question: 'Specify one supported value for includeArchived.', requirement: 'includeArchived' },
            ],
          });
        }),
    );
    const ordinary = yield* propose('ACME customers');
    expect(ordinary?.proposal.predicates).toEqual([]);
    expect(ordinary?.proposal.preferences).toEqual([{ kind: 'text', text: 'ACME customers' }]);
  }).pipe(Effect.scoped),
);

it.effect('keeps counterparty evidence bound to its own ref without the Party title', () =>
  Effect.gen(function* testEvidence() {
    const partyRef = evidenceRef(parties, '30000000-0000-4000-8000-000000000001');
    const ref = evidenceRef(counterparties, '30000000-0000-4000-8000-000000000002');
    const foreign = Schema.decodeSync(TrustedPrincipalContextSchema)({
      ...principal,
      legalEntityId: '20000000-0000-4000-8000-000000000002',
      tenantId: '10000000-0000-4000-8000-000000000002',
    });
    const row = {
      currentRoles: ['CUSTOMER'],
      kind: 'counterparty',
      legalEntity: {
        legalEntityId: Schema.decodeUnknownSync(LegalEntityIdSchema)(principal.legalEntityId),
        tenantId: Schema.decodeSync(TenantIdSchema)(tenantId),
      },
      party: { archived: false, matchedViaAlias: false, ref: partyRef, title: 'ACME' },
      ref,
      title: 'ACME',
    } as const;
    const source = { locator: 'counterparty', ref, sourceRevision: 'counterparty-revision-3' };
    const partySource = { locator: 'party-name', ref: partyRef, sourceRevision: 'party-revision-5' };
    const map = (result: typeof row, evidence = source) =>
      toOntosSearchEvidence(context.scope, counterparties, result, evidence);
    expect(yield* map(row)).toEqual({ ...source, fields: [] });
    expect(yield* Effect.flip(map(row, partySource))).toMatchObject({ code: 'owner-contract' });
    expect(
      yield* Effect.flip(
        map({
          ...row,
          party: { ...row.party, ref: { ...partyRef, tenantId: Schema.decodeSync(TenantIdSchema)(foreign.tenantId) } },
        }),
      ),
    ).toMatchObject({ code: 'owner-contract' });
    expect(
      yield* Effect.flip(
        map({
          ...row,
          legalEntity: {
            ...row.legalEntity,
            legalEntityId: Schema.decodeUnknownSync(LegalEntityIdSchema)(foreign.legalEntityId),
          },
        }),
      ),
    ).toMatchObject({ code: 'owner-contract' });
    const bareRef = { moduleId: ref.moduleId, resourceId: ref.resourceId, resourceType: ref.resourceType };
    expect(
      yield* Effect.flip(toOntosSearchEvidence(context.scope, counterparties, { ...row, ref: bareRef }, source)),
    ).toMatchObject({ code: 'owner-contract' });
    const generic = { kind: 'resource', ref: bareRef, title: 'ACME' } as const;
    expect((yield* toOntosSearchEvidence(context.scope, counterparties, generic, source)).fields).toEqual([
      { key: 'title', value: 'ACME' },
    ]);
    const foreignRef = { ...ref, tenantId: Schema.decodeSync(TenantIdSchema)(foreign.tenantId) };
    expect(
      yield* Effect.flip(toOntosSearchEvidence(context.scope, counterparties, { ...generic, ref: foreignRef }, source)),
    ).toMatchObject({ code: 'owner-contract' });
    expect(
      yield* Effect.flip(toOntosSearchEvidence(context.scope, counterparties, generic, { ...source, ref: foreignRef })),
    ).toMatchObject({ code: 'owner-contract' });
    const { tenantId: _tenantId, ...barePartyRef } = partyRef;
    expect(
      yield* Effect.flip(
        toOntosSearchEvidence(context.scope, parties, { ...row.party, kind: 'party', ref: barePartyRef }, partySource),
      ),
    ).toMatchObject({ code: 'owner-contract' });
  }),
);
