import { gatewayAuthorityRefusalOf } from '@app/shared-contracts/gateway-context-server';
import type { GatewayContextFailure } from '@app/shared-contracts/gateway-context-server';
import { Effect, Option, Predicate, Schema } from 'effect';
import { HttpClientError } from 'effect/http';

export class SymmyJobWorkerError extends Schema.TaggedError<SymmyJobWorkerError>()('SymmyJobWorkerError', {
  code: Schema.Literals([
    'symmy_job_worker_invalid',
    'symmy_job_worker_unavailable',
    'symmy_job_worker_blocked',
    'symmy_job_worker_refused',
    'symmy_job_worker_continued',
  ]),
  reason: Schema.String,
}) {}

export const symmyJobWorkerUnavailable = (cause?: unknown) => {
  const error = new SymmyJobWorkerError({
    code: 'symmy_job_worker_unavailable',
    reason: 'The original integration work cannot currently be completed.',
  });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { enumerable: false, value: cause });
};

/** The mark an owner's Problem carries when the same request may simply be sent again. */
const isMarkedRetryable = Schema.is(Schema.Struct({ retryable: Schema.Literal(true), status: Schema.Number }));
/**
 * The owner's gate found no workload binding in effect, as for a moment during a release. Core wrote nothing and keeps
 * the request open, so the same request is admitted once the binding is in effect. Any other code is a real denial.
 */
export const isWorkloadUnboundRefusal = Schema.is(
  Schema.Struct({ reasons: Schema.Tuple([Schema.Literal('deny.workload_unbound')]), status: Schema.Literal(403) }),
);
/** What a proxy answers for an owner it cannot reach, in a body no owner contract declares. */
const isUnreachableStatus = Schema.is(Schema.Literals([502, 503, 504]));

/**
 * Whether the owner, or the way to it, answered that the same request may be sent again now. The adapters keep that
 * answer as the cause of the error they raise. Everything else is undecidable and waits for the next delivery: an
 * error without a cause (an unproven invocation, a missing receipt), an uncertain commit, which an owner answers as a
 * 503 without the mark, and an outage of this module's own database.
 */
export const isRetryableOwnerFailure = ({ cause, code }: SymmyJobWorkerError): boolean => {
  if (code !== 'symmy_job_worker_unavailable') {
    return false;
  }
  if (Schema.is(SymmyJobWorkerError)(cause)) {
    return isRetryableOwnerFailure(cause);
  }
  if (HttpClientError.isHttpClientError(cause)) {
    return cause.response === undefined
      ? Predicate.isTagged(cause.reason, 'TransportError')
      : isUnreachableStatus(cause.response.status);
  }
  return isMarkedRetryable(cause) || isWorkloadUnboundRefusal(cause);
};
/**
 * Whether the owner itself answered that it did not take the request and takes it again: nothing was committed. A
 * proxy's answer or a lost connection says nothing about the commit, and an uncertain commit carries no such mark.
 */
export const isUncommittedOwnerAnswer = ({ cause, code }: SymmyJobWorkerError): boolean =>
  code === 'symmy_job_worker_unavailable' &&
  (Schema.is(SymmyJobWorkerError)(cause)
    ? isUncommittedOwnerAnswer(cause)
    : isMarkedRetryable(cause) || isWorkloadUnboundRefusal(cause));
const isBindingNotActiveProblem = Schema.is(
  Schema.TaggedStruct('GatewayForbiddenProblem', { reason: Schema.Literal('workload_binding_not_active') }),
);
export const symmyJobWorkerInvalid = () =>
  new SymmyJobWorkerError({
    code: 'symmy_job_worker_invalid',
    reason: 'The delivery does not identify exact admitted integration work.',
  });
export const symmyJobWorkerBlocked = () =>
  new SymmyJobWorkerError({
    code: 'symmy_job_worker_blocked',
    reason: 'The original integration authority currently blocks new effects.',
  });

/** An effect that made progress and needs another delivery: deferred, and no retry budget is spent. */
export const symmyJobWorkerContinued = () =>
  new SymmyJobWorkerError({
    code: 'symmy_job_worker_continued',
    reason: 'The integration work continues in a later delivery.',
  });

/** Whether the Shell refused the call only because no executor binding is active now, which a later attempt may find. */
export const isBindingNotActive = ({ cause }: SymmyJobWorkerError): boolean => isBindingNotActiveProblem(cause);

/**
 * A new owner call the Shell refused for authority (no active executor binding, or a contract that does not admit
 * it). The step ends refused, one without an active binding only once its delivery has no attempt left. Any other failure to get a context is an outage
 * the delivery retries. The refusal is logged by its fixed code, never with the call's values.
 */
export const symmyJobWorkerDelegationFailure = (
  failure: GatewayContextFailure,
): Effect.Effect<never, SymmyJobWorkerError> => {
  const refusal = gatewayAuthorityRefusalOf(failure);
  if (Option.isNone(refusal)) {
    return Effect.fail(symmyJobWorkerUnavailable(failure));
  }
  const refused = new SymmyJobWorkerError({
    code: 'symmy_job_worker_refused',
    reason: 'The owner refused the integration work for authority; retrying cannot change it.',
  });
  return Effect.logWarning({ boundary: 'symmy-job-worker', refusal: refusal.value }).pipe(
    Effect.andThen(Effect.fail(Object.defineProperty(refused, 'cause', { enumerable: false, value: failure }))),
  );
};
