import { Cause, Clock, Effect, Exit, Match, Metric } from 'effect';

import { captureOperation, RequestSummary } from '../observability/request-summary.ts';

const duration = Metric.histogram('ontos.operation.duration', {
  boundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  description: 'Core operation duration in seconds',
});

interface TaggedFailure {
  readonly _tag: string;
}

interface OperationTelemetry<A, E> {
  readonly isCoreFailure: (error: E) => boolean;
  readonly isProposal?: (value: A) => boolean;
  readonly key: string;
  readonly kind: 'action' | 'read';
  readonly module: string;
}

const failureOutcome = <E extends TaggedFailure>(error: E, isCoreFailure: (error: E) => boolean) =>
  Match.value(error._tag).pipe(
    Match.when('ActionAlreadyCommitted', () => 'already_committed' as const),
    Match.whenOr(
      'ActionPermissionDenied',
      'ActionPolicyDenied',
      'ModuleStateDeniedError',
      'OperationContextDenied',
      'OperationAuthenticationRequired',
      'ReadPermissionDenied',
      'ReadPolicyDenied',
      () => 'denied' as const,
    ),
    Match.whenOr(
      'ActionPayloadValidationError',
      'ActionTrustedContextValidationError',
      'ActionIdempotencyKeyRequired',
      'ReadInputValidationError',
      'OperationContextInvalid',
      () => 'invalid' as const,
    ),
    Match.when('ActionRequestHashConflict', () => 'conflict' as const),
    Match.orElse(() => (isCoreFailure(error) ? ('failed' as const) : ('domain_error' as const))),
  );

const outcomeOf = <A, E extends TaggedFailure>(
  exit: Exit.Exit<A, E>,
  replayed: boolean,
  operation: OperationTelemetry<A, E>,
) => {
  if (Exit.isSuccess(exit)) {
    if (replayed) {
      return 'replayed';
    }
    return operation.isProposal?.(exit.value) === true ? 'proposal' : 'success';
  }
  if (exit.cause.reasons.some(Cause.isDieReason)) {
    return 'defect';
  }
  if (exit.cause.reasons.some(Cause.isInterruptReason)) {
    return 'interrupted';
  }
  const [reason] = exit.cause.reasons;
  return exit.cause.reasons.length === 1 && reason !== undefined && Cause.isFailReason(reason)
    ? failureOutcome(reason.error, operation.isCoreFailure)
    : 'failed';
};

const recordOutcome = Effect.fnUntraced(function* recordCoreOperationOutcome<A, E extends TaggedFailure>(
  operation: OperationTelemetry<A, E>,
  started: bigint,
  exit: Exit.Exit<A, E>,
  replayed: boolean,
) {
  const ended = yield* Clock.monotonicTimeNanos;
  const outcome = outcomeOf(exit, replayed, operation);
  captureOperation(yield* RequestSummary, operation, outcome, replayed);
  yield* Effect.annotateCurrentSpan({ 'ontos.outcome': outcome, 'ontos.replayed': replayed });
  yield* duration.pipe(
    Metric.withAttributes({ 'ontos.kind': operation.kind, 'ontos.outcome': outcome }),
    Metric.update(Number(ended - started) / 1e9),
  );
});

export const observeOperation = Effect.fnUntraced(
  function* observeCoreOperation<A, E extends TaggedFailure, R>(
    operation: OperationTelemetry<A, E>,
    run: (markReplay: Effect.Effect<void>) => Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E, R> {
    const started = yield* Clock.monotonicTimeNanos;
    let replayed = false;
    const markReplay = Effect.sync(() => {
      replayed = true;
    });
    return yield* run(markReplay).pipe(Effect.onExit((exit) => recordOutcome(operation, started, exit, replayed)));
  },
  (effect, operation) =>
    effect.pipe(
      Effect.withSpan(operation.kind, {
        attributes: {
          'ontos.kind': operation.kind,
          'ontos.module': operation.module,
          'ontos.operation': operation.key,
        },
        captureStackTrace: false,
      }),
    ),
);
