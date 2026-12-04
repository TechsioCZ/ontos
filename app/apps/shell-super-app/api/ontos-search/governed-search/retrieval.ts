import type { OperationalScope } from '@app/core-runtime';
import { declaredCall, moduleOperation } from '@app/core-runtime/sdk';
import {
  PlanningEvidenceSchema,
  PlanningPredicateIdSchema,
  PlanningPredicateSchema,
  PlanningSortSchema,
} from '@app/core-runtime/search/planning/contract';
import type { PlanningEvidence } from '@app/core-runtime/search/planning/contract';
import { SearchPlanningUnavailable } from '@app/core-runtime/search/planning/errors';
import type { SearchPlanningFailure } from '@app/core-runtime/search/planning/errors';
import { bindPlanningReadCall } from '@app/core-runtime/search/planning/governed-call';
import type { BoundPlanningReadCall } from '@app/core-runtime/search/planning/governed-call';
import { makeSearchPlanningRuntime } from '@app/core-runtime/search/planning/runtime';
import type { RegisteredPlanningRead } from '@app/core-runtime/search/planning/runtime';
import { readRetrievalAuthority } from '@app/core-runtime/search/retrieval/authority';
import {
  defaultOrdinaryPriority,
  RetrievalCandidateSchema,
  RetrievalEvidenceSchema,
  RetrievalGroupSchema,
  RetrievalRequestSchema,
} from '@app/core-runtime/search/retrieval/contracts';
import type { RetrievalBatch } from '@app/core-runtime/search/retrieval/contracts';
import { CoreRetrievalCurrentAuthorityRead } from '@app/core-runtime/search/retrieval/current-authority-read';
import type { CoreRetrievalCurrentAuthorityReadService } from '@app/core-runtime/search/retrieval/current-authority-read';
import { RetrievalBoundaryError } from '@app/core-runtime/search/retrieval/errors';
import { mergeRetrievalCandidates } from '@app/core-runtime/search/retrieval/merge';
import type { MergedRetrievalHit, RankedRetrievalGroup } from '@app/core-runtime/search/retrieval/merge';
import { RetrievalSessionLive } from '@app/core-runtime/search/retrieval/session';
import { Clock, Context, Duration, Effect, Layer, Result, Schema, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { ShellSearchPayloadSchema } from '../../../shared/browser-api.ts';
import type { ShellSearchResult } from '../../../shared/browser-api.ts';
import type { ShellInstalledCatalog } from '../../modules/installed-module-catalog.ts';
import { ShellProviderUnavailableError } from '../provider-contracts.ts';
import type {
  OntosSearchRequest,
  ShellProviderAssertionIssuer,
  ShellSearchProviderHandler,
  ShellSearchProviderRequest,
} from '../provider-contracts.ts';
import {
  compareSearchResults,
  decodeOwnerCandidates,
  decodeProviderResults,
  reportedResultBelongsToProvider,
  resultBelongsToProvider,
} from '../provider-results.ts';
import type { OwnerCandidate } from '../provider-results.ts';
import type { SearchProvider } from '../providers.ts';
import { toOntosSearchEvidence } from './evidence.ts';
import {
  ontosPlanningContext,
  proposeOntosSearchPlan,
  registerOntosSearchProvider,
  validateOntosSearchPlan,
} from './plan.ts';
import type { OntosSearchPlanning } from './plan.ts';

const unavailable = () => new ShellProviderUnavailableError();
const planningUnavailable = (error: SearchPlanningFailure | ShellProviderUnavailableError) =>
  new ShellProviderUnavailableError({ cause: { kind: error._tag } });
const candidates = 'candidates';
const lexical = 'lexical';
const absent = 'unavailable';
const ownerTransportCap = Duration.seconds(30);
export const ontosRetrievalGroup = RetrievalGroupSchema.make('internal-resources');
const ReadRequest = Schema.Struct({
  ...Struct.omit(ShellSearchPayloadSchema.fields, ['compositionRevision']),
  limit: Schema.Int.check(Schema.isGreaterThan(0)),
  predicates: Schema.Array(PlanningPredicateSchema),
  sort: PlanningSortSchema,
});
const ReadResponse = Schema.Struct({
  appliedPredicateIds: Schema.Array(PlanningPredicateIdSchema),
  evidence: Schema.Array(PlanningEvidenceSchema),
  mode: Schema.Literal(candidates),
});

export type GovernedOwnerRequest = ShellSearchProviderRequest &
  typeof ReadRequest.Type & { readonly requestBinding: string };
export interface GovernedOwnerEvidenceRequest {
  readonly evidence: PlanningEvidence;
  readonly purpose: string;
  readonly use: string;
}
export interface GovernedSearchOwnerBinding {
  /** Bind the owner's declared current fieldset check to this provider and exact request. */
  readonly bindEvidence: (
    scope: OperationalScope,
    request: Pick<GovernedOwnerRequest, 'appId' | 'contributionKey' | 'moduleId' | 'requestBinding'>,
  ) => BoundPlanningReadCall<GovernedOwnerEvidenceRequest, { readonly allowed: boolean }>;
  /** Dispatch a bounded read to the installed owner and register its actual response against the binding. */
  readonly read: (request: GovernedOwnerRequest) => Effect.Effect<unknown, ShellProviderUnavailableError>;
  /** Recheck read, predicate and projection authority for the combined batch against the bound owner requests. */
  readonly readCurrentAuthority: CoreRetrievalCurrentAuthorityReadService['readCurrentAuthority'];
}
export interface GovernedSearchGateway extends ShellSearchProviderHandler {
  readonly governed?: GovernedSearchOwnerBinding;
}

export class GovernedSearchRegistry extends Context.Service<GovernedSearchRegistry, GovernedSearchGateway>()(
  '@app/shell-super-app/api/ontos-search/governed-search/retrieval/GovernedSearchRegistry',
) {}

interface GovernedSearchInput extends ShellProviderAssertionIssuer {
  readonly catalog: ShellInstalledCatalog;
  readonly context: OperationalScope;
  readonly providers: readonly SearchProvider[];
  readonly request: OntosSearchRequest;
}

type MappedCandidate = OwnerCandidate & { readonly evidence: PlanningEvidence };
const samePlanningEvidence = Schema.toEquivalence(PlanningEvidenceSchema);
const sameRef = Schema.toEquivalence(RetrievalCandidateSchema.fields.ref);
const sameEvidence = Schema.toEquivalence(RetrievalEvidenceSchema);

const mapCandidate = Effect.fn('OntosSearch.mapCandidate')(function* mapCandidateProof(
  scope: OperationalScope,
  provider: SearchProvider,
  row: OwnerCandidate,
) {
  const { candidate, display, source } = row;
  const evidence = yield* toOntosSearchEvidence(scope, provider, display, source);
  const subject = candidate.coherentSubject;
  const linkedParty =
    display.kind === 'counterparty' &&
    subject.tenantId === display.party.ref.tenantId &&
    subject.moduleId === display.party.ref.moduleId &&
    subject.resourceType === display.party.ref.resourceType &&
    subject.resourceId === display.party.ref.resourceId;
  if (
    candidate.group !== ontosRetrievalGroup ||
    !sameRef(candidate.ref, evidence.ref) ||
    candidate.revision !== evidence.sourceRevision ||
    (!sameRef(subject, evidence.ref) && !linkedParty) ||
    (display.kind === 'counterparty' && display.title !== display.party.title) ||
    candidate.evidence.some(
      (reason) =>
        reason.kind !== lexical ||
        reason.basis.origin !== 'owner-source' ||
        (!sameRef(reason.basis.ref, evidence.ref) && !sameRef(reason.basis.ref, subject)) ||
        (sameRef(reason.basis.ref, evidence.ref) && reason.basis.revision !== evidence.sourceRevision),
    )
  ) {
    return yield* unavailable();
  }
  return { ...row, evidence } satisfies MappedCandidate;
});

type OwnerEvidenceCall = BoundPlanningReadCall<GovernedOwnerEvidenceRequest, { readonly allowed: boolean }>;
type ProviderRead<E extends { readonly _tag: string }> = (
  request: typeof ReadRequest.Type,
) => Effect.Effect<typeof ReadResponse.Type, E>;

/** Register one admitted provider's declared `/search` planning read; both gateway modes share it. */
const registerProviderRead = <E extends { readonly _tag: string }>(
  context: OperationalScope,
  provider: SearchProvider,
  read: ProviderRead<E>,
  evidenceCall: OwnerEvidenceCall,
) =>
  registerOntosSearchProvider(provider, {
    evidenceAllowed: ({ allowed }) => allowed,
    evidenceCall,
    readCall: bindPlanningReadCall({
      declaration: declaredCall(
        moduleOperation({
          kind: 'read',
          path: '/search',
          provider: {
            entrypointKey: provider.contribution.entrypoint.entrypointKey,
            moduleId: provider.moduleId,
            schemaVersion: '1',
          },
          request: ReadRequest,
          response: ReadResponse,
        }),
        'ontos-search',
      ),
      invoke: (request) =>
        read(request).pipe(
          Effect.match({
            onFailure: (error) => ({ _tag: 'Unavailable', reason: error._tag, retryable: false }) as const,
            onSuccess: (value) => ({ _tag: 'Ok', value }) as const,
          }),
        ),
      scope: context,
    }),
    toEvidenceRequest: ({ context: planningContext, evidence, use }) => ({
      evidence,
      purpose: planningContext.purpose,
      use: use.kind,
    }),
    toReadRequest: ({ limit, predicates, preferences, sort }): typeof ReadRequest.Type => {
      const archive = predicates.find(({ key }) => key === 'includeArchived')?.value;
      const partyRole = predicates.find(({ key }) => key === 'role')?.value;
      const base = { limit, predicates, query: preferences.map(({ text }) => text).join(' '), sort };
      const archived = archive?.kind === 'boolean' ? { ...base, includeArchived: archive.value } : base;
      return partyRole?.kind === 'text' && (partyRole.value === 'CUSTOMER' || partyRole.value === 'SUPPLIER')
        ? { ...archived, role: partyRole.value }
        : archived;
    },
    toReadResult: (response) => response,
  });

const approvedRelease = ({ catalog }: GovernedSearchInput, { appId, moduleId }: SearchProvider) => {
  const release = catalog.composition.modules.find((entry) => entry.moduleId === moduleId);
  return release === undefined || release.deployment.appId !== appId ? undefined : release;
};

const bindProvider = (
  input: GovernedSearchInput,
  owner: GovernedSearchOwnerBinding,
  provider: SearchProvider,
  requestBinding: string,
) => {
  const { catalog, context, issueAssertion } = input;
  const { appId, contribution, descriptor, moduleId } = provider;
  const compositionRevision = catalog.composition.revision;
  let mapped: readonly MappedCandidate[] = [];
  const evidenceCall = owner.bindEvidence(context, {
    appId,
    contributionKey: contribution.contributionKey,
    moduleId,
    requestBinding,
  });
  const read = Effect.fn('OntosSearch.readProvider')(function* readAdmittedProvider(request: typeof ReadRequest.Type) {
    const release = approvedRelease(input, provider);
    if (evidenceCall?.scope !== context || release === undefined) {
      return yield* unavailable();
    }
    const authorization = yield* issueAssertion({ appId, compositionRevision, context });
    const bound = {
      ...request,
      appId,
      authorization,
      catalog,
      compositionRevision,
      contributionKey: contribution.contributionKey,
      correlationId: context.correlationId,
      moduleId,
      release,
      requestBinding,
      resourceType: descriptor.resourceType,
      searchKey: contribution.searchKey,
    };
    const decoded = yield* owner.read(bound).pipe(
      Effect.timeoutOrElse({ duration: ownerTransportCap, orElse: () => Effect.fail(unavailable()) }),
      Effect.flatMap((response) =>
        decodeOwnerCandidates(response).pipe(
          Effect.mapError((error) => new ShellProviderUnavailableError({ cause: { kind: error._tag } })),
        ),
      ),
    );
    if (decoded.candidates.length > request.limit) {
      return yield* unavailable();
    }
    const eligible = decoded.candidates.filter(({ display }) => resultBelongsToProvider(context, provider, display));
    if (eligible.length === 0 && decoded.candidates.length !== 0) {
      return yield* unavailable();
    }
    mapped = yield* Effect.forEach(eligible, (row) => mapCandidate(context, provider, row), { concurrency: 1 });
    return {
      appliedPredicateIds: decoded.appliedPredicateIds,
      evidence: mapped.map(({ evidence }) => evidence),
      mode: candidates,
    } as const;
  });

  const registered = registerProviderRead(context, provider, read, {
    ...evidenceCall,
    invoke: (request: GovernedOwnerEvidenceRequest) =>
      evidenceCall.invoke(request).pipe(
        Effect.timeoutOrElse({
          duration: ownerTransportCap,
          orElse: () => Effect.fail(new SearchPlanningUnavailable({ code: 'owner-read', retryable: true })),
        }),
      ),
  });
  return {
    approved: (proof: readonly PlanningEvidence[]) =>
      mapped.filter(({ evidence }) => proof.some((value) => samePlanningEvidence(evidence, value))),
    registered,
  };
};

const EvidenceRequest = Schema.Struct({ evidence: PlanningEvidenceSchema, purpose: Schema.String, use: Schema.String });
const EvidenceResponse = Schema.Struct({ allowed: Schema.Boolean });

/**
 * An owner-reported provider: the gateway's bare rows are released as the owner reported them. Its read
 * releases no planning evidence, so its evidence check is never reached and answers unavailable.
 */
const bindReportedProvider = (
  input: GovernedSearchInput,
  gateway: ShellSearchProviderHandler,
  provider: SearchProvider,
) => {
  const { catalog, context, issueAssertion } = input;
  const { appId, contribution, descriptor, moduleId } = provider;
  const compositionRevision = catalog.composition.revision;
  let rows: readonly ShellSearchResult[] = [];
  const read = Effect.fn('OntosSearch.readReportedProvider')(function* readReportedProvider(
    request: typeof ReadRequest.Type,
  ) {
    const release = approvedRelease(input, provider);
    if (release === undefined) {
      return yield* unavailable();
    }
    const authorization = yield* issueAssertion({ appId, compositionRevision, context });
    const archived = request.includeArchived === undefined ? {} : { includeArchived: request.includeArchived };
    const filters = request.role === undefined ? archived : { ...archived, role: request.role };
    const response = yield* gateway
      .search({
        ...filters,
        appId,
        authorization,
        catalog,
        compositionRevision,
        contributionKey: contribution.contributionKey,
        correlationId: context.correlationId,
        moduleId,
        query: request.query,
        release,
        resourceType: descriptor.resourceType,
        searchKey: contribution.searchKey,
      })
      .pipe(Effect.timeoutOrElse({ duration: ownerTransportCap, orElse: () => Effect.fail(unavailable()) }));
    const decoded = yield* decodeProviderResults(response);
    if (decoded.length > request.limit) {
      return yield* unavailable();
    }
    // O25: the owner filters its own rows; a row outside this provider's surface or Tenant is dropped.
    rows = decoded.filter((row) => reportedResultBelongsToProvider(context, provider, row));
    return {
      appliedPredicateIds: request.predicates.flatMap(({ id, key }) =>
        descriptor.requestFilters?.some((filter) => filter === key) === true ? [id] : [],
      ),
      evidence: [],
      mode: candidates,
    } as const;
  });
  const registered = registerProviderRead(
    context,
    provider,
    read,
    bindPlanningReadCall({
      declaration: declaredCall(
        moduleOperation({
          kind: 'read',
          path: '/search/evidence',
          provider: { entrypointKey: contribution.entrypoint.entrypointKey, moduleId, schemaVersion: '1' },
          request: EvidenceRequest,
          response: EvidenceResponse,
        }),
        'ontos-search',
      ),
      invoke: () =>
        Effect.succeed({ _tag: 'Unavailable', reason: 'ShellProviderUnavailableError', retryable: false } as const),
      scope: context,
    }),
  );
  return { registered, released: () => rows };
};

const withinDeadline = Effect.fn('OntosSearch.withinDeadline')(function* deadlineBoundWork<A, E, R>(
  deadline: bigint,
  work: Effect.Effect<A, E, R>,
) {
  const remaining = deadline - (yield* Clock.monotonicTimeNanos);
  if (remaining <= 0n) {
    return yield* unavailable();
  }
  const value = yield* work.pipe(
    Effect.timeoutOrElse({ duration: Duration.nanos(remaining), orElse: () => Effect.fail(unavailable()) }),
  );
  return (yield* Clock.monotonicTimeNanos) < deadline ? value : yield* unavailable();
});

/** Validate the plan once, receipt each step and execute every receipt under the one dispatch deadline. */
const executePlannedSteps = Effect.fn('OntosSearch.executePlannedSteps')(function* executePlannedSteps(
  planning: OntosSearchPlanning,
  registrations: readonly RegisteredPlanningRead[],
) {
  const runtime = yield* makeSearchPlanningRuntime(registrations);
  const { proposal, requirements } = planning;
  const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(proposal.budget.durationMs) * 1_000_000n;
  // Leave a bounded window for one combined current authority read after the last receipt.
  const dispatchDeadline = deadline - 1_000_000_000n;
  yield* validateOntosSearchPlan(runtime, planning, proposal);
  const total = proposal.steps.reduce((sum, step) => sum + 1 + 2 * step.limit, 0);
  if (total + 1 > proposal.budget.subqueries) {
    return yield* unavailable();
  }
  const receipts = yield* Effect.forEach(
    proposal.steps,
    (step) => {
      const subqueries = 1 + 2 * step.limit;
      return runtime.validatePlan(
        {
          ...proposal,
          budget: { ...proposal.budget, candidates: step.limit, costUnits: 1, steps: 1, subqueries },
          steps: [step],
        },
        { ...requirements, requiredOperations: [step.operation] },
      );
    },
    { concurrency: 1 },
  );
  const outcomes = yield* Effect.forEach(
    receipts,
    (receipt) => withinDeadline(dispatchDeadline, runtime.executePlan(receipt)).pipe(Effect.result),
    { concurrency: 32 },
  );
  return { deadline, outcomes };
});

const reportedKey = (scope: OperationalScope, { ref }: ShellSearchResult) =>
  `${ref.tenantId ?? scope.tenantId}:${ref.moduleId}:${ref.resourceType}:${ref.resourceId}`;

const runReportedSearch = Effect.fn('OntosSearch.runReported')(function* runReportedSearch(
  input: GovernedSearchInput,
  planning: OntosSearchPlanning,
  gateway: ShellSearchProviderHandler,
) {
  const bindings = planning.providers.map((provider) => bindReportedProvider(input, gateway, provider));
  const { outcomes } = yield* executePlannedSteps(
    planning,
    bindings.map(({ registered }) => registered),
  );
  const successes = outcomes.flatMap((outcome, index) => {
    const binding = bindings[index];
    return Result.isSuccess(outcome) && binding !== undefined ? [binding.released()] : [];
  });
  if (successes.length === 0) {
    return yield* unavailable();
  }
  const rows = successes.flat();
  const keys = rows.map((row) => reportedKey(input.context, row));
  return {
    groups: [],
    readiness: { lexical: absent, semantic: absent, visual: absent },
    response: {
      partial: successes.length < outcomes.length,
      results: rows.filter((_row, index) => keys.indexOf(keys[index] ?? '') === index).toSorted(compareSearchResults),
    },
  } as const;
});

const rowMatchesHit = (hit: MergedRetrievalHit, { candidate }: MappedCandidate): boolean =>
  sameRef(hit.ref, candidate.ref) &&
  hit.revision === candidate.revision &&
  hit.paths.some(
    (path) =>
      sameRef(path.coherentSubject, candidate.coherentSubject) &&
      path.evidence.some((grant) => candidate.evidence.some((reason) => sameEvidence(grant, reason))),
  );

const displayForHit = (hit: MergedRetrievalHit, rows: readonly MappedCandidate[]) => {
  const authorized = rows.filter((row) => rowMatchesHit(hit, row));
  const selected = authorized.find(({ display }) => display.title === undefined) ?? authorized[0];
  return selected === undefined ? [] : [selected.display];
};

const projectVerified = (groups: readonly RankedRetrievalGroup[], rows: readonly MappedCandidate[]) =>
  groups.flatMap(({ hits }) => hits.flatMap((hit) => displayForHit(hit, rows))).toSorted(compareSearchResults);

const runVerifiedSearch = Effect.fn('OntosSearch.runVerified')(function* runVerifiedSearch(
  input: GovernedSearchInput,
  planning: OntosSearchPlanning,
  owner: GovernedSearchOwnerBinding,
) {
  const context = ontosPlanningContext(input.context);
  const releaseServices = yield* Layer.build(
    Layer.mergeAll(
      RetrievalSessionLive,
      SecureRandom.layerWebCrypto,
      Layer.succeed(CoreRetrievalCurrentAuthorityRead, {
        readCurrentAuthority: (scope, read) =>
          owner.readCurrentAuthority(scope, read).pipe(
            Effect.timeoutOrElse({
              duration: ownerTransportCap,
              orElse: () => Effect.fail({ kind: absent } as const),
            }),
          ),
      }),
    ),
  );
  const requestBinding = yield* Context.get(releaseServices, SecureRandom.SecureRandom).uuidV4();
  const bindings = planning.providers.map((provider) => bindProvider(input, owner, provider, requestBinding));
  const { deadline, outcomes } = yield* executePlannedSteps(
    planning,
    bindings.map(({ registered }) => registered),
  );
  const { proposal } = planning;
  const successes = outcomes.flatMap((outcome, index) => {
    const binding = bindings[index];
    const step = Result.isSuccess(outcome) ? outcome.success.steps[0] : undefined;
    return step === undefined || binding === undefined ? [] : [binding.approved(step.result.evidence)];
  });
  if (successes.length === 0) {
    return yield* unavailable();
  }
  const hardPredicates = yield* Effect.forEach(
    proposal.predicates,
    ({ id, key, operator, owner: ownerModuleId, value }) =>
      value.kind === 'boolean' || value.kind === 'text'
        ? Effect.succeed({
            id,
            kind: 'owner-rule',
            ownerModuleId,
            rule: `${key}:${operator}:${value.kind}:${value.value}`,
            ruleRevision: '1',
          })
        : Effect.fail(unavailable()),
    { concurrency: 1 },
  );
  const request = yield* Schema.decodeUnknownEffect(RetrievalRequestSchema)({
    consumer: context.consumer,
    groups: [ontosRetrievalGroup],
    hardPredicates,
    mode: 'RANK_ONLY',
    paths: [lexical],
    requestBinding,
    requiredTextSlots: [],
    tenantId: input.context.tenantId,
  }).pipe(Effect.mapError((error) => new ShellProviderUnavailableError({ cause: { kind: error._tag } })));
  const batches: readonly RetrievalBatch[] = successes.map((rows) => ({
    candidates: rows.map(({ candidate }) => candidate),
    coverage: { kind: 'limited-candidates' },
    requestBinding,
  }));
  const merged = yield* withinDeadline(
    deadline,
    Effect.gen(function* releaseVerified() {
      const authority = yield* readRetrievalAuthority(input.context, { batches, request });
      return yield* mergeRetrievalCandidates({
        authority,
        batches,
        policies: [{ group: ontosRetrievalGroup, ordinaryPriority: defaultOrdinaryPriority }],
        request,
      });
    }).pipe(
      Effect.provideContext(releaseServices),
      Effect.mapError(
        (error) =>
          new ShellProviderUnavailableError({
            cause: { kind: Schema.is(RetrievalBoundaryError)(error) ? error._tag : error.kind },
          }),
      ),
    ),
  );
  if (merged.kind !== 'ready') {
    return yield* unavailable();
  }
  const verified = successes.filter((rows) => rows.length === 0 || projectVerified(merged.groups, rows).length > 0);
  if (verified.length === 0) {
    return yield* unavailable();
  }
  return {
    groups: merged.groups,
    readiness: { lexical: 'ready', semantic: absent, visual: absent },
    response: {
      partial: verified.length < outcomes.length,
      results: projectVerified(merged.groups, successes.flat()),
    },
  } as const;
});

/**
 * Run the validated plan through the provider gateway. A gateway with a governed owner binding releases
 * only Core-verified, merged evidence (lexical ready); one without releases its owners' reported rows
 * (lexical unavailable). The mode is chosen per gateway, never mixed in one response.
 */
export const runOntosGovernedSearch = Effect.fn('OntosSearch.runGoverned')(
  function* runGovernedSearch(input: GovernedSearchInput) {
    const planning = yield* proposeOntosSearchPlan(
      ontosPlanningContext(input.context),
      input.request,
      input.providers.map((provider) => ({ outcome: 'ALLOWED', provider })),
    );
    if (planning === null) {
      return {
        groups: [],
        readiness: { lexical: absent, semantic: absent, visual: absent },
        response: { partial: false, results: [] },
      } as const;
    }
    const gateway = yield* GovernedSearchRegistry;
    return gateway.governed === undefined
      ? yield* runReportedSearch(input, planning, gateway)
      : yield* runVerifiedSearch(input, planning, gateway.governed);
  },
  Effect.scoped,
  Effect.mapError(planningUnavailable),
);
