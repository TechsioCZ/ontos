import { Effect } from 'effect';

/**
 * The one place where the sweep names its Tenant and Legal Entity in the logs: everything run inside carries them, so no
 * statement of a log record repeats them.
 */
export const inSweepLogContext =
  (identity: { readonly legalEntityId?: string; readonly tenantId: string }) =>
  <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    effect.pipe(Effect.annotateLogs(identity));
