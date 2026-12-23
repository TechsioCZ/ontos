import { Clock, Duration, Effect, Fiber, Match, Predicate, Ref, Schema, Scope } from 'effect';

import {
  PlanningBudgetSchema,
  PlanningEvidenceSchema,
  PlanningModeSchema,
  PlanningPredicateIdSchema,
  PlanningPredicateSchema,
  PlanningPreferenceSchema,
  PlanningReadModeSchema,
  PlanningSortSchema,
  UntrustedSearchPlanSchema,
} from './contract.ts';
import type {
  PlanningBudget,
  PlanningContext,
  PlanningEvidence,
  PlanningMode,
  PlanningPredicate,
  PlanningReadMode,
  PlanningRequest,
  PlanningStep,
  UntrustedSearchPlan,
} from './contract.ts';
import {
  SearchPlanningBudgetExceeded,
  SearchPlanningClarification,
  SearchPlanningDenied,
  SearchPlanningInvalid,
  SearchPlanningUnsupported,
  planningSchemaFailure,
} from './errors.ts';
import type {
  SearchPlanningFailure,
  SearchPlanningInvalidError,
  SearchPlanningClarificationError,
  SearchPlanningUnsupportedError,
  SearchPlanningBudgetExceededError,
} from './errors.ts';
import type { BoundPlanningReadCall } from './governed-call.ts';

const invalid = (code: SearchPlanningInvalidError['code']) => new SearchPlanningInvalid({ code });
const invalidReceipt = () => invalid('invalid-receipt');
const schemaInvalid = () => invalid('schema');
const contextOverride = () => invalid('context-override');
const ownerInvalid = () => invalid('owner-contract');
const ownerSchemaFailure = ({ cause }: SearchPlanningInvalidError) =>
  cause === undefined ? ownerInvalid() : new SearchPlanningInvalid({ cause, code: 'owner-contract' });
const reservationExceeded = () => new SearchPlanningBudgetExceeded({ code: 'reservation' });
const resultUse = { kind: 'result' } satisfies PlanningEvidenceUse;
const modelUse = { kind: 'model-input' } satisfies PlanningEvidenceUse;
const samePredicate = Schema.toEquivalence(PlanningPredicateSchema);
type PredicateRecord =
  | PlanningPredicate
  | PlanningPredicate['origin']
  | PlanningPredicate['value']
  | Extract<PlanningPredicate['value'], { kind: 'reference' }>['ref'];
// A schema declaration can construct a class even on its type side. Only plain data with the
// exact fields of the frozen Core predicate establishes that the original is also a valid P.
const samePredicateFields = (original: PredicateRecord, decoded: PredicateRecord): boolean => {
  const fields = Object.keys(original);
  return (
    Predicate.isObjectOrArray(decoded) &&
    Object.getPrototypeOf(decoded) === Object.prototype &&
    Reflect.ownKeys(decoded).length === fields.length &&
    fields.every((key) => {
      const field = Object.getOwnPropertyDescriptor(decoded, key);
      return field?.enumerable === true && 'value' in field;
    })
  );
};
const samePredicateData = (original: PlanningPredicate, decoded: PlanningPredicate): boolean =>
  samePredicateFields(original, decoded) &&
  samePredicateFields(original.origin, decoded.origin) &&
  samePredicateFields(original.value, decoded.value) &&
  (original.value.kind !== 'reference' ||
    (decoded.value.kind === 'reference' && samePredicateFields(original.value.ref, decoded.value.ref))) &&
  samePredicate(original, decoded);
const samePreferences = Schema.toEquivalence(Schema.Array(PlanningPreferenceSchema));
const sameSort = Schema.toEquivalence(PlanningSortSchema);
const sameKeys = (left: readonly string[], right: readonly string[]) => {
  const expected = new Set(right);
  return left.length === right.length && new Set(left).size === left.length && left.every((key) => expected.has(key));
};
const withinDeadline = <A, E>(effect: Effect.Effect<A, E>, duration: Duration.Input) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration,
      orElse: () => Effect.fail(new SearchPlanningBudgetExceeded({ code: 'deadline' })),
    }),
  );
const withinExecutionDeadline = Effect.fn('SearchPlanning.executionDeadline')(function* enforceExecutionDeadline<A, E>(
  effect: Effect.Effect<A, E>,
  deadlineNanos: bigint,
) {
  const remaining = deadlineNanos - (yield* Clock.monotonicTimeNanos);
  if (remaining <= 0n) {
    return yield* new SearchPlanningBudgetExceeded({ code: 'deadline' });
  }
  const value = yield* withinDeadline(effect, Duration.nanos(remaining));
  if ((yield* Clock.monotonicTimeNanos) >= deadlineNanos) {
    return yield* new SearchPlanningBudgetExceeded({ code: 'deadline' });
  }
  return value;
});
const decode = Effect.fn('SearchPlanning.decode')(function* decodePlanningBoundary<A, Input>(
  schema: Schema.Codec<A, unknown>,
  input: Input,
): Effect.fn.Return<A, SearchPlanningInvalidError> {
  return yield* Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' })(input).pipe(
    Effect.mapError(planningSchemaFailure),
  );
});

