import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { OutboxWorkerDeferred, OutboxWorkerLegalEntityScopeFanout } from '@app/core-runtime/outbox/worker';
import type {
  OutboxWorkerHandlerContext,
  OutboxWorkerLegalEntityScope,
  OutboxWorkerLegalEntityScopeError,
  OutboxWorkerLegalEntityScopeFanoutService,
} from '@app/core-runtime/outbox/worker';
import { Clock, Context, Deferred, Effect, Fiber, Option, Ref, Schema, SchemaGetter } from 'effect';

import type { RequestSearchProjectionWorkPayload } from '../../../shared/actions/request-search-projection-work.ts';

import { canonicalSliceUuid } from '../slice/identity.ts';

import { groupEnrollments } from './plan-step.ts';

export interface RunnerRequest {
  readonly request: RequestSearchProjectionWorkPayload;
  readonly requestId: string;
  /** Present only on a lane rebuild the runner queued itself: it names exactly one slice of the tuple. */
  readonly sliceId?: string;
}

type ProjectionUnavailable = InstanceType<typeof CoreSearchProjectionUnavailable>;

interface RunnerStepInput {
  /** Register decisions for this unit; commit them with its exact ENROLL IDs after success validation. */
  readonly completeEnrollment: (
    requestIds: readonly string[],
    apply: (scope: RunnerScope) => Effect.Effect<void, ProjectionUnavailable>,
  ) => Effect.Effect<void, ProjectionUnavailable>;
  /** Commit this tuple before the next build can stall, only for this turn's guarded REBUILD snapshot. */
  readonly completeRebuild: (requestIds: readonly string[]) => Effect.Effect<void, ScopeFailure>;
  readonly deadlineMs: number;
  readonly requests: readonly RunnerRequest[];
  readonly runnerId: string;
  /** Only bounded database work belongs in this callback. Mutations must use the current lease fence. */
  readonly withLease: WithSellerTransaction;
}

const resultSchema = Schema.Struct({
  pending: Schema.Boolean,
  recoveryFenceCommitted: Schema.optionalKey(Schema.Boolean),
  wakeAtMs: Schema.optionalKey(Schema.Finite),
});
export type RunnerStepResult = typeof resultSchema.Type;
type RunnerStep<E, R> = (input: RunnerStepInput) => Effect.Effect<RunnerStepResult, E, R>;

export interface RunnerSteps<E, R = never> {
  readonly buildRequestedLanes: RunnerStep<E, R>;
  readonly catchUp: RunnerStep<E, R>;
  readonly plan: RunnerStep<E, R>;
  readonly reconcile: RunnerStep<E, R>;
  /** Report recoveryFenceCommitted only after the transaction installing the fence commits. */
  readonly recover: RunnerStep<E, R>;
  readonly retire: RunnerStep<E, R>;
}

const unavailable = (reason: string) =>
  new CoreSearchProjectionUnavailable({ code: 'core_search_projection_unavailable', reason });

const checkResult = (result: RunnerStepResult) =>
  Schema.is(resultSchema)(result)
    ? Effect.succeed(result)
    : Effect.fail(unavailable('Projection runner step returned an invalid result'));

const checkStep =
  <E, R>(run: RunnerStep<E, R>): RunnerStep<E | ProjectionUnavailable, R> =>
  (input) =>
    Effect.suspend(() => {
      const effect = run(input);
      if (!Effect.isEffect(effect)) {
        return Effect.fail(unavailable('Projection runner step did not return an Effect'));
      }
      return effect.pipe(Effect.flatMap(checkResult));
    });

// Effect cannot inspect E or R at runtime. The caller supplies those types for the injected configuration.
export const RunnerStepsSchema = <E, R>() => {
  const functionSchema = Schema.instanceOf(Function);
  const callable = Schema.declare<RunnerStep<E | ProjectionUnavailable, R>>(
    (value): value is RunnerStep<E | ProjectionUnavailable, R> => Schema.is(functionSchema)(value),
  );
  const step = callable.pipe(
    Schema.decodeTo(callable, {
      decode: SchemaGetter.transform(checkStep),
      encode: SchemaGetter.transform((run) => run),
    }),
  );
  return Schema.Struct({
    buildRequestedLanes: step,
    catchUp: step,
    plan: step,
    reconcile: step,
    recover: step,
    retire: step,
  });
};

