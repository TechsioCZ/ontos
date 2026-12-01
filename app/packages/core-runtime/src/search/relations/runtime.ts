import { Clock, Effect, HashSet, Match, Option, Schema } from 'effect';

import { computeCanonicalValueHash } from '../../actions/repository.ts';
import type { CallOutcome } from '../../sdk/index.ts';
import { CoreSearchResourceRefSchema } from '../projection.ts';
import type { CoreSearchResourceRef } from '../projection.ts';
import {
  authorizeRelationshipPath,
  authorizeRelationshipStep,
  authorizeRelationshipTarget,
  relationshipEndpoints,
} from './authorization.ts';
import type { RelationshipGateUnavailable } from './authorization.ts';
import { RelationshipBudgetSchema, RelationshipInvalid, RelationshipReadResponseSchema } from './contract.ts';
import type {
  OwnerRelationship,
  RelationshipCalls,
  RelationshipContext,
  RelationshipHit,
  RelationshipOutcome,
  RelationshipPathStep,
  RelationshipPolicy,
  RelationshipReadResponse,
  RelationshipRegistration,
} from './contract.ts';

const operationName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000));
const TraversalInputSchema = Schema.Struct({
  budget: RelationshipBudgetSchema,
  operations: Schema.Array(operationName).check(Schema.isMaxLength(128)),
  roots: Schema.Array(CoreSearchResourceRefSchema).check(Schema.isMaxLength(10_000)),
});
export type RelationshipTraversalInput = typeof TraversalInputSchema.Type;
const unavailable: RelationshipOutcome = Object.freeze({ kind: 'unavailable' });
const identity = (ref: CoreSearchResourceRef): string => computeCanonicalValueHash(ref);
interface Frontier {
  readonly ancestors: HashSet.HashSet<string>;
  readonly path: readonly RelationshipPathStep[];
  readonly ref: CoreSearchResourceRef;
}
interface Candidate {
  readonly path: readonly RelationshipPathStep[];
  readonly ref: CoreSearchResourceRef;
}
interface TraversalState {
  readonly admittedPaths: HashSet.HashSet<string>;
  readonly candidates: readonly Candidate[];
  readonly failed: boolean;
  readonly frontier: readonly Frontier[];
  readonly halted: boolean;
  readonly incomplete: boolean;
  readonly nodes: HashSet.HashSet<string>;
  readonly reads: number;
}
interface OperationState {
  readonly fanout: number;
  readonly traversal: TraversalState;
}
interface TraversalExecution {
  readonly context: RelationshipContext;
  readonly input: RelationshipTraversalInput;
  readonly policy: RelationshipPolicy;
  readonly registry: ReadonlyMap<string, RelationshipRegistration>;
  readonly started: number;
}
const pathIdentity = (path: readonly RelationshipPathStep[]): string =>
  computeCanonicalValueHash(
    path.map((step) => [
      step.callName,
      step.direction,
      step.edge.ownerModuleId,
      step.edge.relationId,
      step.edge.revision,
      step.edge.sourceBasis,
      step.edge.source,
      step.edge.target,
    ]),
  );
