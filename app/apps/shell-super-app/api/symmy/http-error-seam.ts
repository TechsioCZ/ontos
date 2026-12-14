import { Cause, Effect } from 'effect';

import { symmyCommitUnresolvedProblem } from './contract.ts';

const logUnresolved = (failure: string) =>
  Effect.logWarning('Symmy admission outcome unresolved').pipe(Effect.annotateLogs({ failure }));

export const failSymmyAdmissionUnresolved = (failure: string) =>
  logUnresolved(failure).pipe(Effect.andThen(Effect.fail(symmyCommitUnresolvedProblem)));

/**
 * The HTTP error seam of one sent admission call: it maps the call's typed failures and logs each unresolved one.
 * The Effect client also dies, rather than fails, on a declared status whose body is outside its contract, and such
 * a defect says nothing about whether the owner committed. The caller annotates the operation and the correlation
 * sent to the owner; nothing logged here holds a payload, key or credential.
 */
export const settleSymmyAdmission =
  <Failure extends { readonly _tag: string }, Problem>(problemOf: (failure: Failure) => Problem) =>
  <Value, Requirements>(
    effect: Effect.Effect<Value, Failure, Requirements>,
  ): Effect.Effect<Value, Problem | typeof symmyCommitUnresolvedProblem, Requirements> =>
    effect.pipe(
      Effect.tapError((failure) =>
        Object.is(problemOf(failure), symmyCommitUnresolvedProblem) ? logUnresolved(failure._tag) : Effect.void,
      ),
      Effect.mapError(problemOf),
      Effect.catchCauseIf(Cause.hasDies, (cause) =>
        // Defect values can hold the sent request and its credential. Only each reason's classification is logged.
        Effect.logError('Unexpected Symmy admission response defect', {
          reasons: cause.reasons.map((reason) => reason._tag),
        }).pipe(Effect.andThen(Effect.fail(symmyCommitUnresolvedProblem))),
      ),
    );