export interface RunnerStore {
  /** Lease-fenced acknowledgement of exactly the processed IDs, not the current snapshot. */
  readonly acknowledge: (input: {
    requestIds: readonly string[];
    runnerId: string;
  }) => Effect.Effect<void, InstanceType<typeof CoreSearchProjectionUnavailable>>;
  /** Wraps the scoped claimRunnerLease routine; no returned row means another delivery owns it. */
  readonly claimLease: (input: {
    leaseDurationMs: number;
    runnerId: string;
  }) => Effect.Effect<boolean, InstanceType<typeof CoreSearchProjectionUnavailable>>;
  /** Read the durable request snapshot and hold the verified lease row lock through this transaction. */
  readonly readRequests: (
    runnerId: string,
  ) => Effect.Effect<readonly RunnerRequest[], InstanceType<typeof CoreSearchProjectionUnavailable>>;
  /**
   * Seller-fenced release at the end of a delivery. It reads the queue and the latched due time under the
   * runner row lock, so an admission or notice that committed before it is seen; none when another delivery
   * has taken the lease over and therefore owns the continuation.
   */
  readonly release: (
    runnerId: string,
  ) => Effect.Effect<
    Option.Option<{ readonly dueAtMs: number | null; readonly pending: boolean }>,
    ProjectionUnavailable
  >;
  /** Move these outstanding IDs to the tail of the current locked queue in relative order. */
  readonly rotateEnrollment: (input: {
    requestIds: readonly string[];
    runnerId: string;
  }) => Effect.Effect<void, ProjectionUnavailable>;
}

type RunnerScope = Omit<OutboxWorkerLegalEntityScope, 'completionPublisher'>;
type SellerIdentity = Omit<RunnerScope, 'routineInvoker'>;
type ScopeFailure = ProjectionUnavailable | OutboxWorkerLegalEntityScopeError;
type WithSellerTransaction = <A, E, R>(
  work: (scope: RunnerScope, store: RunnerStore) => Effect.Effect<A, E, R>,
) => Effect.Effect<A, ScopeFailure | E, R>;

export class RunnerStoreService extends Context.Service<
  RunnerStoreService,
  { readonly forScope: (scope: RunnerScope) => RunnerStore }
>()('@app/commerce-search/projection/runner/run/RunnerStoreService') {}

interface RunnerOptions<E, R> {
  readonly context: OutboxWorkerHandlerContext;
  readonly leaseDurationMs: number;
  readonly maxDeferralMs: number;
  readonly scoped: (scope: SellerIdentity) => RunnerSteps<E, R>;
  readonly sellingLegalEntityId: string;
}

const budgetFraction = 0.6;
const pendingDelayMs = 1000;
const idleDelayMs = 30_000;

const withSellerTransaction = (
  forEachScope: OutboxWorkerLegalEntityScopeFanoutService['forEachScope'],
  context: OutboxWorkerHandlerContext,
  sellerId: string,
  forScope: (scope: RunnerScope) => RunnerStore,
): WithSellerTransaction =>
  Effect.fn('CommerceSearch.withProjectionSellerTransaction')(function* transaction(work) {
    const result = yield* Ref.make<Option.Option<Effect.Success<ReturnType<typeof work>>>>(Option.none());
    yield* forEachScope(context, ({ legalEntityId, routineInvoker, tenantId }) => {
      if (canonicalSliceUuid(legalEntityId) !== canonicalSliceUuid(sellerId)) {
        return Effect.void;
      }
      const scope = { legalEntityId, routineInvoker, tenantId };
      return work(scope, forScope(scope)).pipe(Effect.flatMap((value) => Ref.set(result, Option.some(value))));
    });
    const selected = yield* Ref.get(result);
    if (Option.isNone(selected)) {
      return yield* unavailable('Projection delivery could not obtain the requested seller scope');
    }
    return selected.value;
  });

const canCompleteEnrollment = (requestIds: readonly string[], requests: readonly RunnerRequest[]) => {
  const completed = new Set(requestIds);
  return (
    completed.size === requestIds.length &&
    requests.length === completed.size &&
    requests.every(({ requestId }) => completed.has(requestId))
  );
};

const guardLease =
  (
    transaction: WithSellerTransaction,
    runnerId: string,
    blocked: (requests: readonly RunnerRequest[]) => boolean,
    recoveryQueued: ProjectionUnavailable,
  ): WithSellerTransaction =>
  <A, E, R>(work: (scope: RunnerScope, store: RunnerStore) => Effect.Effect<A, E, R>) =>
    transaction((scope, store) =>
      store
        .readRequests(runnerId)
        .pipe(
          Effect.flatMap((queued): Effect.Effect<A, E | ProjectionUnavailable, R> =>
            blocked(queued) ? Effect.fail(recoveryQueued) : work(scope, store),
          ),
        ),
    );