/** Freeze validated data before sharing it across read and publication boundaries. */
const freezeData = <A>(value: A): void => {
  if (Predicate.isObjectOrArray(value)) {
    for (const child of Object.values(value)) {
      freezeData(child);
    }
    Object.freeze(value);
  }
};
const reservedContextKeys = new Set([
  'context',
  'scope',
  'tenant',
  'tenantId',
  'tenant_id',
  'legalEntity',
  'legalEntityId',
  'legal_entity_id',
  'principal',
  'principalId',
  'consumer',
  'consumerScope',
  'purpose',
]);
const primitiveArgument = Schema.Union([
  Schema.Null,
  Schema.Boolean,
  Schema.Finite,
  Schema.String.check(Schema.isMaxLength(16_000)),
]);
const arrayArgument = Schema.Array(Schema.Unknown).check(Schema.isMaxLength(128));
const recordArgument = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((record) => Object.keys(record).length <= 64 || 'argument object is too large'),
);
interface EnvelopeNode {
  readonly depth: number;
  readonly value: typeof Schema.Unknown.Type;
}
interface EnvelopeState {
  readonly pending: readonly EnvelopeNode[];
  readonly visited: number;
}
const advanceEnvelope = Effect.fn('SearchPlanning.argumentNode')(function* advancePlanningEnvelope(
  state: EnvelopeState,
): Effect.fn.Return<EnvelopeState, SearchPlanningInvalidError> {
  const [node, ...pending] = state.pending;
  if (node === undefined || state.visited >= 1024 || node.depth > 16) {
    return yield* schemaInvalid();
  }
  let children: readonly (typeof Schema.Unknown.Type)[] = [];
  if (!Schema.is(primitiveArgument)(node.value)) {
    if (Schema.is(arrayArgument)(node.value)) {
      children = node.value;
    } else {
      const record = yield* decode(recordArgument, node.value);
      const prototype: unknown = Object.getPrototypeOf(node.value);
      if (
        (prototype !== Object.prototype && prototype !== null) ||
        Object.keys(record).some((key) => reservedContextKeys.has(key))
      ) {
        return yield* contextOverride();
      }
      children = Object.values(record);
    }
  }
  return {
    pending: [...pending, ...children.map((value) => ({ depth: node.depth + 1, value }))],
    visited: state.visited + 1,
  };
});
const scanEnvelope: (state: EnvelopeState) => Effect.Effect<void, SearchPlanningInvalidError> = Effect.fn(
  'SearchPlanning.scanArguments',
)(function* scanPlanningArguments(state: EnvelopeState): Effect.fn.Return<void, SearchPlanningInvalidError> {
  if (state.pending.length === 0) {
    return yield* Effect.void;
  }
  const next = yield* advanceEnvelope(state);
  return yield* Effect.suspend(() => scanEnvelope(next));
});
const validateArgumentEnvelope = Effect.fn('SearchPlanning.arguments')(function* validatePlanningArguments(
  step: PlanningStep,
) {
  const initial: EnvelopeState = { pending: [{ depth: 0, value: step.arguments }], visited: 0 };
  return yield* scanEnvelope(initial);
});

export type PlanningEvidenceUse =
  | { readonly kind: 'result' }
  | { readonly kind: 'model-input' }
  | { readonly kind: 'owner-read'; readonly operation: string };
export interface PlanningReadResult {
  readonly appliedPredicateIds: readonly PlanningPredicate['id'][];
  readonly evidence: readonly PlanningEvidence[];
  readonly mode: PlanningReadMode;
}
interface ReadInput<A, P> {
  readonly arguments: A;
  readonly context: PlanningContext;
  readonly limit: number;
  readonly mode: PlanningMode;
  readonly predicates: readonly P[];
  readonly preferences: UntrustedSearchPlan['preferences'];
  readonly sort: UntrustedSearchPlan['sort'];
}
/**
 * Every evidence item of one owner read's output, authorized together for one use: the owner answers the
 * whole set in one governed call, and the set is allowed only when every item in it is.
 */
