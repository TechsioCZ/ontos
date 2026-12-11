import { Config, Effect } from 'effect';
import type { Scope } from 'effect';

/**
 * Whether this process runs the deployment's background work: sweeps, relays, reconciliation and matching loops.
 * The app host serves HTTP from several processes of the same units (scripts/zerops/app-host.mts) and sets
 * `ONTOS_BACKGROUND_WORK=false` in all of them but one, so each loop runs exactly once; any other host runs it.
 */
export const runsBackgroundWork = Config.Boolean('ONTOS_BACKGROUND_WORK').pipe(Config.withDefault(true));

/** Forks a background loop into the current scope when this process runs the background work; otherwise nothing. */
export const forkBackgroundWork = Effect.fn('BackgroundWork.fork')(function* forkBackgroundWork<
  Value,
  Failure,
  Requirements,
>(work: Effect.Effect<Value, Failure, Requirements>): Effect.fn.Return<void, never, Requirements | Scope.Scope> {
  if (yield* runsBackgroundWork.pipe(Effect.orDie)) {
    yield* Effect.forkScoped(work);
  }
});
