import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import type { OutboxWorkerHandlerContext, OutboxWorkerLegalEntityScopeError } from '@app/core-runtime/outbox/worker';
import { Effect, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';

import {
  CommerceSearchCapabilities,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../capabilities/registry.ts';
import {
  groupBuildStep,
  groupCatchUpStep,
  groupRecoverStep,
  GroupUnitStores,
  GroupUnitStoresLive,
} from './groups/runner.ts';
import { buildRequestedLanes } from './lane-build/build.ts';
import { DiscoveryLaneStores, DiscoveryLaneStoresLive } from './lane-build/core-store.ts';
import { deliveryLaneBuildPorts } from './lane-build/live.ts';
import { catchUpStep, reconcileStep, recoverStep, retireStep } from './lane-build/maintenance.ts';
import { reclaimRetiredLanes } from './lane-build/reclaim.ts';
import { DiscoveryBuildSourcesLive, DiscoveryBuildSourcesService } from './owner-sources/clients.ts';
import { CounterpartyDiscoverySourcesLive, CounterpartyDiscoverySourcesService } from './owner-sources/counterparty.ts';
import type { CounterpartyDiscoverySources } from './owner-sources/counterparty.ts';
import { RunStateLive } from './run/run-state.ts';
import type { RunState } from './run/run-state.ts';
import { RunStateService } from './run/run-state-service.ts';
import { maintainCompanySlices, maintainGuestSlices, planSlicesStep } from './runner/plan-step.ts';
import type { CompanyObservation } from './runner/plan-step.ts';
import type { RunnerSteps } from './runner/run.ts';
import { RunnerStoreLive } from './runner/store.ts';
import type { SliceBasisObservation, SliceDecision, SliceEnrollment } from './slice/planner.ts';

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
  const { basisKey, key, storefrontApplicationId } = decision;
  const sliceId = decision.kind === 'KEEP' ? decision.sliceId : (decision.retiredSliceId ?? (yield* crypto.uuidV4()));
  const planned = yield* state.upsertSlicePlan({
    counterpartyId: key.subjectClass === 'COUNTERPARTY' ? key.counterpartyId : null,
    languageTag: key.languageTag,
    marketId: key.marketId,
    // The registration the basis names: a slice's Content unit is read for exactly it.
    plannedFrom: {
      basis: 'eligible',
      basisKey,
      metricLayout: noMetrics,
      storefrontApplicationId: storefrontApplicationId.toLowerCase(),
    },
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

const readEnrolledTuples = (runState: RunStateService['Service'], withLease: StepInput['withLease']) =>
  withLease((scope) => runState.forScope(scope.routineInvoker).readDiscoveryTuples());

/** The decisions of one enrolled tuple and the tuple itself, in the transaction that acknowledges its requests. */
const applyEnrollment = (
  runState: RunStateService['Service'],
  scope: LeaseScope,
  decisions: readonly Mutation[],
  enrollment: SliceEnrollment,
) =>
  runState
    .forScope(scope.routineInvoker)
    .recordDiscoveryTuple(enrollment)
    .pipe(Effect.mapError(planningFailed), Effect.andThen(applyDecisions(runState, scope, decisions)));

type Owners = ReturnType<DiscoveryBuildSourcesService['Service']['forDelivery']>;

const companiesUnavailable = (cause: unknown) =>
  Effect.logWarning('Customer Context could not decide the company slices of a tuple', cause).pipe(
    Effect.as({ outcome: 'UNAVAILABLE' } as const),
  );

/**
 * The B2B basis of the tuple, and only for an eligible basis the complete enrolled set of its storefront. A failed
 * read is an UNAVAILABLE observation: it proves nothing about any company.
 */
type CompanySources = Pick<CounterpartyDiscoverySources, 'enrolledCounterparties' | 'sliceBasis'>;

const observed = (
  basis: CompanyObservation['basis'],
  enrolled: CompanyObservation['enrolled'],
): CompanyObservation => ({ basis, enrolled });

const readEnrolled = (companies: CompanySources, storefrontAppId: string, basis: CompanyObservation['basis']) =>
  Effect.matchEffect(companies.enrolledCounterparties({ storefrontAppId }), {
    onFailure: (failure) =>
      failure.pipe(
        companiesUnavailable,
        Effect.map((list) => observed(basis, list)),
      ),
    onSuccess: (list) => Effect.succeed(observed(basis, list)),
  });

export const readCompanies =
  (companies: CompanySources) =>
  (enrollment: SliceEnrollment): Effect.Effect<CompanyObservation> =>
    Effect.matchEffect(
      companies.sliceBasis({
        channel: 'B2B',
        languageTag: enrollment.languageTag,
        marketId: enrollment.marketId,
        storefrontAppId: enrollment.storefrontAppId,
      }),
      {
        onFailure: (failure) =>
          failure.pipe(
            companiesUnavailable,
            Effect.map((basis) => observed(basis, null)),
          ),
        onSuccess: (basis) =>
          basis.outcome === 'ELIGIBLE_PROJECTION_BASIS'
            ? readEnrolled(companies, enrollment.storefrontAppId, basis)
            : Effect.succeed(observed(basis, null)),
      },
    );

/**
 * Keep every enrolled tuple's live Guest slice on the basis Customer Context names now and re-decide its company
 * slices; each tuple's decisions commit in their own leased transaction.
 */
const maintainSlices =
  (runState: RunStateService['Service'], owners: Owners, companies: CompanySources, seller: SellerIdentity) =>
  ({ deadlineMs, withLease }: Pick<StepInput, 'deadlineMs' | 'withLease'>) => {
    const shared = {
      apply: (decisions: readonly Mutation[]) => withLease((scope) => applyDecisions(runState, scope, decisions)),
      deadlineMs,
      readSlices: readStoredSlices(runState, withLease),
      readTuples: readEnrolledTuples(runState, withLease),
      scope: { sellingLegalEntityId: seller.legalEntityId, tenantId: seller.tenantId },
    };
    return maintainGuestSlices({ ...shared, readBasis: (request) => readObservation(owners.sliceBasis, request) }).pipe(
      Effect.andThen(maintainCompanySlices({ ...shared, readCompanies: readCompanies(companies) })),
      Effect.matchEffect({
        onFailure: (failure) => Effect.logWarning('Discovery slices could not be maintained', failure),
        onSuccess: () => Effect.void,
      }),
    );
  };

/** An enrollment is a hint, Customer Context decides; the decisions commit with exactly the requests that named them. */
const planStep =
  (runState: RunStateService['Service'], owners: Owners, companies: CompanySources, seller: SellerIdentity) =>
  ({ completeEnrollment, deadlineMs, requests, withLease }: StepInput) =>
    planSlicesStep({
      apply: (decisions, requestIds, enrollment) =>
        completeEnrollment(requestIds, (scope) => applyEnrollment(runState, scope, decisions, enrollment)),
      deadlineMs,
      enrollments: requests.flatMap(({ request, requestId }) =>
        request.kind === 'ENROLL' ? [{ enrollment: request, requestId }] : [],
      ),
      readBasis: (request) => readObservation(owners.sliceBasis, request),
      readCompanies: readCompanies(companies),
      readSlices: readStoredSlices(runState, withLease),
      scope: { sellingLegalEntityId: seller.legalEntityId, tenantId: seller.tenantId },
    });

/**
 * The runner steps of one verified delivery.
 *
 * What starts work, by design (rulings-perf P-7, W7-1, W7-10):
 * - an integration's governed `request-search-projection-work` call (ENROLL, REBUILD, RECONCILE, RECOVER, RETIRE):
 *   the request joins the seller's durable queue in the Action transaction, then one wake is published;
 * - a notice from an owner topic (`recordDiscoveryNotice`): a hint only, it latches the seller's reconciliation due
 *   time at now and `ProjectionContinuationWake` moves the seller's pending continuation earlier in Core;
 * - the scheduled reconciliation pass: the continuation defers itself (30 s idle, 1 s while work is queued, never
 *   past the 1 h maximum) and a pass compares owner stamps and pinned Core document digests
 *   against Catalog. Drift queues a fenced REBUILD of that lane.
 *
 * An enrollment plans a slice; the lane build then requests the slice's lane for the active configuration,
 * claims a run, stages the seller's Catalog through Assortment into a Core generation, seals the lane and
 * promotes it. Every wake compares each serving lane's Catalog basis with Catalog's current one and queues a
 * REBUILD when it moved; a REBUILD builds a new generation of the serving lane and reseals it in place.
 */
export const discoveryRunnerSteps = Effect.fn('CommerceSearch.discoveryRunnerSteps')(function* discoveryRunnerSteps(
  context: OutboxWorkerHandlerContext,
  options: { readonly leaseDurationMs: number },
) {
  const runState = yield* RunStateService;
  const sources = yield* DiscoveryBuildSourcesService;
  const companySources = yield* CounterpartyDiscoverySourcesService;
  const stores = yield* DiscoveryLaneStores;
  const capabilities = yield* CommerceSearchCapabilities;
  const groupStores = yield* GroupUnitStores;
  return (seller: SellerIdentity): RunnerSteps<StepFailure> => {
    const owners = sources.forDelivery({ context, legalEntityId: seller.legalEntityId });
    const companies = companySources.forDelivery({ context, legalEntityId: seller.legalEntityId });
    const delivery = {
      capabilities,
      companies,
      context,
      leaseDurationMs: options.leaseDurationMs,
      owners,
      runState,
      seller,
      stores,
    };
    const groups = { capabilities, context, runState, seller, stores: groupStores };
    const buildGroups = groupBuildStep(groups);
    const catchUpGroups = groupCatchUpStep(groups);
    return {
      // The group units build after the Product lanes and catch up after them, in the same slots.
      buildRequestedLanes: (input) =>
        buildRequestedLanes(deliveryLaneBuildPorts(delivery, input), input).pipe(
          Effect.flatMap((lanes) => buildGroups(input, lanes)),
        ),
      catchUp: (input) => catchUpStep(owners)(input).pipe(Effect.flatMap((lanes) => catchUpGroups(input, lanes))),
      plan: planStep(runState, owners, companies, seller),
      reconcile: reconcileStep(delivery, maintainSlices(runState, owners, companies, seller)),
      recover: (input) =>
        recoverStep(runState)(input).pipe(Effect.flatMap((product) => groupRecoverStep(input, product))),
      retire: retireStep(runState, owners, (input) => reclaimRetiredLanes({ context, runState, stores }, input)),
    };
  };
});

/**
 * The lease-bound runner queue, the durable run state, the governed owner reads and the lane-local Core
 * stores of the runner worker, with the capabilities that decide each lane's analyzer.
 */
export const discoveryProjectionStoreLive = Layer.mergeAll(
  RunnerStoreLive,
  RunStateLive,
  DiscoveryBuildSourcesLive,
  CounterpartyDiscoverySourcesLive,
  DiscoveryLaneStoresLive,
  GroupUnitStoresLive,
  commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates),
);
