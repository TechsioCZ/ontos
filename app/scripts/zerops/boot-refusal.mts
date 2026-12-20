import { Console, Duration, Effect, Schedule, Schema } from 'effect';

/**
 * A boot refusal a restart cannot change: dead Outbox deliveries only an operator resolves, or release access this
 * release cannot prove. The host does not exit on it: an exit made the platform restart the process, which met the
 * same refusal every few seconds while the deploy neither failed nor finished (DEV, 2026-12-20, one hour). Refused,
 * the host stays up and never ready, says why once a minute and checks again in place, so the boot goes on as soon as
 * the cause is resolved and the platform otherwise fails the deploy at its readiness limit (app/zerops.yaml) while the
 * running release keeps serving. `reason` is a host-authored literal; `detail` carries ids, codes and counts only.
 */
export class AppHostBootRefused extends Schema.TaggedError<AppHostBootRefused>()('AppHostBootRefused', {
  detail: Schema.String,
  reason: Schema.String,
}) {}

/** How long a refused boot waits before it checks the refusal again in place. */
export const BOOT_REFUSAL_RECHECK = Duration.minutes(1);

const isBootRefused = Schema.is(AppHostBootRefused);

/** The one line a refused boot prints every time it is refused, so the newest log window always holds the reason. */
export const bootRefusalLine = (refused: AppHostBootRefused): string =>
  `[app-host] BOOT REFUSED (${refused.reason}): ${refused.detail}. Composition not published. This container stays up and not ready and is not restarted; it checks again in ${String(Duration.toSeconds(BOOT_REFUSAL_RECHECK))} s and continues once the cause is resolved. While the refusal stands the platform fails this deploy at its readiness limit and the running release keeps serving.`;

/**
 * Runs one boot step and, while it is refused (`AppHostBootRefused`), prints why and runs it again in place after
 * `BOOT_REFUSAL_RECHECK`, never exiting. Any other failure fails the boot as before.
 */
export const untilBootAccepted = <Value, Failure, Requirements>(step: Effect.Effect<Value, Failure, Requirements>) =>
  step.pipe(
    Effect.tapError((problem) => (isBootRefused(problem) ? Console.error(bootRefusalLine(problem)) : Effect.void)),
    Effect.retry({ schedule: Schedule.spaced(BOOT_REFUSAL_RECHECK), while: isBootRefused }),
  );
