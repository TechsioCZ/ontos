import { Duration, Effect, Layer, Schedule } from 'effect';

import { StaffImpersonations } from './staff-impersonation-service.ts';
import { staffImpersonationEnabled } from './staff-impersonation-switch.ts';

const RETRY = Schedule.exponential('1 second').pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(duration.pipe(Duration.min(Duration.minutes(1))))),
);

/** Ends every staff session still open while the switch is off; with it on, touches nothing. */
export const endSwitchedOffStaffSessions = Effect.gen(function* endSwitchedOff() {
  if (yield* staffImpersonationEnabled) {
    return;
  }
  const ended = yield* (yield* StaffImpersonations).endAll('SWITCHED_OFF');
  if (ended > 0) {
    yield* Effect.logWarning('Staff sessions acting as customers were ended: the feature is switched off', { ended });
  }
}).pipe(Effect.withSpan('StaffImpersonation.endSwitchedOff'));

/** Runs once per boot, beside the serving: an unreachable realm database is asked again until it answers. */
export const StaffImpersonationOffLive = Layer.effectDiscard(
  endSwitchedOffStaffSessions.pipe(
    Effect.tapError((failure) => Effect.logWarning('Open staff sessions could not be ended yet', failure)),
    Effect.retry(RETRY),
    Effect.forkScoped,
  ),
);