interface EnrollmentCompletion {
  apply: Parameters<RunnerStepInput['completeEnrollment']>[1];
  requestIds: readonly string[];
}

const registerEnrollment =
  (
    completion: Ref.Ref<Option.Option<EnrollmentCompletion>>,
    requests: readonly RunnerRequest[],
  ): RunnerStepInput['completeEnrollment'] =>
  (requestIds, apply) =>
    Ref.modify(
      completion,
      (
        registered: Option.Option<EnrollmentCompletion>,
      ): [Effect.Effect<void, ProjectionUnavailable>, Option.Option<EnrollmentCompletion>] =>
        requestIds.length > 0 && Option.isNone(registered) && canCompleteEnrollment(requestIds, requests)
          ? [Effect.void, Option.some({ apply, requestIds: [...requestIds] })]
          : [
              Effect.fail(unavailable('Projection enrollment tried to complete unrelated or repeated requests')),
              registered,
            ],
    ).pipe(Effect.flatten);

const commitEnrollment = (
  completion: Ref.Ref<Option.Option<EnrollmentCompletion>>,
  withLease: WithSellerTransaction,
  runnerId: string,
) =>
  Ref.get(completion).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: ({ apply, requestIds }) =>
          withLease((scope, store) => apply(scope).pipe(Effect.andThen(store.acknowledge({ requestIds, runnerId })))),
      }),
    ),
  );

