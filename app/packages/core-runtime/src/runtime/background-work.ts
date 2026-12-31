import { Config, Effect } from 'effect';
import type { Scope } from 'effect';

/**
 * Whether this process runs the deployment's background work: sweeps, relays, reconciliation and matching loops.
 * The app host sets `ONTOS_BACKGROUND_WORK=false` in the further processes of a set that serves the same units
 * (scripts/zerops/app-host.mts); any other process runs it. A unit that runs in both owner processes runs its loops
 * twice there, as every unit does while two releases overlap, so a loop must claim its rows or only delete expired ones.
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
