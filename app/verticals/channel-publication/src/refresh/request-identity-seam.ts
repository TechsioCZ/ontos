import { Effect } from 'effect';

/**
 * The one place where background work names its Tenant in the logs: everything run inside carries it, so no statement
 * of a log record repeats it.
 */
export const inTenantLogContext =
  (tenantId: string) =>
  <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    effect.pipe(Effect.annotateLogs({ tenantId }));