interface EvidenceAuthorizationInput {
  readonly context: PlanningContext;
  readonly evidence: readonly PlanningEvidence[];
  readonly use: PlanningEvidenceUse;
}
interface PlanningReadCost {
  readonly costUnits: number;
  readonly subqueries: number;
  readonly traversals: number;
}
/**
 * Pure owner-contract mappings around direct declared Core calls; no owner executor or grants.
 * The owner applies Current row/field restrictions before matching, ranking and counts, honors
 * every hard predicate, and certifies its applied IDs. evidenceCall decides the exact fieldset,
 * scope and purpose (including model use) for the whole evidence set of one read output and one use in
 * one call, and evidenceAllowed is true only when the owner allowed every item of that set; these
 * adapters cannot create grants or owner facts.
 */
export interface PlanningReadDefinition<A, P extends PlanningPredicate, RQ, RS, AQ, AS> {
  readonly argumentsSchema: Schema.Codec<A, unknown>;
  readonly consumers: readonly PlanningContext['consumer'][];
  readonly cost: PlanningReadCost;
  readonly evidenceAllowed: (response: AS) => boolean;
  readonly evidenceCall: BoundPlanningReadCall<AQ, AS>;
  readonly fields: readonly string[];
  readonly modes: readonly PlanningReadMode[];
  readonly operation: string;
  readonly predicateSchema: Schema.Codec<P, unknown>;
  readonly purposes: readonly string[];
  readonly readCall: BoundPlanningReadCall<RQ, RS>;
  readonly sortKeys: readonly string[];
  readonly sources: readonly { readonly moduleId: string; readonly resourceType: string }[];
  readonly toEvidenceRequest: (input: EvidenceAuthorizationInput) => AQ;
  readonly toReadRequest: (input: ReadInput<A, P> & { readonly dependencies: readonly PlanningEvidence[] }) => RQ;
  readonly toReadResult: (response: RS) => PlanningReadResult;
  /** Local checks only. Owner facts/identity resolution run through the declared governed read. */
  readonly validate: (
    input: ReadInput<A, P>,
  ) => Effect.Effect<
    void,
    SearchPlanningInvalidError | SearchPlanningClarificationError | SearchPlanningUnsupportedError
  >;
}
type SpendCalls = (count: number) => Effect.Effect<void, SearchPlanningBudgetExceededError>;
interface PreparedRead {
  /**
   * Returns an UNRELEASED owner output, checked only against the owner contract (limit, mode, applied
   * predicate ids, tenant, sources, fields). It is for the planning runtime: evidence is released only by
   * `SearchPlanningRuntime.executePlan` (result use) and `prepareModelInput` (model-input use).
   */
  readonly run: (
    dependencies: readonly PlanningEvidence[],
    spend: SpendCalls,
  ) => Effect.Effect<PlanningReadResult, SearchPlanningFailure>;
  readonly step: PlanningStep;
}
type AuthorizeEvidence = (
  input: EvidenceAuthorizationInput,
  spend: SpendCalls,
) => Effect.Effect<void, SearchPlanningFailure>;
export interface RegisteredPlanningRead {
  readonly authorizeEvidence: AuthorizeEvidence;
  readonly cost: PlanningReadCost;
  readonly operation: string;
  /**
   * Prepares the read; its `run` returns an UNRELEASED owner output, checked only against the owner
   * contract (limit, mode, applied predicate ids, tenant, sources, fields). Evidence is released only by
   * `SearchPlanningRuntime.executePlan` (result use) and `prepareModelInput` (model-input use).
   */
  readonly prepare: (input: {
    readonly context: PlanningContext;
    readonly plan: UntrustedSearchPlan;
    readonly step: PlanningStep;
  }) => Effect.Effect<PreparedRead, SearchPlanningFailure>;
}
const ReadResultSchema = Schema.Struct({
  appliedPredicateIds: Schema.Array(PlanningPredicateIdSchema).check(Schema.isMaxLength(64)),
  evidence: Schema.Array(PlanningEvidenceSchema).check(Schema.isMaxLength(10_000)),
  mode: PlanningReadModeSchema,
});
interface EvidenceContract {
  readonly fields: ReadonlySet<string>;
  readonly sources: ReadonlySet<string>;
}
const sourceKey = (moduleId: string, resourceType: string) => `${moduleId}\u0000${resourceType}`;
const evidenceMatches = (evidence: PlanningEvidence, context: PlanningContext, contract: EvidenceContract) =>
  evidence.ref.tenantId === context.scope.tenantId &&
  contract.sources.has(sourceKey(evidence.ref.moduleId, evidence.ref.resourceType)) &&
  new Set(evidence.fields.map((field) => field.key)).size === evidence.fields.length &&
  evidence.fields.every((field) => contract.fields.has(field.key));

