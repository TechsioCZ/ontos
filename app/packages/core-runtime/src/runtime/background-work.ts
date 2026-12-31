import { Config, Effect } from 'effect';
import type { Scope } from 'effect';

/**
 * Where the background work of an owner runs: sweeps, relays, reconciliation and matching loops. Each loop runs in one
 * process of a deployment. The app host (scripts/zerops/app-host.mts) sets `ONTOS_BACKGROUND_WORK=false` in the further
 * processes that serve the same units, and names in `ONTOS_BACKGROUND_WORK_ELSEWHERE` the owners a process serves whose
 * loops run in another one. Any other host runs every loop.
 */
const BackgroundWorkConfig = Config.all({
  elsewhere: Config.String('ONTOS_BACKGROUND_WORK_ELSEWHERE').pipe(Config.withDefault('')),
  here: Config.Boolean('ONTOS_BACKGROUND_WORK').pipe(Config.withDefault(true)),
});

/** Whether this process runs the background work of `owner`, its app id or its module key. */
export const runsBackgroundWork = (owner: string) =>
  BackgroundWorkConfig.pipe(Effect.map(({ elsewhere, here }) => here && !elsewhere.split(',').includes(owner)));

/** Forks a background loop of `owner` into the current scope when this process runs it; otherwise nothing. */
export const forkBackgroundWork = (owner: string) =>
  Effect.fn('BackgroundWork.fork')(function* forkBackgroundWorkOf<Value, Failure, Requirements>(
    work: Effect.Effect<Value, Failure, Requirements>,
  ): Effect.fn.Return<void, never, Requirements | Scope.Scope> {
    if (yield* runsBackgroundWork(owner).pipe(Effect.orDie)) {
      yield* Effect.forkScoped(work);
    }
  });