const dispatchWake = Effect.fn('CommerceSearch.dispatchProjectionRunnerWake')(function* dispatchWake<E, R>(
  steps: RunnerSteps<E, R>,
  cycle: {
    deadlineMs: number;
    initialRequests: readonly RunnerRequest[];
    runnerId: string;
    transaction: WithSellerTransaction;
  },
) {
  const { deadlineMs, initialRequests, runnerId, transaction } = cycle;
  const recoveryQueued = unavailable('Projection runner yielded to a newly queued recovery');
  let fencedRecoveryIds = new Set<string>();
  const hasUnfencedRecovery = (requests: readonly RunnerRequest[]) =>
    requests.some(({ request, requestId }) => request.kind === 'RECOVER' && !fencedRecoveryIds.has(requestId));
  const outcome = yield* Ref.make<RunnerStepResult>({ pending: false });
  const readRequests = transaction((_scope, store) => store.readRequests(runnerId));
  const markPending = Ref.update(outcome, (state) => ({ ...state, pending: true }));
  const withinTurn = Effect.fn('CommerceSearch.projectionRunnerTurn')(function* withinTurn<A, F, S>(
    until: number,
    action: Effect.Effect<A, F, S>,
  ) {
    const remaining = until - (yield* Clock.currentTimeMillis);
    const attempt = remaining > 0 ? yield* action.pipe(Effect.timeoutOption(remaining)) : Option.none();
    if (Option.isNone(attempt)) {
      yield* markPending;
    }
    return attempt;
  });
  const dispatch = Effect.fn('CommerceSearch.dispatchProjectionRunnerStep')(function* dispatch(
    run: RunnerStep<E, R>,
    requests: readonly RunnerRequest[],
    turnDeadline: number,
    kind: RequestSearchProjectionWorkPayload['kind'] | null,
  ) {
    const requested = kind === null ? [] : requests.filter(({ request }) => request.kind === kind);
    const withLease = guardLease(
      transaction,
      runnerId,
      kind === 'RECOVER' ? () => false : hasUnfencedRecovery,
      recoveryQueued,
    );
    const completion = yield* Ref.make<Option.Option<EnrollmentCompletion>>(Option.none());
    const completeEnrollment = registerEnrollment(completion, kind === 'ENROLL' ? requested : []);
    if (kind === 'ENROLL') {
      yield* withLease((_scope, store) =>
        store.rotateEnrollment({ requestIds: requested.map(({ requestId }) => requestId), runnerId }),
      );
    }
    if ((yield* Clock.currentTimeMillis) >= turnDeadline) {
      yield* markPending;
      return { pending: true };
    }
    const outstanding = new Set(requested.map(({ requestId }) => requestId));
    const completeRebuild = Effect.fnUntraced(function* completeRebuild(ids: readonly string[]) {
      const requestIds = [...new Set(ids)];
      if (
        kind !== 'REBUILD' ||
        requestIds.length === 0 ||
        requestIds.length !== ids.length ||
        requestIds.some((id) => !outstanding.has(id))
      ) {
        return yield* unavailable('Projection rebuild tried to complete unrelated or repeated requests');
      }
      yield* withLease((_scope, store) => store.acknowledge({ requestIds, runnerId }));
      for (const id of requestIds) {
        outstanding.delete(id);
      }
      return yield* Effect.void;
    });
    const result = yield* checkStep(run)({
      completeEnrollment,
      completeRebuild,
      deadlineMs: turnDeadline,
      requests: requested,
      runnerId,
      withLease,
    });
    yield* commitEnrollment(completion, withLease, runnerId);
    if (
      kind !== 'ENROLL' &&
      !result.pending &&
      (kind !== 'RECOVER' || result.recoveryFenceCommitted === true) &&
      outstanding.size > 0
    ) {
      yield* withLease((_scope, store) => store.acknowledge({ requestIds: [...outstanding], runnerId }));
    }
    yield* Ref.update(outcome, (state) => ({
      pending: state.pending || result.pending,
      wakeAtMs: Math.min(state.wakeAtMs ?? Infinity, result.wakeAtMs ?? Infinity),
    }));
    return result;
  });
  const readOrdinaryRequests = readRequests.pipe(
    Effect.filterOrFail(
      (queued) => !hasUnfencedRecovery(queued),
      () => recoveryQueued,
    ),
  );
  const work = Effect.gen(function* work() {
    // Reserve turns for serving checks, enrollment, rebuild, reconciliation and retirement.
    let now = yield* Clock.currentTimeMillis;
    let turn = Math.floor((deadlineMs - now) / 5);
    const recoveries = initialRequests.filter(({ request }) => request.kind === 'RECOVER');
    if (recoveries.length > 0) {
      const recovery = yield* withinTurn(deadlineMs, dispatch(steps.recover, recoveries, deadlineMs, 'RECOVER'));
      if (Option.getOrUndefined(recovery)?.recoveryFenceCommitted !== true) {
        yield* markPending;
        return;
      }
      fencedRecoveryIds = new Set(recoveries.map(({ requestId }) => requestId));
      now = yield* Clock.currentTimeMillis;
      turn = Math.floor((deadlineMs - now) / 5);
    }
    const catchUpDeadline = now + turn;
    const servingSnapshot = recoveries.length === 0 ? Effect.succeed(initialRequests) : readOrdinaryRequests;
    yield* withinTurn(
      catchUpDeadline,
      servingSnapshot.pipe(Effect.flatMap((queued) => dispatch(steps.catchUp, queued, catchUpDeadline, null))),
    );

    const planDeadline = now + 2 * turn;
    const plan = Effect.gen(function* plan() {
      const queued = yield* readOrdinaryRequests;
      const enrollments = queued.flatMap((entry) =>
        entry.request.kind === 'ENROLL' ? [{ ...entry, request: entry.request }] : [],
      );
      const units = groupEnrollments(enrollments, ({ request }) => request);
      let index = 0;
      const nextUnit = Effect.gen(function* nextUnit() {
        const started = yield* Clock.currentTimeMillis;
        const unit = units[index];
        if (unit === undefined || started >= planDeadline) {
          yield* markPending;
          return false;
        }
        const result = yield* dispatch(steps.plan, unit, planDeadline, 'ENROLL');
        // Leave the next group at the head for the next wake when this group could not resolve.
        return !result.pending;
      });
      yield* Effect.whileLoop({
        body: () => nextUnit,
        step: (keepGoing) => {
          index = keepGoing ? index + 1 : units.length;
        },
        while: () => index < units.length,
      });
    });
    yield* withinTurn(planDeadline, plan);

    const ordinary = (run: RunnerStep<E, R>, until: number, kind: RequestSearchProjectionWorkPayload['kind']) =>
      withinTurn(until, readOrdinaryRequests.pipe(Effect.flatMap(() => dispatch(run, initialRequests, until, kind))));
    yield* ordinary(steps.buildRequestedLanes, now + 3 * turn, 'REBUILD');
    yield* ordinary(steps.reconcile, now + 4 * turn, 'RECONCILE');
    yield* ordinary(steps.retire, deadlineMs, 'RETIRE');
    const queued = yield* readRequests;
    if (queued.length > 0) {
      yield* markPending;
    }
  });
  yield* withinTurn(
    deadlineMs,
    work.pipe(
      Effect.catchIf(
        (error) => error === recoveryQueued,
        () => markPending,
      ),
    ),
  );
  return yield* Ref.get(outcome);
});

