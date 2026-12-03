import { Cause, Effect, Predicate, Schema } from 'effect';

/** A type tag or error code; free text, which may quote the request, is not one. */
const VocabularySchema = Schema.String.check(Schema.isPattern(/^[A-Za-z][\w.-]{0,119}$/u));
const isVocabulary = Schema.is(VocabularySchema);

const memberOf = <Failure>(failure: Failure, member: '_tag' | 'code'): string | undefined => {
  if (!Predicate.hasProperty(failure, member)) {
    return undefined;
  }
  const value = failure[member];
  return isVocabulary(value) ? value : undefined;
};

const describeReason = <Failure>(reason: Cause.Reason<Failure>) => {
  if (!Cause.isFailReason(reason)) {
    return { tag: reason._tag };
  }
  const code = memberOf(reason.error, 'code');
  const tag = memberOf(reason.error, '_tag') ?? 'Unknown';
  return code === undefined ? { tag } : { code, tag };
};

/** The tags and codes of what an operation failed with: no reason, cause, value or free text. */
export const describeFailures = <Failure>(cause: Cause.Cause<Failure>) => cause.reasons.map(describeReason);

/**
 * The operational record of an Action request that did not succeed: its invocation, once there is one, and the tags and
 * codes of what it failed with. Core leaves such an invocation open for a retry, so this is where a refusal or a failed
 * write is found again. It holds no payload, reason, cause or result, and it proves nothing about a commit.
 */
export const recordFailedActionRequest = <Failure>(
  cause: Cause.Cause<Failure>,
  invocationId: string | undefined,
): Effect.Effect<void> => {
  const failures = describeFailures(cause);
  return Effect.logWarning(
    'An Action request did not succeed',
    invocationId === undefined ? { failures } : { failures, invocationId },
  );
};
