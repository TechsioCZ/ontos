import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import type { OutboxWorkerHandlerContext, OutboxWorkerLegalEntityScopeError } from '@app/core-runtime/outbox/worker';
import { Effect, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { DiscoveryBuildSourcesLive, DiscoveryBuildSourcesService } from './owner-sources/clients.ts';
import { RunStateLive, readReconcileLanes } from './run/run-state.ts';
import type { RunState } from './run/run-state.ts';
import { RunStateService } from './run/run-state-service.ts';
import { planSlicesStep } from './runner/plan-step.ts';
import type { RunnerSteps } from './runner/run.ts';
import { RunnerStoreLive } from './runner/store.ts';
import type { SliceBasisObservation, SliceDecision } from './slice/planner.ts';

const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

type Unavailable = InstanceType<typeof CoreSearchProjectionUnavailable>;
type StepFailure = Unavailable | OutboxWorkerLegalEntityScopeError;
type StepInput = Parameters<RunnerSteps<never>['plan']>[0];
type LeaseScope = Parameters<Parameters<StepInput['withLease']>[0]>[0];
type Mutation = Extract<SliceDecision, { kind: 'KEEP' | 'PLAN' | 'RETIRE' }>;
type SliceBasisSource = ReturnType<DiscoveryBuildSourcesService['Service']['forDelivery']>['sliceBasis'];
type OwnerBasis = Effect.Success<ReturnType<SliceBasisSource>>;

interface SellerIdentity {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

const unavailable = (reason: string, cause?: unknown) =>
  new CoreSearchProjectionUnavailable({ cause, code: 'core_search_projection_unavailable', reason });
const planningFailed = (cause: unknown) => unavailable('Discovery planning failed', cause);

/** No Catalog price or stock authority: absence of a metric is unknown, never a zero. */
const noMetrics = { metricBindings: {}, metrics: [] } as const;

/**
 * Persist one decision of a planned enrollment group under the delivery's runner lease. A PLAN brings a retired
 * slice of the same natural key back under its own identity; a first plan allocates one.
 */
const applyDecision = Effect.fn('CommerceSearch.applyDiscoverySliceDecision')(function* applyDecision(
  state: RunState,
  decision: Mutation,
) {
  if (decision.kind === 'RETIRE') {
    const retired = yield* state.retireSlice({ sliceId: decision.sliceId });
    return retired.length === 1 ? undefined : yield* unavailable('Discovery slice could not be retired');
  }
  const { basisKey, key } = decision;
  const sliceId = decision.kind === 'KEEP' ? decision.sliceId : (decision.retiredSliceId ?? (yield* crypto.uuidV4()));
  const planned = yield* state.upsertSlicePlan({
    languageTag: key.languageTag,
    marketId: key.marketId,
    plannedFrom: { basis: 'eligible', basisKey, metricLayout: noMetrics },
    sliceId,
    storefrontAppId: key.storefrontAppId,
  });
  return planned.length === 1 ? undefined : yield* unavailable('Discovery slice could not be planned');
});

const applyDecisions = (runState: RunStateService['Service'], scope: LeaseScope, decisions: readonly Mutation[]) =>
  Effect.forEach(decisions, (decision) => applyDecision(runState.forScope(scope.routineInvoker), decision), {
    concurrency: 1,
    discard: true,
  }).pipe(Effect.mapError(planningFailed));

const observationOf = (response: OwnerBasis): SliceBasisObservation =>
  response.outcome === 'ELIGIBLE_PROJECTION_BASIS'
    ? { basis: response.basis, outcome: response.outcome }
    : { outcome: response.outcome };

/** A failed or unavailable owner call proves nothing; the planner keeps the tuple and the enrollment stays queued. */
const unprovenObservation = (cause: unknown) =>
  Effect.logWarning('Customer Context slice basis was unavailable to the discovery planner', cause).pipe(
    Effect.as<SliceBasisObservation>({ outcome: 'UNAVAILABLE' }),
  );

const readObservation = (source: SliceBasisSource, request: Parameters<SliceBasisSource>[0]) =>
  Effect.matchEffect(source(request), {
    onFailure: unprovenObservation,
    onSuccess: (response) => Effect.succeed(observationOf(response)),
  });

const readStoredSlices = (runState: RunStateService['Service'], withLease: StepInput['withLease']) =>
  withLease((scope) => runState.forScope(scope.routineInvoker).readSlices());

/**
 * The Core steps that need a claimed lane (a rebuild, a covered catch-up, reconciliation, recovery and retirement)
 * act only on seller state that exists once a lane was built. They refuse, instead of pretending to be done, as
 * soon as such work exists, so queued requests are never acknowledged unprocessed.
 */
const refuseWork =
  (step: string, hasWork: (input: StepInput) => Effect.Effect<boolean, StepFailure>) => (input: StepInput) =>
    hasWork(input).pipe(
      Effect.flatMap((work) =>
        work
          ? Effect.fail(unavailable(`Discovery ${step} has no lane claim composition in this deployment`))
          : Effect.succeed({ pending: false }),
      ),
    );

const hasRequests = ({ requests }: StepInput) => Effect.succeed(requests.length > 0);
const hasServingLanes = ({ withLease }: StepInput) =>
  withLease((scope) => readReconcileLanes(scope.routineInvoker)).pipe(Effect.map((lanes) => lanes.length > 0));
const hasLaneStateOrRequests = (input: StepInput) =>
  Effect.all([hasRequests(input), hasServingLanes(input)], { concurrency: 1 }).pipe(
    Effect.map((found) => found.some(Boolean)),
  );
const hasRetirementOrRequests =
  (runState: RunStateService['Service']) =>
  (input: StepInput): Effect.Effect<boolean, StepFailure> =>
    readStoredSlices(runState, input.withLease).pipe(
      Effect.map((slices) => input.requests.length > 0 || slices.some(({ retired }) => retired)),
    );

type Owners = ReturnType<DiscoveryBuildSourcesService['Service']['forDelivery']>;

/** An enrollment is a hint, Customer Context decides; the decisions commit with exactly the requests that named them. */
const planStep =
  (runState: RunStateService['Service'], owners: Owners, seller: SellerIdentity) =>
  ({ completeEnrollment, deadlineMs, requests, withLease }: StepInput) =>
    planSlicesStep({
      apply: (decisions, requestIds) =>
        completeEnrollment(requestIds, (scope) => applyDecisions(runState, scope, decisions)),
      deadlineMs,
      enrollments: requests.flatMap(({ request, requestId }) =>
        request.kind === 'ENROLL' ? [{ enrollment: request, requestId }] : [],
      ),
      readBasis: (request) => readObservation(owners.sliceBasis, request),
      readSlices: readStoredSlices(runState, withLease),
      scope: { sellingLegalEntityId: seller.legalEntityId, tenantId: seller.tenantId },
    });

/**
 * The runner steps of one verified delivery. Planning is real; the lane-claiming steps refuse as soon as they have
 * work (see `refuseWork`).
 *
 * What starts work, by design (rulings-perf P-7, W7-1, W7-10):
 * - an integration's governed `request-search-projection-work` call (ENROLL, REBUILD, RECONCILE, RECOVER, RETIRE):
 *   the request joins the seller's durable queue in the Action transaction, then one wake is published;
 * - a notice from an owner topic (`recordDiscoveryNotice`): a hint only, it latches the seller's reconciliation due
 *   time at now and `ProjectionContinuationWake` moves the seller's pending continuation earlier in Core;
 * - the scheduled reconciliation pass: the continuation defers itself (30 s idle, 1 s while work is queued, never
 *   past the 1 h maximum) and a pass compares owner stamps; a STALE or UNVERIFIABLE verdict requests a lane rebuild,
 *   a covered change set of at most 1,000 Products is patched into the serving generation, and a larger one is a
 *   rebuild.
 */
export const discoveryRunnerSteps = Effect.fn('CommerceSearch.discoveryRunnerSteps')(function* discoveryRunnerSteps(
  context: OutboxWorkerHandlerContext,
) {
  const runState = yield* RunStateService;
  const sources = yield* DiscoveryBuildSourcesService;
  return (seller: SellerIdentity): RunnerSteps<StepFailure> => ({
    buildRequestedLanes: refuseWork('rebuild', hasRequests),
    catchUp: refuseWork('catch-up', hasServingLanes),
    plan: planStep(runState, sources.forDelivery({ context, legalEntityId: seller.legalEntityId }), seller),
    reconcile: refuseWork('reconciliation', hasLaneStateOrRequests),
    recover: refuseWork('recovery', hasRequests),
    retire: refuseWork('retirement', hasRetirementOrRequests(runState)),
  });
});

/**
 * The lease-bound runner queue, the durable run state and the governed owner reads of the runner worker. Nothing
 * here reads or writes index bytes.
 */
export const discoveryProjectionStoreLive = Layer.mergeAll(RunnerStoreLive, RunStateLive, DiscoveryBuildSourcesLive);
