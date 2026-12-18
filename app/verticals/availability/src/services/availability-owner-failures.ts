import type { CallOutcome } from '@app/core-runtime/sdk';
import { Effect, Match } from 'effect';

import {
  AvailabilityOwnerEvidenceUnavailable,
  AvailabilityOwnerEvidenceUnverifiable,
} from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';

const withCause = <Failure extends object>(failure: Failure, cause: unknown) => {
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/** One owner's evidence failures, and how a call to it that answered nothing usable becomes one of them. */
export const ownerFailures = (owner: AvailabilityOwnerFailure['owner']) => {
  const unavailable = (cause: unknown) => withCause(new AvailabilityOwnerEvidenceUnavailable({ owner }), cause);
  const unverifiable = (cause: unknown) => withCause(new AvailabilityOwnerEvidenceUnverifiable({ owner }), cause);
  return {
    answerOf: <Value>(outcome: CallOutcome<Value>): Effect.Effect<Value, AvailabilityOwnerFailure> =>
      Match.valueTags(outcome, {
        Forbidden: (refusal) => Effect.fail(unavailable(refusal)),
        NotFound: (absence) => Effect.fail(unverifiable(absence)),
        Ok: ({ value }) => Effect.succeed(value),
        Rejected: (rejection) => Effect.fail(unverifiable(rejection)),
        Unavailable: (outage) => Effect.fail(unavailable(outage)),
      }),
    unavailable,
    unverifiable,
  };
};