interface RegisteredReadExecution<A, P extends PlanningPredicate, RQ, RS, AQ, AS> {
  readonly contract: EvidenceContract;
  readonly definition: PlanningReadDefinition<A, P, RQ, RS, AQ, AS>;
  readonly dependencies: readonly PlanningEvidence[];
  readonly input: ReadInput<A, P>;
  readonly spend: SpendCalls;
  readonly step: PlanningStep;
}
const runRegisteredRead = Effect.fn('SearchPlanning.ownerRead')(function* runPlanningOwnerRead<
  A,
  P extends PlanningPredicate,
  RQ,
  RS,
  AQ,
  AS,
>(
  execution: RegisteredReadExecution<A, P, RQ, RS, AQ, AS>,
): Effect.fn.Return<PlanningReadResult, SearchPlanningFailure> {
  const { contract, definition, dependencies, input, spend, step } = execution;
  yield* definition.validate(input);
  yield* spend(definition.cost.subqueries);
  const response = yield* definition.readCall.invoke(definition.toReadRequest({ ...input, dependencies }));
  const result = yield* decode(ReadResultSchema, definition.toReadResult(response));
  freezeData(result);
  if (result.evidence.length > step.limit) {
    return yield* new SearchPlanningBudgetExceeded({ code: 'owner-result-limit' });
  }
  if (
    result.mode !== input.mode ||
    !sameKeys(
      result.appliedPredicateIds,
      input.predicates.map(({ id }) => id),
    )
  ) {
    return yield* ownerInvalid();
  }
  // Only the owner contract here: the result use is authorized once, for every output together, at the
  // release boundary (`executePrepared`), after the last owner read; a dependent read authorizes its own
  // use of this output before it receives it (`dependenciesFor`).
  if (!result.evidence.every((evidence) => evidenceMatches(evidence, input.context, contract))) {
    return yield* ownerInvalid();
  }
  return result;
});

export const makePlanningRead = <A, P extends PlanningPredicate, RQ, RS, AQ, AS>(
  source: PlanningReadDefinition<A, P, RQ, RS, AQ, AS>,
): RegisteredPlanningRead => {
  const definition = Object.freeze({ ...source, cost: Object.freeze({ ...source.cost }) });
  const ownerType = Schema.toType(definition.predicateSchema);
  const consumers = new Set(definition.consumers);
  const purposes = new Set(definition.purposes);
  const modes: ReadonlySet<PlanningMode> = new Set(definition.modes);
  const sortKeys = new Set(definition.sortKeys);
  const contract: EvidenceContract = {
    fields: new Set(definition.fields),
    sources: new Set(definition.sources.map(({ moduleId, resourceType }) => sourceKey(moduleId, resourceType))),
  };
  const authorizeEvidence = Effect.fn('SearchPlanning.authorizeEvidence')(function* authorizePlanningEvidence(
    input: EvidenceAuthorizationInput,
    spend: SpendCalls,
  ) {
    if (input.evidence.length === 0) {
      return yield* Effect.void;
    }
    if (input.context.scope !== definition.evidenceCall.scope) {
      return yield* contextOverride();
    }
    yield* spend(1);
    const response = yield* definition.evidenceCall.invoke(definition.toEvidenceRequest(input));
    if (!definition.evidenceAllowed(response)) {
      return yield* new SearchPlanningDenied({ code: 'current-access-denied' });
    }
    return yield* Effect.void;
  });
  const prepare = Effect.fn('SearchPlanning.prepareRead')(function* preparePlanningRead({
    context,
    plan,
    step,
  }: Parameters<RegisteredPlanningRead['prepare']>[0]): Effect.fn.Return<PreparedRead, SearchPlanningFailure> {
    if (context.scope !== definition.readCall.scope || context.scope !== definition.evidenceCall.scope) {
      return yield* contextOverride();
    }
    if (
      !consumers.has(context.consumer) ||
      !purposes.has(context.purpose) ||
      !modes.has(plan.mode) ||
      !sortKeys.has(plan.sort.key)
    ) {
      return yield* new SearchPlanningUnsupported({ code: 'capability' });
    }
    const args = yield* decode(definition.argumentsSchema, step.arguments);
    // Validate one at a time and retain no decoder storage: a later decode may reuse it.
    const { predicates } = plan;
    const checked = yield* Effect.forEach(
      predicates,
      Effect.fnUntraced(function* checkPredicate(predicate: PlanningPredicate) {
        const decoded = yield* decode(definition.predicateSchema, predicate);
        if (!samePredicateData(predicate, decoded)) {
          return yield* ownerInvalid();
        }
        const typed = yield* decode(ownerType, predicate).pipe(Effect.mapError(ownerSchemaFailure));
        return samePredicateData(predicate, typed);
      }),
      { concurrency: 1 },
    );
    if (predicates.length !== checked.length || !predicates.every((_, index): _ is P => checked[index] === true)) {
      return yield* ownerInvalid();
    }
    freezeData(args);
    const input = Object.freeze({
      arguments: args,
      context,
      limit: step.limit,
      mode: plan.mode,
      predicates,
      preferences: plan.preferences,
      sort: plan.sort,
    });
    yield* definition.validate(input);
    const run = Effect.fn('SearchPlanning.runRead')(function* runPreparedPlanningRead(
      dependencies: readonly PlanningEvidence[],
      spend: SpendCalls,
    ) {
      return yield* runRegisteredRead({
        contract,
        definition,
        dependencies,
        input,
        spend,
        step,
      });
    });
    return { run, step };
  });
  return Object.freeze({ authorizeEvidence, cost: definition.cost, operation: definition.operation, prepare });
};

