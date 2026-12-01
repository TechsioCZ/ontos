import { Cause, Effect } from 'effect';

import { symmyCommitUnresolvedProblem } from './contract.ts';

/**
 * The HTTP error seam of one sent admission call. The Effect client dies, rather than fails, on a declared status
 * whose body is outside its contract, and such a defect says nothing about whether the owner committed.
 */
export const unresolvedAdmissionOnDefect = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value, Failure | typeof symmyCommitUnresolvedProblem, Requirements> =>
  effect.pipe(
    Effect.catchCauseIf(Cause.hasDies, (cause) =>
      // Defect values can hold the sent request and its credential. Only each reason's classification is logged.
      Effect.logError('Unexpected Symmy admission response defect', {
        reasons: cause.reasons.map((reason) => reason._tag),
      }).pipe(Effect.andThen(Effect.fail(symmyCommitUnresolvedProblem))),
    ),
  );
