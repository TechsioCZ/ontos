import { Cause, Effect, Option, Schema } from 'effect';
import type { HttpServerRequest } from 'effect/http';

/**
 * The request identity of an invitation acceptance, at its one outer seam. The governed claim Action inside it writes
 * its own records; what the acceptance refuses before or around that Action is recorded here, as every governed Action
 * records a request that did not succeed: under the caller's correlation id, so it is found again from that id alone
 * (SEC-03), and with the tag and code of each failure only, never a reason, a cause or anything of the request.
 */
/** As Core bounds `x-correlation-id`: 1..200 characters and no control character, which could forge a log record. */
const CorrelationIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(/^\P{Cc}+$/u),
).pipe(Schema.brand('InvitationAcceptanceCorrelationId'));

const FailureVocabularySchema = Schema.Struct({
  _tag: Schema.String.check(Schema.isPattern(/^[A-Za-z][\w.-]{0,119}$/u)),
  code: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z][\w.-]{0,119}$/u))),
});
const failureVocabularyOf = Schema.decodeUnknownOption(FailureVocabularySchema);

const describeFailures = <Failure>(cause: Cause.Cause<Failure>) =>
  cause.reasons.map((reason) => {
    if (!Cause.isFailReason(reason)) {
      return { tag: reason._tag };
    }
    return Option.match(failureVocabularyOf(reason.error), {
      onNone: () => ({ tag: 'Unknown' }),
      onSome: ({ _tag, code }) => (code === undefined ? { tag: _tag } : { code, tag: _tag }),
    });
  });

export const recordedUnderCorrelation = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
  request: HttpServerRequest.HttpServerRequest,
) => {
  const recorded = effect.pipe(
    Effect.tapCause((cause) =>
      Effect.logWarning('An Action request did not succeed', { failures: describeFailures(cause) }),
    ),
  );
  const supplied = request.headers['x-correlation-id'];
  return Schema.is(CorrelationIdSchema)(supplied)
    ? recorded.pipe(Effect.annotateLogs('correlationId', supplied))
    : recorded;
};
