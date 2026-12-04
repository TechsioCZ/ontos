import { Cause, Effect, Exit, Option, Predicate, Schema, Tracer } from 'effect';

import { PersistenceFailure } from '../database/persistence-failure.ts';
import { ApplicationCompositionAuthorityError } from '../modules/application-composition-authority.ts';
import {
  OutboxClaimLostError,
  OutboxHandlerExecutionError,
  OutboxPayloadDecodeError,
  OutboxWorkerDeferred,
  OutboxWorkerDescriptorError,
} from './errors.ts';

// An exporter reads a failed span's exit as the pretty cause plus every error's message, stack and cause chain, and
// Effect's tracer logger copies a logged cause into a span event. Inside an Outbox operation both can hold a driver
// diagnostic or handler error text, so every span created there, including spans that repositories and handlers create
// for themselves, records only the outcome of its exit (success, interruption, a failure classified by the Outbox
// runtime's own error classes, or the fact of a defect) and no logged cause. The span stays the object the surrounding
// tracer created, so parents, links and the tracer's own context see it unchanged; only what it records is intercepted.
// The error channel and the fiber's exit are unchanged.
// What a handler deliberately writes as its own span attribute, event name or event attribute is its responsibility.

const redactedMessage = 'The Outbox telemetry records only the outcome of this exit';

interface RuntimeFailureClass {
  readonly is: (error: Cause.Fail<unknown>['error']) => boolean;
  readonly tag: string;
}

const schemaFailure = (failure: Schema.Constraint & { readonly identifier: string }): RuntimeFailureClass => ({
  is: Schema.is(failure),
  tag: failure.identifier,
});

/** The failures the Outbox runtime itself declares, each recorded by its class's own tag; any other is `Failure`. */
const runtimeFailureClasses: readonly RuntimeFailureClass[] = [
  schemaFailure(ApplicationCompositionAuthorityError),
  schemaFailure(OutboxClaimLostError),
  schemaFailure(OutboxHandlerExecutionError),
  schemaFailure(OutboxPayloadDecodeError),
  schemaFailure(OutboxWorkerDeferred),
  schemaFailure(OutboxWorkerDescriptorError),
  // `PersistenceFailure` is a `Data.TaggedError`, which has no schema and names its prototype by its tag.
  {
    is: (error) => Predicate.isTagged(error, PersistenceFailure.prototype.name),
    tag: PersistenceFailure.prototype.name,
  },
];

const unclassifiedFailure = 'Failure';

/** Classifies by the runtime's own error classes, so the recorded tag is always theirs; a check that throws is `Failure`. */
const runtimeFailureTag = (reason: Cause.Fail<unknown>): string =>
  Option.liftThrowable(() => runtimeFailureClasses.find((failure) => failure.is(reason.error))?.tag)().pipe(
    Option.flatMap(Option.fromNullishOr),
    Option.getOrElse(() => unclassifiedFailure),
  );

interface RedactedExitReason {
  readonly _tag: string;
  readonly message: string;
  readonly name: string;
}

const redactedReason = (tag: string): RedactedExitReason =>
  Object.freeze({ _tag: tag, message: redactedMessage, name: tag });

const redactReason = (reason: Cause.Reason<unknown>): Cause.Reason<RedactedExitReason> => {
  if (Cause.isFailReason(reason)) {
    return Cause.makeFailReason(redactedReason(runtimeFailureTag(reason)));
  }
  if (Cause.isDieReason(reason)) {
    return Cause.makeDieReason(redactedReason('Defect'));
  }
  return Cause.makeInterruptReason(reason.fiberId);
};

const redactExit = (exit: Exit.Exit<unknown, unknown>): Exit.Exit<void, RedactedExitReason> =>
  Exit.match(exit, {
    onFailure: (cause) => Exit.failCause(Cause.fromReasons(cause.reasons.map(redactReason))),
    onSuccess: () => Exit.void,
  });

/** The event attribute Effect's tracer logger writes with the pretty logged cause. */
const loggedCauseAttribute = 'effect.cause';

const withoutLoggedCause = (attributes: Parameters<Tracer.Span['event']>[2]): Parameters<Tracer.Span['event']>[2] =>
  attributes === undefined || !Object.hasOwn(attributes, loggedCauseAttribute)
    ? attributes
    : Object.fromEntries(Object.entries(attributes).filter(([key]) => key !== loggedCauseAttribute));

const redactSpanExits = (tracer: Tracer.Tracer): Tracer.Tracer => {
  const { context } = tracer;
  return Tracer.make({
    context,
    span: (options) => {
      const span = tracer.span(options);
      const recordEnd = span.end.bind(span);
      const recordEvent = span.event.bind(span);
      span.end = (endTime, exit) => recordEnd(endTime, redactExit(exit));
      span.event = (name, startTime, attributes) => recordEvent(name, startTime, withoutLoggedCause(attributes));
      return span;
    },
  });
};

/** Every span created while the effect runs, by the Outbox runtime or by code it calls, records a redacted exit. */
export const withRedactedSpanExits = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value, Failure, Requirements> => Effect.updateService(effect, Tracer.Tracer, redactSpanExits);
