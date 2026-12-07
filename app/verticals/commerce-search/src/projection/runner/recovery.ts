import type { CoreSearchProjectionUnavailable, OutboxWorkerLegalEntityScopeError } from '@app/core-runtime';
import { Clock, Effect, Option, Result } from 'effect';

import { rebuildDiscoveryLane } from '../run/rebuild.ts';
import type { ClaimedDiscoveryRun, DiscoveryRebuildPorts } from '../run/rebuild.ts';
import type { RunState } from '../run/run-state.ts';

import type { RunnerRequest, RunnerStepResult, RunnerSteps } from './run.ts';

type StepInput = Parameters<RunnerSteps<never>['recover']>[0];
interface RecoveryInput {
  readonly deadlineMs: number;
  readonly requests: readonly RunnerRequest[];
  readonly runnerId: string;
  readonly withLease: StepInput['withLease'];
}
type Scope = Parameters<Parameters<StepInput['withLease']>[0]>[0];
type RecoveryFailure = Effect.Error<ReturnType<RunState['recoverSeller']>>;
type LeaseFailure = InstanceType<typeof CoreSearchProjectionUnavailable> | OutboxWorkerLegalEntityScopeError;
type Failure = Effect.Error<ReturnType<typeof rebuildDiscoveryLane>>;

export interface DiscoveryRecoveryPorts {
  /** Request a fresh claimable lane if needed; resume only a claim at the current seller epoch. */
  readonly claim: (
    scope: Scope,
    input: {
      readonly runnerId: string;
      readonly sliceId: string;
    },
  ) => Effect.Effect<Option.Option<{ readonly phase: 'BUILD' | 'SEALED'; readonly run: ClaimedDiscoveryRun }>, Failure>;
  /** Promote the exact sealed generation, or confirm its exact replay under the current epoch. */
  readonly publish: (
    scope: Scope,
    input: { readonly run: ClaimedDiscoveryRun; readonly sliceId: string },
  ) => Effect.Effect<boolean, Failure>;
  /** Enumerate still-enrolled slices needing publication at the current committed seller epoch. */
  readonly readPendingSlices: (scope: Scope) => Effect.Effect<readonly string[], Failure>;
  readonly rebuild: DiscoveryRebuildPorts;
  readonly state: Pick<RunState, 'recoverSeller'>;
}

export const recoverDiscoveryScope: (
  input: RecoveryInput,
  ports: DiscoveryRecoveryPorts,
) => Effect.Effect<RunnerStepResult, Failure | LeaseFailure | RecoveryFailure> = Effect.fn(
  'CommerceSearch.recoverDiscoveryScope',
)(function* recover(
  input: RecoveryInput,
  ports: DiscoveryRecoveryPorts,
): Effect.fn.Return<RunnerStepResult, Failure | LeaseFailure | RecoveryFailure> {
  const requestIds = input.requests.flatMap(({ request, requestId }) =>
    request.kind === 'RECOVER' ? [requestId] : [],
  );
  if (requestIds.length === 0) {
    return { pending: false };
  }
  const { deadlineMs, runnerId, withLease } = input;
  yield* Effect.forEach(new Set(requestIds), (requestId) => withLease(() => ports.state.recoverSeller({ requestId })), {
    concurrency: 1,
    discard: true,
  });
  const slices = yield* withLease(ports.readPendingSlices);
  const rebuild = Effect.fn('CommerceSearch.rebuildRecoveryLane')(function* rebuild(sliceId: string) {
    if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
      return false;
    }
    const run = yield* withLease((scope) => ports.claim(scope, { runnerId, sliceId }));
    if (Option.isNone(run) || run.value.run.runnerId !== runnerId) {
      return false;
    }
    const work = run.value;
    if (work.phase === 'BUILD' && (yield* rebuildDiscoveryLane(work.run, ports.rebuild)) !== 'ACTIVATED') {
      return false;
    }
    return yield* withLease((scope) => ports.publish(scope, { run: work.run, sliceId }));
  });
  const outcomes = yield* Effect.forEach(new Set(slices), (sliceId) => Effect.result(rebuild(sliceId)), {
    concurrency: 1,
  });
  return {
    pending: !outcomes.every((outcome) => Result.isSuccess(outcome) && outcome.success),
    recoveryFenceCommitted: true,
  };
});