interface PreparedStep {
  readonly prepared: PreparedRead;
  readonly read: RegisteredPlanningRead;
}
interface PreparedPlan {
  readonly context: PlanningContext;
  readonly plan: UntrustedSearchPlan;
  readonly steps: readonly PreparedStep[];
}
interface ExecutedStep {
  readonly id: PlanningStep['id'];
  readonly read: RegisteredPlanningRead;
  readonly result: PlanningReadResult;
}
interface ExecutionState {
  readonly deadlineNanos: bigint;
  readonly preparedPlan: PreparedPlan;
  readonly spend: SpendCalls;
  readonly steps: readonly ExecutedStep[];
}
const validatedPlan = Symbol('ValidatedSearchPlan');
const executionState = Symbol('SearchPlanExecution');
export interface ValidatedSearchPlan {
  readonly [validatedPlan]: true;
}
export interface SearchPlanExecution {
  readonly [executionState]: true;
  readonly kind: 'read-results';
  readonly mode: PlanningReadMode;
  /** Step outcomes are not a fused, globally ordered or complete set. */
  readonly steps: readonly { readonly id: PlanningStep['id']; readonly result: PlanningReadResult }[];
}
export interface PlanningModelSource {
  readonly evidence: PlanningEvidence;
  readonly kind: 'untrusted-source-data';
}
const RequirementSnapshotSchema = Schema.Struct({
  ambiguities: Schema.Array(Schema.Struct({ question: Schema.String, requirement: Schema.String })).check(
    Schema.isMaxLength(64),
  ),
  limits: PlanningBudgetSchema,
  mode: PlanningModeSchema,
  predicates: Schema.Array(PlanningPredicateSchema).check(Schema.isMaxLength(64)),
  preferences: Schema.Array(PlanningPreferenceSchema).check(Schema.isMaxLength(16)),
  requiredOperations: Schema.Array(Schema.String).check(Schema.isMaxLength(32)),
  sort: PlanningSortSchema,
});
type RequirementSnapshot = typeof RequirementSnapshotSchema.Type;
const requirementsMatch = (plan: UntrustedSearchPlan, requirements: RequirementSnapshot) => {
  const required = new Map(requirements.predicates.map((predicate) => [predicate.id, predicate]));
  const operations = new Set(plan.steps.map((step) => step.operation));
  return (
    plan.mode === requirements.mode &&
    sameSort(plan.sort, requirements.sort) &&
    samePreferences(plan.preferences, requirements.preferences) &&
    sameKeys(
      plan.predicates.map(({ id }) => id),
      requirements.predicates.map(({ id }) => id),
    ) &&
    plan.predicates.every((predicate) => {
      const expected = required.get(predicate.id);
      return expected !== undefined && samePredicate(predicate, expected);
    }) &&
    requirements.requiredOperations.every((operation) => operations.has(operation))
  );
};
const budgetDimensions = [
  'candidates',
  'costUnits',
  'durationMs',
  'steps',
  'subqueries',
  'traversals',
] satisfies readonly (keyof PlanningBudget)[];
interface Reservations {
  readonly candidates: number;
  readonly costUnits: number;
  readonly reserved: readonly { readonly read: RegisteredPlanningRead; readonly step: PlanningStep }[];
  readonly seen: ReadonlySet<string>;
  readonly subqueries: number;
  readonly traversals: number;
}
const reserveStep = Effect.fn('SearchPlanning.reserveStep')(function* reservePlanningStep(
  state: Reservations,
  step: PlanningStep,
  plan: UntrustedSearchPlan,
  registry: ReadonlyMap<string, RegisteredPlanningRead>,
): Effect.fn.Return<Reservations, SearchPlanningFailure> {
  if (
    state.seen.has(step.id) ||
    new Set(step.dependsOn).size !== step.dependsOn.length ||
    step.dependsOn.some((id) => !state.seen.has(id))
  ) {
    return yield* invalid('dependencies');
  }
  const read = registry.get(step.operation);
  if (read === undefined) {
    return yield* new SearchPlanningUnsupported({ code: 'operation' });
  }
  const next: Reservations = {
    candidates: state.candidates + step.limit,
    costUnits: state.costUnits + read.cost.costUnits,
    reserved: [...state.reserved, { read, step }],
    seen: new Set([...state.seen, step.id]),
    subqueries: state.subqueries + read.cost.subqueries,
    traversals: state.traversals + read.cost.traversals,
  };
  if (
    plan.steps.length > plan.budget.steps ||
    next.candidates > plan.budget.candidates ||
    next.subqueries > plan.budget.subqueries ||
    next.traversals > plan.budget.traversals ||
    next.costUnits > plan.budget.costUnits
  ) {
    return yield* reservationExceeded();
  }
  return next;
});
const prepareProposal = Effect.fn('SearchPlanning.prepareProposal')(function* preparePlanningProposal(
  proposal: UntrustedSearchPlan,
  request: PlanningRequest,
  registry: ReadonlyMap<string, RegisteredPlanningRead>,
): Effect.fn.Return<PreparedPlan, SearchPlanningFailure> {
  const requirements = yield* decode(RequirementSnapshotSchema, {
    ambiguities: request.ambiguities,
    limits: request.limits,
    mode: request.mode,
    predicates: request.predicates,
    preferences: request.preferences,
    requiredOperations: request.requiredOperations,
    sort: request.sort,
  });
  freezeData(requirements);
  if (requirements.ambiguities.length > 0) {
    return yield* new SearchPlanningClarification({ questions: requirements.ambiguities });
  }
  const plan = yield* decode(UntrustedSearchPlanSchema, proposal);
  if (!requirementsMatch(plan, requirements)) {
    return yield* invalid('requirements-changed');
  }
  if (plan.mode === 'complete') {
    return yield* new SearchPlanningUnsupported({ code: 'complete-read' });
  }
  if (budgetDimensions.some((dimension) => plan.budget[dimension] > requirements.limits[dimension])) {
    return yield* reservationExceeded();
  }
  yield* Effect.forEach(plan.steps, (step) => validateArgumentEnvelope(step), { concurrency: 1 });
  if (
    plan.predicates.some(
      (predicate) =>
        predicate.value.kind === 'reference' && predicate.value.ref.tenantId !== request.context.scope.tenantId,
    )
  ) {
    return yield* contextOverride();
  }
  freezeData(plan);
  const context = Object.freeze({ ...request.context });
  Object.freeze(context.scope);
  const initial: Reservations = {
    candidates: 0,
    costUnits: 0,
    reserved: [],
    seen: new Set(),
    subqueries: 0,
    traversals: 0,
  };
  const reservations = yield* Effect.reduce(
    plan.steps,
    () => initial,
    (state, step) => reserveStep(state, step, plan, registry),
  );
  const steps = yield* Effect.forEach(
    reservations.reserved,
    ({ read, step }) => read.prepare({ context, plan, step }).pipe(Effect.map((prepared) => ({ prepared, read }))),
    { concurrency: 1 },
  );
  return { context, plan, steps };
});
const makeCallAllowance = Effect.fn('SearchPlanning.callAllowance')(function* makePlanningCallAllowance(limit: number) {
  const remaining = yield* Ref.make(limit);
  return Effect.fn('SearchPlanning.spendCalls')(function* spendPlanningCalls(count: number) {
    const allowed = yield* Ref.modify(remaining, (available) => [
      available >= count,
      available >= count ? available - count : available,
    ]);
    if (!allowed) {
      return yield* reservationExceeded();
    }
    return yield* Effect.void;
  });
});
/** One owner call for the whole evidence set of one output and one use; none for an empty output. */
const authorizeOutput = (output: ExecutedStep, context: PlanningContext, use: PlanningEvidenceUse, spend: SpendCalls) =>
  output.read.authorizeEvidence({ context, evidence: output.result.evidence, use }, spend);
