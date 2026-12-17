import {
  CoreSearchProjectionStore,
  makeCoreSearchProjectionStoreLive,
  resolveCoreSearchStructuredProfile,
} from '@app/core-runtime';
import type {
  CoreSearchProjectionRegistration,
  CoreSearchProjectionStoreService,
  OutboxWorkerHandlerContext,
} from '@app/core-runtime';
import { CoreSearchCatchUpStore } from '@app/core-runtime/search/catch-up/contracts';
import type { CoreSearchCatchUpStoreService } from '@app/core-runtime/search/catch-up/contracts';
import { makeCoreSearchCatchUpLive } from '@app/core-runtime/search/catch-up/live';
import type { CzechMorphologyDictionaryLive } from '@app/core-runtime/search/lexical/morphology/live';
import { Clock, Context, Effect, Layer, Result } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { CommerceSearchCapabilities } from '../../capabilities/registry.ts';
import { decodeLaneWork } from '../lane-build/descriptor.ts';
import type { RunStateService } from '../run/run-state-service.ts';
import type { RunnerStepResult, RunnerSteps } from '../runner/run.ts';
import { buildGroupUnits } from './build.ts';
import type { GroupBuildPorts, GroupLease } from './build.ts';
import { catchUpGroupUnits } from './catch-up.ts';
import type { GroupCatchUpPorts } from './catch-up.ts';
import { desiredGroupUnits, groupOwnerReads, groupRegistration, groupUnavailable, groupUnitState } from './units.ts';
import type { GroupUnitRow } from './units.ts';

/*
 * The group units in the seller runner's turn (D26 design section 4): their builds in the rebuild slot after the
 * Product lane builds, their catch-up in the catch-up slot after the Product lanes, each until its slot's deadline.
 * A group failure never fails the Product work of the same slot: it is logged and retried at the next idle turn.
 */

type StepInput = Parameters<RunnerSteps<never>['catchUp']>[0];

const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

type StoreLayers = ReturnType<typeof makeCoreSearchProjectionStoreLive> | ReturnType<typeof makeCoreSearchCatchUpLive>;
type StoreServices = Layer.Services<StoreLayers> | Layer.Success<typeof CzechMorphologyDictionaryLive>;

/** The Core stores of one group unit, bound to that unit's registration over the worker's Core database. */
export class GroupUnitStores extends Context.Service<
  GroupUnitStores,
  {
    readonly forRegistration: (registration: CoreSearchProjectionRegistration) => Effect.Effect<{
      readonly catchUp: CoreSearchCatchUpStoreService;
      readonly projection: CoreSearchProjectionStoreService;
    }>;
  }
>()('@app/commerce-search/projection/groups/runner/GroupUnitStores') {}

export const GroupUnitStoresLive = Layer.effect(
  GroupUnitStores,
  Effect.gen(function* makeGroupUnitStores() {
    const services = yield* Effect.context<StoreServices>();
    return {
      forRegistration: (registration) =>
        Effect.scoped(
          Layer.build(
            Layer.merge(makeCoreSearchProjectionStoreLive([registration]), makeCoreSearchCatchUpLive([registration])),
          ),
        ).pipe(
          Effect.map((built) => ({
            catchUp: Context.get(built, CoreSearchCatchUpStore),
            projection: Context.get(built, CoreSearchProjectionStore),
          })),
          Effect.provideContext(services),
        ),
    };
  }),
);

export interface GroupRunnerDelivery {
  readonly capabilities: CommerceSearchCapabilities['Service'];
  readonly context: OutboxWorkerHandlerContext;
  readonly runState: RunStateService['Service'];
  readonly seller: { readonly legalEntityId: string; readonly tenantId: string };
  readonly stores: GroupUnitStores['Service'];
}

/** The leased seller transactions of one step, as the group work uses them. */
const leasedOf =
  ({ runnerId, withLease }: Pick<StepInput, 'runnerId' | 'withLease'>): GroupLease =>
  (work) =>
    withLease((scope) =>
      work({ owners: groupOwnerReads(scope.routineInvoker), state: groupUnitState(scope.routineInvoker, runnerId) }),
    ).pipe(
      Effect.catchTag('OutboxWorkerLegalEntityScopeError', (cause) =>
        Effect.fail(groupUnavailable('The seller scope of the group work is unavailable', cause)),
      ),
    );

