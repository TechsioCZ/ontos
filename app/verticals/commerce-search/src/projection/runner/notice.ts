import type { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { OutboxWorkerLegalEntityScopeFanout } from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { Context, Effect, Option, Ref } from 'effect';

import { noteRunnerWake } from '../run/run-state.ts';

interface ContinuationWake {
  readonly legalEntityId: string;
  readonly tenantId: string;
  readonly wakeAtMs: number;
}

/**
 * The Core outbox primitive that brings the seller's existing projection continuation due no later than
 * wakeAtMs. It never publishes a message, never creates a delivery, and keeps an earlier requested wake
 * across a claim of the continuation and that claim's later deferral.
 */
export class ProjectionContinuationWake extends Context.Service<
  ProjectionContinuationWake,
  {
    readonly advance: (
      wake: ContinuationWake,
    ) => Effect.Effect<void, InstanceType<typeof CoreSearchProjectionUnavailable>>;
  }
>()('@app/commerce-search/projection/runner/notice/ProjectionContinuationWake') {}

/**
 * Notice intake on an owner topic: a notice is a hint, never proof and never a projection request. For
 * every verified seller with a runner it latches the reconciliation due time at now, so the next pass
 * reads current owner stamps, then asks Core to bring that seller's continuation forward. The hint
 * commits before the wake, so a continuation woken by it, or one releasing its lease, always sees it.
 */
export const recordDiscoveryNotice = Effect.fn('CommerceSearch.recordDiscoveryNotice')(function* record(
  context: OutboxWorkerHandlerContext,
) {
  const fanout = yield* OutboxWorkerLegalEntityScopeFanout;
  const continuation = yield* ProjectionContinuationWake;
  const wakes = yield* Ref.make<readonly ContinuationWake[]>([]);
  yield* fanout.forEachScope(context, ({ legalEntityId, routineInvoker, tenantId }) =>
    noteRunnerWake(routineInvoker).pipe(
      Effect.flatMap((due) => {
        const wakeAtMs = Option.getOrNull(due);
        return wakeAtMs === null
          ? Effect.void
          : Ref.update(wakes, (noted) => [...noted, { legalEntityId, tenantId, wakeAtMs }]);
      }),
    ),
  );
  yield* Effect.forEach(yield* Ref.get(wakes), continuation.advance, { concurrency: 1, discard: true });
});