/**
 * The producing owner's `owner-read` answer for the consuming operation is the sole gate for handing an
 * output to a dependent read; the result use is not asked before hand-off (it is decided once, at release).
 */
const dependenciesFor = Effect.fn('SearchPlanning.dependencies')(function* collectPlanningDependencies(
  step: PreparedStep,
  outputs: ReadonlyMap<string, ExecutedStep>,
  context: PlanningContext,
  spend: SpendCalls,
): Effect.fn.Return<readonly PlanningEvidence[], SearchPlanningFailure> {
  const evidence = yield* Effect.forEach(
    step.prepared.step.dependsOn,
    (id) => {
      const output = outputs.get(id);
      return output === undefined
        ? Effect.fail(invalid('dependencies'))
        : authorizeOutput(
            output,
            context,
            {
              kind: 'owner-read',
              operation: step.read.operation,
            },
            spend,
          ).pipe(Effect.as(output.result.evidence));
    },
    { concurrency: 1 },
  );
  return evidence.flat();
});
const executeStep = Effect.fn('SearchPlanning.executeStep')(function* executePlanningStep(
  outputs: ReadonlyMap<string, ExecutedStep>,
  step: PreparedStep,
  context: PlanningContext,
  spend: SpendCalls,
) {
  const dependencies = yield* dependenciesFor(step, outputs, context, spend);
  const result = yield* step.prepared.run(dependencies, spend);
  const output: ExecutedStep = { id: step.prepared.step.id, read: step.read, result };
  return new Map([...outputs, [output.id, output]]);
});
const executePrepared = Effect.fn('SearchPlanning.executePrepared')(function* executePreparedPlanningPlan(
  prepared: PreparedPlan,
  deadlineNanos: bigint,
): Effect.fn.Return<CompletedPlanningExecution, SearchPlanningFailure> {
  const spend = yield* makeCallAllowance(prepared.plan.budget.subqueries);
  const empty: ReadonlyMap<string, ExecutedStep> = new Map();
  const outputs = yield* Effect.reduce(
    prepared.steps,
    () => empty,
    (state, step) => executeStep(state, step, prepared.context, spend),
  );
  const steps = [...outputs.values()];
  // The ONLY result-use authorization: one owner call per output, after the last owner read. Nothing
  // leaves `executePlan` unless every output is allowed.
  yield* Effect.forEach(steps, (output) => authorizeOutput(output, prepared.context, resultUse, spend), {
    concurrency: 1,
  });
  const state: ExecutionState = Object.freeze({
    deadlineNanos,
    preparedPlan: prepared,
    spend,
    steps: Object.freeze(steps),
  });
  const execution: SearchPlanExecution = {
    [executionState]: true,
    kind: 'read-results',
    mode: prepared.plan.mode === 'browse' ? 'browse' : 'candidates',
    steps: steps.map(({ id, result }) => ({ id, result })),
  };
  freezeData(execution);
  return { execution, state };
});
const modelSources = Effect.fn('SearchPlanning.modelSources')(function* preparePlanningModelSources(
  state: ExecutionState,
): Effect.fn.Return<readonly PlanningModelSource[], SearchPlanningFailure> {
  const groups = yield* Effect.forEach(
    state.steps,
    (output) =>
      authorizeOutput(output, state.preparedPlan.context, modelUse, state.spend).pipe(
        Effect.map(() =>
          output.result.evidence.map(
            (evidence) => ({ evidence, kind: 'untrusted-source-data' }) satisfies PlanningModelSource,
          ),
        ),
      ),
    { concurrency: 1 },
  );
  const sources = groups.flat();
  freezeData(sources);
  return sources;
});
const validReadCost = ({ cost }: RegisteredPlanningRead) =>
  Number.isSafeInteger(cost.subqueries) &&
  cost.subqueries > 0 &&
  Number.isSafeInteger(cost.traversals) &&
  cost.traversals >= 0 &&
  Number.isSafeInteger(cost.costUnits) &&
  cost.costUnits >= 0;
