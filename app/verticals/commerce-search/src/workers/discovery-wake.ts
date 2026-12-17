import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { OutboxWorkerLegalEntityScopeFanout } from '@app/core-runtime/outbox/worker';
import { Clock, Effect, Ref } from 'effect';

import { ProjectionContinuationWake } from '../projection/runner/notice.ts';

/**
 * Wake-only intake of an owner notice the group units follow (D26 design section 4, Content's publication and selection
 * notices): for every verified seller of the delivered Tenant it brings that seller's runner continuation forward to
 * now, so the group catch-up reads the owner's changes at the next turn. Unlike `recordDiscoveryNotice` it calls no
 * runner routine: the notice generation and the reconciliation due time stay as they are, so no Product lane is
 * re-enrolled and the Product reconciliation pass does not restart. The two Content observers will call it as their
 * handler.
 */
export const recordDiscoveryWake = Effect.fn('CommerceSearch.recordDiscoveryWake')(function* recordDiscoveryWake(
  context: OutboxWorkerHandlerContext,
) {
  const fanout = yield* OutboxWorkerLegalEntityScopeFanout;
  const continuation = yield* ProjectionContinuationWake;
  const sellers = yield* Ref.make<readonly { readonly legalEntityId: string; readonly tenantId: string }[]>([]);
  yield* fanout.forEachScope(context, ({ legalEntityId, tenantId }) =>
    Ref.update(sellers, (known) => [...known, { legalEntityId, tenantId }]),
  );
  const wakeAtMs = yield* Clock.currentTimeMillis;
  yield* Effect.forEach(yield* Ref.get(sellers), (seller) => continuation.advance({ ...seller, wakeAtMs }), {
    concurrency: 1,
    discard: true,
  });
});
