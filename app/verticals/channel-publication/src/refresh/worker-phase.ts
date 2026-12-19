import { OutboxWorkerTenantScope } from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerHandlerContext, OutboxWorkerTenantScopeError } from '@app/core-runtime/outbox/worker';
import { Effect, Option, Ref } from 'effect';

import type { ChannelPublicationDatabase } from '../database/client.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';
import type { TenantPhase } from './batch.ts';
import { inTenantTransaction } from './tenant-transaction.ts';

/** What a verified phase can fail with beside the phase itself. */
type PhaseFailure =
  | Effect.Error<ReturnType<typeof inTenantTransaction<never, never, never>>>
  | OutboxWorkerTenantScopeError;

/**
 * A worker phase under Core's verified Tenant scope: Core checks the attested context, the composition and the Tenant's
 * status, and holds that authority while the module's own transaction runs. It does not check that the delivery's claim
 * is still live; the attempt's fencing token does. The scope answers nothing, so the value leaves through a Ref.
 */
const runVerified = Effect.fn('RefreshWorker.verifiedPhase')(function* runVerified<Value, Failure, Requirements>(
  context: OutboxWorkerHandlerContext,
  phase: (transaction: LifecycleTransaction) => Effect.Effect<Value, Failure, Requirements>,
) {
  const scope = yield* OutboxWorkerTenantScope;
  const result = yield* Ref.make(Option.none<Value>());
  const observe = () =>
    inTenantTransaction(context.tenantId, phase).pipe(Effect.flatMap((value) => Ref.set(result, Option.some(value))));
  yield* scope.run(context, observe);
  const found = yield* Ref.get(result);
  return yield* Option.match(found, {
    onNone: () => Effect.die('the Tenant scope completed without running its phase'),
    onSome: (value) => Effect.succeed(value),
  });
});

export const verifiedTenantPhase =
  (
    context: OutboxWorkerHandlerContext,
  ): TenantPhase<PhaseFailure, ChannelPublicationDatabase | OutboxWorkerTenantScope> =>
  (phase) =>
    runVerified(context, phase);