/**
 * The delivery's runner key orders by its message sequence, then its delivery, as fixed-width text. A
 * released seller lease passes only to a newer key, so each new admission wakes the seller at once and a
 * superseded continuation completes on its next wake instead of deferring beside the newer one.
 */
const runnerKey = ({ deliveryId, tenantSequenceNo }: OutboxWorkerHandlerContext) =>
  `${tenantSequenceNo.toString().padStart(19, '0')}:${deliveryId}`;

const runScope = Effect.fn('CommerceSearch.runProjectionSellerScope')(function* runScope<E, R>(
  options: RunnerOptions<E, R>,
  transaction: WithSellerTransaction,
) {
  const runnerId = runnerKey(options.context);
  const deadline = yield* Deferred.make<number>();
  const preflight = yield* transaction(
    Effect.fn('CommerceSearch.claimProjectionSellerLease')(function* claimLease(scope, store) {
      const claimStartMs = yield* Clock.currentTimeMillis;
      const deadlineMs = claimStartMs + Math.floor(options.leaseDurationMs * budgetFraction);
      yield* Deferred.succeed(deadline, deadlineMs);
      const claimed = yield* store.claimLease({ leaseDurationMs: options.leaseDurationMs, runnerId });
      if (!claimed) {
        return null;
      }
      const requests = yield* store.readRequests(runnerId);
      return { deadlineMs, legalEntityId: scope.legalEntityId, requests, tenantId: scope.tenantId };
    }),
  ).pipe(Effect.forkChild);
  const watchdog = Deferred.await(deadline).pipe(
    Effect.flatMap((until) =>
      Clock.currentTimeMillis.pipe(Effect.flatMap((now) => Effect.sleep(Math.max(0, until - now)))),
    ),
    Effect.as(Option.none()),
  );
  // Wait for interrupted transaction cleanup before computing the next wake.
  const claim = yield* Fiber.join(preflight).pipe(
    Effect.map(Option.some),
    Effect.raceFirst(watchdog),
    Effect.ensuring(Fiber.interrupt(preflight)),
  );
  if (Option.isNone(claim)) {
    return Option.some<RunnerStepResult>({ pending: true });
  }
  if (claim.value === null) {
    return Option.none();
  }
  const { deadlineMs, legalEntityId, requests, tenantId } = claim.value;
  const steps = options.scoped({ legalEntityId, tenantId });
  const outcome = yield* dispatchWake(steps, { deadlineMs, initialRequests: requests, runnerId, transaction });
  const released = yield* transaction((_scope, store) => store.release(runnerId));
  return released.pipe(
    Option.map(({ dueAtMs, pending }): RunnerStepResult => ({
      pending: outcome.pending || pending,
      wakeAtMs: Math.min(outcome.wakeAtMs ?? Infinity, dueAtMs ?? Infinity),
    })),
  );
});

/**
 * A verified seller-scoped delivery is a wake, never an admission: the governed action enqueued its
 * request in the action transaction, so a redelivered or deferred payload cannot recreate acknowledged
 * work. A delivery that cannot claim the lease completes: a live owner's release sees its request, and a
 * released lease held by a newer delivery belongs to that delivery's continuation. The lease owner releases
 * its lease and defers itself to the earliest of its own due time, the latched reconciliation due time a
 * notice may have advanced, and a short wake for queued work.
 */
export const runDiscoveryProjection = Effect.fn('CommerceSearch.runDiscoveryProjection')(
  function* runDiscoveryProjection<E, R>(options: RunnerOptions<E, R>) {
    const fanout = yield* OutboxWorkerLegalEntityScopeFanout;
    const stores = yield* RunnerStoreService;
    const transaction = withSellerTransaction(
      fanout.forEachScope,
      options.context,
      options.sellingLegalEntityId,
      stores.forScope,
    );
    const wake = yield* runScope(options, transaction);
    if (Option.isNone(wake)) {
      return yield* Effect.void;
    }
    const now = yield* Clock.currentTimeMillis;
    const floor = Math.min(pendingDelayMs, options.maxDeferralMs);
    const boundary = wake.value.wakeAtMs ?? Infinity;
    const delay = Math.min(
      options.maxDeferralMs,
      wake.value.pending ? pendingDelayMs : idleDelayMs,
      Math.max(floor, boundary - now),
    );
    return yield* new OutboxWorkerDeferred({ wakeAtMs: Math.floor(now + delay) });
  },
);