const validationDuration = (request: PlanningRequest) =>
  Number.isSafeInteger(request.limits.durationMs) && request.limits.durationMs > 0
    ? Math.min(request.limits.durationMs, 60_000)
    : 1;

interface CompletedPlanningExecution {
  readonly execution: SearchPlanExecution;
  readonly state: ExecutionState;
}
interface PlanningRuntimeState {
  readonly closed: boolean;
  readonly executions: ReadonlyMap<SearchPlanExecution, ExecutionState>;
  readonly plans: ReadonlyMap<ValidatedSearchPlan, PreparedPlan>;
}
export interface SearchPlanningRuntime {
  readonly executePlan: (receipt: ValidatedSearchPlan) => Effect.Effect<SearchPlanExecution, SearchPlanningFailure>;
  readonly prepareModelInput: (
    execution: SearchPlanExecution,
  ) => Effect.Effect<readonly PlanningModelSource[], SearchPlanningFailure>;
  readonly validatePlan: (
    proposal: UntrustedSearchPlan,
    request: PlanningRequest,
  ) => Effect.Effect<ValidatedSearchPlan, SearchPlanningFailure>;
}
const emptyRuntimeState = (closed: boolean): PlanningRuntimeState => ({
  closed,
  executions: new Map(),
  plans: new Map(),
});
const recordPlanningState = Effect.fn('SearchPlanning.recordState')(function* recordScopedPlanningState(
  state: Ref.Ref<PlanningRuntimeState>,
  update: (current: PlanningRuntimeState) => PlanningRuntimeState,
): Effect.fn.Return<void, SearchPlanningInvalidError> {
  const recorded = yield* Ref.modify(state, (current) => (current.closed ? [false, current] : [true, update(current)]));
  if (!recorded) {
    return yield* invalidReceipt();
  }
  return yield* Effect.void;
});