const ownerEdgeMatches = (
  edge: OwnerRelationship,
  registration: RelationshipRegistration,
  current: Frontier,
  context: RelationshipContext,
): boolean => {
  const linked = relationshipEndpoints(edge, registration.direction);
  return (
    edge.ownerModuleId === registration.declaration.operation.provider.moduleId &&
    edge.relation === registration.relation &&
    linked.source.tenantId === context.scope.tenantId &&
    linked.target.tenantId === context.scope.tenantId &&
    identity(linked.source) === identity(current.ref) &&
    linked.target.resourceType === registration.targetType
  );
};
const admitEdge = Effect.fn('OwnerRelationships.admitEdge')(function* admitEdge(
  state: OperationState,
  edge: OwnerRelationship,
  registration: RelationshipRegistration,
  current: Frontier,
  execution: TraversalExecution,
): Effect.fn.Return<OperationState, RelationshipGateUnavailable> {
  if (state.traversal.failed) {
    return state;
  }
  const { context, input, policy } = execution;
  if (!ownerEdgeMatches(edge, registration, current, context)) {
    return { ...state, traversal: { ...state.traversal, failed: true } };
  }
  const linked = relationshipEndpoints(edge, registration.direction);
  if (!(yield* authorizeRelationshipStep(registration, edge, linked.source, linked.target, context, policy))) {
    return state;
  }
  const targetKey = identity(linked.target);
  if (HashSet.has(current.ancestors, targetKey)) {
    return state;
  }
  const path = [...current.path, { callName: registration.callName, direction: registration.direction, edge }];
  const pathKey = pathIdentity(path);
  if (HashSet.has(state.traversal.admittedPaths, pathKey)) {
    return state;
  }
  if (
    state.fanout >= input.budget.fanout ||
    (!HashSet.has(state.traversal.nodes, targetKey) && HashSet.size(state.traversal.nodes) >= input.budget.nodes)
  ) {
    return { ...state, traversal: { ...state.traversal, incomplete: true } };
  }
  return {
    fanout: state.fanout + 1,
    traversal: {
      ...state.traversal,
      admittedPaths: HashSet.add(state.traversal.admittedPaths, pathKey),
      candidates: [...state.traversal.candidates, { path, ref: linked.target }],
      frontier: [
        ...state.traversal.frontier,
        { ancestors: HashSet.add(current.ancestors, targetKey), path, ref: linked.target },
      ],
      nodes: HashSet.add(state.traversal.nodes, targetKey),
    },
  };
});
const readResponse = (answer: CallOutcome<RelationshipReadResponse>) =>
  Match.value(answer).pipe(
    Match.tagsExhaustive({
      Forbidden: () => Effect.succeed(Option.none<RelationshipReadResponse>()),
      NotFound: () => Effect.succeed(Option.none<RelationshipReadResponse>()),
      Ok: ({ value }) =>
        Schema.decodeUnknownEffect(Schema.toType(RelationshipReadResponseSchema), { onExcessProperty: 'error' })(
          value,
        ).pipe(
          Effect.map(Option.some),
          Effect.mapError((cause) => new RelationshipInvalid({ cause })),
        ),
      Rejected: () => Effect.succeed(Option.none<RelationshipReadResponse>()),
      Unavailable: () => Effect.succeed(Option.none<RelationshipReadResponse>()),
    }),
  );
const processOperation = Effect.fn('OwnerRelationships.processOperation')(function* processOperation(
  state: OperationState,
  name: string,
  current: Frontier,
  execution: TraversalExecution,
) {
  const { context, input, policy, registry } = execution;
  const registration = registry.get(name);
  if (
    state.traversal.halted ||
    state.traversal.failed ||
    registration === undefined ||
    registration.sourceType !== current.ref.resourceType
  ) {
    return state;
  }
  const now = yield* Clock.currentTimeMillis;
  if (state.traversal.reads >= input.budget.reads || now - execution.started >= input.budget.durationMs) {
    return { ...state, traversal: { ...state.traversal, halted: true, incomplete: true } };
  }
  if (!(yield* authorizeRelationshipPath(current.path, registry, context, policy))) {
    return state;
  }
  if (!(yield* authorizeRelationshipTarget({ kind: 'resource', ref: current.ref }, context, policy))) {
    return state;
  }
  if (
    !(yield* authorizeRelationshipTarget({ kind: 'operation', registration, source: current.ref }, context, policy))
  ) {
    return state;
  }
  const next = { ...state, traversal: { ...state.traversal, reads: state.traversal.reads + 1 } };
  const response = yield* readResponse(
    yield* context.call(name, {
      consumer: context.consumer,
      consumerScope: context.consumerScope,
      direction: registration.direction,
      purpose: context.purpose,
      relation: registration.relation,
      source: current.ref,
    }),
  );
  if (Option.isNone(response) || response.value.kind !== 'current') {
    return { ...next, traversal: { ...next.traversal, incomplete: true } };
  }
  const value = {
    ...next,
    traversal: { ...next.traversal, incomplete: next.traversal.incomplete || !response.value.exhausted },
  };
  return yield* Effect.reduce(
    response.value.edges,
    () => value,
    (accumulated, edge) => admitEdge(accumulated, edge, registration, current, execution),
  );
});
const drainFrontier = (
  state: TraversalState,
  execution: TraversalExecution,
): Effect.Effect<TraversalState, RelationshipInvalid | RelationshipGateUnavailable> =>
  Effect.suspend(() => {
    const [current, ...frontier] = state.frontier;
    if (current === undefined || state.halted || state.failed) {
      return Effect.succeed(state);
    }
    const next = { ...state, frontier };
    if (current.path.length >= execution.input.budget.depth) {
      return drainFrontier({ ...next, incomplete: true }, execution);
    }
    const initial: OperationState = { fanout: 0, traversal: next };
    return Effect.reduce(
      execution.input.operations,
      () => initial,
      (accumulated, name) => processOperation(accumulated, name, current, execution),
    ).pipe(Effect.flatMap((result) => drainFrontier(result.traversal, execution)));
  });