/** The unit's Core stores and its binding, resolved from the stored unit and the Tenant. */
const storeOf = Effect.fnUntraced(function* storeOf(delivery: GroupRunnerDelivery, row: GroupUnitRow) {
  const { registration, unit } = yield* groupRegistration(row, delivery.seller.tenantId);
  const binding = Result.getOrUndefined(resolveCoreSearchStructuredProfile(registration, unit));
  if (binding === undefined) {
    return yield* groupUnavailable('The group unit has no structured binding');
  }
  const stores = yield* delivery.stores.forRegistration(registration);
  return { ...stores, binding, unit };
});

const portsOf = (delivery: GroupRunnerDelivery, input: StepInput): GroupBuildPorts & GroupCatchUpPorts => ({
  context: delivery.context,
  leased: leasedOf(input),
  newId: crypto.uuidV4(),
  storeFor: (row) => storeOf(delivery, row),
});

/**
 * A group failure leaves the Product result of the slot alone. The next idle turn retries it: an owner or Core outage
 * must not keep the seller's runner waking every second.
 */
const deferred = (failure: { readonly _tag: string; readonly reason: string }) =>
  Effect.logWarning('commerce-search.group-turn-deferred').pipe(
    Effect.annotateLogs({ kind: failure._tag, reason: failure.reason }),
    Effect.as<RunnerStepResult>({ pending: false }),
  );

/** The Product result and the group result of one slot: pending if either is, woken at the earlier wake. */
const combined = (product: RunnerStepResult, group: RunnerStepResult): RunnerStepResult => {
  const wakeAtMs = Math.min(product.wakeAtMs ?? Infinity, group.wakeAtMs ?? Infinity);
  const pending = product.pending || group.pending;
  return Number.isFinite(wakeAtMs) ? { ...product, pending, wakeAtMs } : { ...product, pending };
};

/** One slot's group work after its Product work, only while the slot has time left; the two results combined. */
const after = Effect.fnUntraced(function* after(
  product: RunnerStepResult,
  deadlineMs: number,
  groups: Effect.Effect<RunnerStepResult, { readonly _tag: string; readonly reason: string }>,
) {
  if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
    return combined(product, { pending: true });
  }
  return combined(product, yield* groups.pipe(Effect.catch(deferred)));
});

/** The seller's lane work: its live slices and the Tenant's active configuration. */
const readLaneWork = (delivery: GroupRunnerDelivery, input: StepInput) =>
  input
    .withLease((scope) => delivery.runState.forScope(scope.routineInvoker).readLaneWork())
    .pipe(
      Effect.mapError((cause) => groupUnavailable('The lane work is unavailable', cause)),
      Effect.flatMap(decodeLaneWork),
    );

/** The rebuild slot's group work: the units the seller's lane work asks for, then their builds. */
export const groupBuildStep =
  (delivery: GroupRunnerDelivery) =>
  (input: StepInput, product: RunnerStepResult): Effect.Effect<RunnerStepResult> =>
    after(
      product,
      input.deadlineMs,
      readLaneWork(delivery, input).pipe(
        Effect.flatMap((work) =>
          desiredGroupUnits(delivery.capabilities, { tenantId: delivery.seller.tenantId, work }),
        ),
        Effect.flatMap((desired) =>
          buildGroupUnits(portsOf(delivery, input), { deadlineMs: input.deadlineMs, desired }),
        ),
      ),
    );

/** The catch-up slot's group work: one change read per owner, then each serving unit's covered change. */
export const groupCatchUpStep =
  (delivery: GroupRunnerDelivery) =>
  (input: StepInput, product: RunnerStepResult): Effect.Effect<RunnerStepResult> =>
    after(product, input.deadlineMs, catchUpGroupUnits(portsOf(delivery, input), { deadlineMs: input.deadlineMs }));

/**
 * RECOVER, once its fence committed: every live group unit of the seller rebuilds from empty, as its Product lanes do.
 * The units keep serving until their rebuilds activate.
 */
export const groupRecoverStep = (input: StepInput, product: RunnerStepResult): Effect.Effect<RunnerStepResult> =>
  product.recoveryFenceCommitted === true
    ? after(
        product,
        input.deadlineMs,
        leasedOf(input)(({ state }) => state.rebuildUnits()).pipe(Effect.as({ pending: false })),
      )
    : Effect.succeed(product);
