import { Context, Effect } from 'effect';

export const OutboxStopping = Context.Reference<Effect.Effect<boolean>>('@app/core-runtime/outbox/OutboxStopping', {
  defaultValue: () => Effect.succeed(false),
});

export const PLANNED_STOP = 'Worker interrupted by planned stop; claim refunded';
