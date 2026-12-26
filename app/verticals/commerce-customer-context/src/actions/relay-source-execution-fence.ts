import { readScopedCurrentActionInvocation } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { openScopedSourceExecutionFence } from '@app/core-runtime/access/enforcement';
import { Effect } from 'effect';

/**
 * Opens Core's source execution fence of a relay's own admission, in its transaction (#2379). The message the relay queues is
 * worked by this module's source worker, whose registered calls name this invocation as their original admission, and Core
 * commits a registered owner Action only while that fence is open. Without it Privacy's bind and Communications' submit
 * answer a retryable failure for as long as the message is valid, and nothing is ever requested.
 */
export const openRelaySourceExecutionFence = Effect.fn('CommunicationRelay.openSourceExecutionFence')(
  function* openRelayFence(transaction: ScopedTransactionExecutor, scope: OperationalScope) {
    const { actionInvocationId } = yield* readScopedCurrentActionInvocation(transaction, scope);
    yield* openScopedSourceExecutionFence(transaction, actionInvocationId);
    return {};
  },
);
