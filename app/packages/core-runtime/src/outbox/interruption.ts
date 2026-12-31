import { Context, Effect } from 'effect';

export const OutboxStopping = Context.Reference<Effect.Effect<boolean>>('@app/core-runtime/outbox/OutboxStopping', {
  defaultValue: () => Effect.succeed(false),
});

// These handlers can mutate a provider outside the owner's transaction. Only the owner can reconcile
// a prepared payment or message with provider evidence; a lost claim is not evidence of refusal.
export const PROVIDER_EFFECT_WORKERS = [
  'communications.core.prepare-message-handoff',
  'payment.core.execute-gateway-operation',
  'payment.core.recover-gateway-operation',
];
export const UNKNOWN_OUTCOME = 'Provider outcome unknown; reconcile owner evidence before explicit resolution';
export const PLANNED_STOP = 'Worker interrupted by planned stop; claim refunded';