const seedRoots = Effect.fn('OwnerRelationships.seedRoots')(function* seedRoots(execution: TraversalExecution) {
  const initial: TraversalState = {
    admittedPaths: HashSet.empty<string>(),
    candidates: [],
    failed: false,
    frontier: [],
    halted: false,
    incomplete: false,
    nodes: HashSet.empty<string>(),
    reads: 0,
  };
  return yield* Effect.reduce(
    execution.input.roots,
    () => initial,
    Effect.fn('OwnerRelationships.seedRoot')(function* seedRoot(state: TraversalState, ref: CoreSearchResourceRef) {
      const allowed = yield* authorizeRelationshipTarget(
        { kind: 'resource', ref },
        execution.context,
        execution.policy,
      );
      const key = identity(ref);
      if (!allowed || HashSet.has(state.nodes, key)) {
        return state;
      }
      return {
        ...state,
        frontier: [...state.frontier, { ancestors: HashSet.fromIterable([key]), path: [], ref }],
        nodes: HashSet.add(state.nodes, key),
      };
    }),
  );
});
const releaseHits = Effect.fn('OwnerRelationships.releaseHits')(function* releaseHits(
  state: TraversalState,
  execution: TraversalExecution,
) {
  return yield* Effect.reduce(
    state.candidates,
    () => new Map<string, RelationshipHit>(),
    Effect.fn('OwnerRelationships.releaseCandidate')(function* releaseCandidate(
      hits: Map<string, RelationshipHit>,
      candidate: Candidate,
    ) {
      if (yield* authorizeRelationshipPath(candidate.path, execution.registry, execution.context, execution.policy)) {
        const key = identity(candidate.ref);
        const prior = hits.get(key);
        hits.set(key, { paths: [...(prior?.paths ?? []), candidate.path], ref: candidate.ref });
      }
      return hits;
    }),
  ).pipe(
    Effect.map((hits): RelationshipOutcome => ({
      hits: [...hits.values()],
      kind: state.incomplete ? 'incomplete' : 'bounded',
    })),
  );
});
const compatibleInput = (
  input: RelationshipTraversalInput,
  context: RelationshipContext,
  registry: ReadonlyMap<string, RelationshipRegistration>,
): boolean =>
  input.roots.length <= input.budget.nodes &&
  input.operations.length <= input.budget.reads &&
  new Set(input.operations).size === input.operations.length &&
  input.roots.every((ref) => ref.tenantId === context.scope.tenantId) &&
  input.operations.every((name) => {
    const registration = registry.get(name);
    return (
      registration !== undefined &&
      registration.consumers.includes(context.consumer) &&
      registration.purposes.includes(context.purpose)
    );
  });

export const makeRelationshipTraversal = (
  registrations: readonly RelationshipRegistration[],
  policy: RelationshipPolicy,
) => {
  const registry = new Map<string, RelationshipRegistration>();
  const calls: Record<string, RelationshipCalls[string]> = {};
  let validRegistry = true;
  for (const entry of registrations) {
    if (registry.has(entry.callName) || entry.declaration.operation.kind !== 'read') {
      validRegistry = false;
    }
    const registration = Object.freeze({
      ...entry,
      consumers: Object.freeze([...entry.consumers]),
      purposes: Object.freeze([...entry.purposes]),
    });
    registry.set(entry.callName, registration);
    Object.defineProperty(calls, entry.callName, {
      configurable: true,
      enumerable: true,
      value: registration.declaration,
    });
  }
  const traverse = Effect.fn('OwnerRelationships.traverse')(function* traverse(
    untrusted: RelationshipTraversalInput,
    context: RelationshipContext,
  ) {
    const input = yield* Schema.decodeUnknownEffect(TraversalInputSchema, { onExcessProperty: 'error' })(
      untrusted,
    ).pipe(Effect.mapError((cause) => new RelationshipInvalid({ cause })));
    if (!validRegistry || !compatibleInput(input, context, registry)) {
      return unavailable;
    }
    const run = Effect.gen(function* runTraversal() {
      const execution: TraversalExecution = {
        context,
        input,
        policy,
        registry,
        started: yield* Clock.currentTimeMillis,
      };
      const state = yield* drainFrontier(yield* seedRoots(execution), execution);
      return state.failed ? unavailable : yield* releaseHits(state, execution);
    }).pipe(Effect.catchTag('RelationshipGateUnavailable', () => Effect.succeed(unavailable)));
    const result = yield* run.pipe(Effect.timeoutOption(input.budget.durationMs));
    return Option.isSome(result) ? result.value : unavailable;
  });
  return Object.freeze({ calls: Object.freeze(calls), traverse });
};
export type RelationshipTraversal = ReturnType<typeof makeRelationshipTraversal>;