/**
 * Acquire inside the enclosing governed read's Effect Scope. Opaque handles resolve only through
 * this request's managed state; scope finalization clears every query, plan and evidence reference.
 * Nothing is stored in marker symbols or retained in process-global history.
 */
export const makeSearchPlanningRuntime = Effect.fn('SearchPlanning.makeRuntime')(function* makeScopedPlanningRuntime(
  registrations: readonly RegisteredPlanningRead[],
): Effect.fn.Return<SearchPlanningRuntime, never, Scope.Scope> {
  const registry = new Map(registrations.map((read) => [read.operation, read]));
  const state = yield* Ref.make(emptyRuntimeState(false));
  const requestScope = yield* Effect.scope;
  const lifetime = yield* Scope.fork(requestScope);
  yield* Effect.addFinalizer(() => Ref.set(state, emptyRuntimeState(true)));
  const ensureOpen = Effect.gen(function* checkPlanningAdmission() {
    const scopeClosed = Match.value(requestScope.state).pipe(
      Match.tagsExhaustive({ Closed: () => true, Empty: () => false, Open: () => false }),
    );
    if (scopeClosed || (yield* Ref.get(state)).closed) {
      return yield* invalidReceipt();
    }
    return yield* Effect.void;
  });
  const inRequestScope = Effect.fn('SearchPlanning.withinScope')(function* runWithinPlanningScope<A>(
    effect: Effect.Effect<A, SearchPlanningFailure>,
  ) {
    yield* ensureOpen;
    const value = yield* Effect.acquireUseRelease(
      effect.pipe(Effect.interruptible, Effect.forkIn(lifetime)),
      Fiber.join,
      Fiber.interrupt,
    );
    yield* ensureOpen;
    return value;
  });
  const registrationsValid = registry.size === registrations.length && registrations.every(validReadCost);
  const validatePlan = Effect.fn('SearchPlanning.validatePlan')(function* validatePlanningPlan(
    proposal: UntrustedSearchPlan,
    request: PlanningRequest,
  ): Effect.fn.Return<ValidatedSearchPlan, SearchPlanningFailure> {
    if (!registrationsValid) {
      return yield* ownerInvalid();
    }
    if ((yield* Ref.get(state)).closed) {
      return yield* invalidReceipt();
    }
    const prepared = yield* withinDeadline(prepareProposal(proposal, request, registry), validationDuration(request));
    const receipt: ValidatedSearchPlan = { [validatedPlan]: true };
    Object.freeze(receipt);
    yield* recordPlanningState(state, (current) => ({
      ...current,
      plans: new Map([...current.plans, [receipt, prepared]]),
    }));
    return receipt;
  }, inRequestScope);
  const executePlan = Effect.fn('SearchPlanning.executePlan')(function* executePlanningPlan(
    receipt: ValidatedSearchPlan,
  ): Effect.fn.Return<SearchPlanExecution, SearchPlanningFailure> {
    const prepared = (yield* Ref.get(state)).plans.get(receipt);
    if (prepared === undefined) {
      return yield* invalidReceipt();
    }
    const deadlineNanos = (yield* Clock.monotonicTimeNanos) + BigInt(prepared.plan.budget.durationMs) * 1_000_000n;
    const completed = yield* withinExecutionDeadline(executePrepared(prepared, deadlineNanos), deadlineNanos);
    yield* recordPlanningState(state, (current) => ({
      ...current,
      executions: new Map([...current.executions, [completed.execution, completed.state]]),
    }));
    return completed.execution;
  }, inRequestScope);
  const prepareModelInput = Effect.fn('SearchPlanning.prepareModelInput')(function* preparePlanningModelInput(
    execution: SearchPlanExecution,
  ): Effect.fn.Return<readonly PlanningModelSource[], SearchPlanningFailure> {
    const executionData = (yield* Ref.get(state)).executions.get(execution);
    if (executionData === undefined) {
      return yield* invalidReceipt();
    }
    const sources = yield* withinExecutionDeadline(modelSources(executionData), executionData.deadlineNanos);
    // Membership was checked before asynchronous Current authorization. Check it again at release.
    yield* recordPlanningState(state, (current) => current);
    return sources;
  }, inRequestScope);
  return Object.freeze({ executePlan, prepareModelInput, validatePlan });
});
