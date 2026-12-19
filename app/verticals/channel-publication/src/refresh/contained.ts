import { Effect, Exit, Fiber } from 'effect';

/**
 * Runs the effect in a child fiber of its own and answers how it ended, a defect included. Interrupting the caller
 * interrupts it too.
 */
export const settled = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  effect.pipe(Effect.forkChild, Effect.flatMap(Fiber.await));

/** Logs a failure or defect of the effect, so it ends neither the loop nor another Tenant, target or feed. */
export const contained = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
  message: string,
) =>
  settled(effect).pipe(
    Effect.flatMap(
      Exit.match({
        onFailure: (cause) => Effect.logWarning(message, cause),
        onSuccess: () => Effect.void,
      }),
    ),
  );
