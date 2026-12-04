import { Cause, Context, Effect, Exit, Option, Predicate, Tracer } from 'effect';

// An exporter reads a failed span's exit as the pretty cause plus every error's message, stack and cause chain. Inside
// an Outbox operation that exit can hold a driver diagnostic or handler error text, so every span created there,
// including spans that repositories and handlers create for themselves, records only the outcome of its exit: success,
// interruption, a failure by its `_tag`, or the fact of a defect. The error channel and the fiber's exit are unchanged.

const redactedMessage = 'The Outbox telemetry records only the outcome of this exit';

interface RedactedExitReason {
  readonly _tag: string;
  readonly message: string;
  readonly name: string;
}

const redactedReason = (tag: string): RedactedExitReason =>
  Object.freeze({ _tag: tag, message: redactedMessage, name: tag });

const redactReason = (reason: Cause.Reason<unknown>): Cause.Reason<RedactedExitReason> => {
  if (Cause.isFailReason(reason)) {
    const { error } = reason;
    return Cause.makeFailReason(
      redactedReason(Predicate.hasProperty(error, '_tag') && Predicate.isString(error._tag) ? error._tag : 'Failure'),
    );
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

/** The span the surrounding tracer created, annotated on the redacting span that Effect sees in its place. */
class SurroundingSpan extends Context.Service<SurroundingSpan, Tracer.Span>()(
  '@app/core-runtime/outbox/span-exit-redaction/SurroundingSpan',
) {}

// The surrounding tracer sees its own spans as parents and link targets, exactly as it would without redaction.
const surroundingSpan = (span: Tracer.AnySpan): Tracer.AnySpan =>
  Option.getOrElse(Context.getOption(span.annotations, SurroundingSpan), () => span);

const surroundingLink = (link: Tracer.SpanLink): Tracer.SpanLink => ({
  attributes: link.attributes,
  span: surroundingSpan(link.span),
});

const redactSpanExits = (tracer: Tracer.Tracer): Tracer.Tracer => {
  const { context } = tracer;
  return Tracer.make({
    context,
    span: (options) => {
      const span = tracer.span({
        ...options,
        links: options.links.map(surroundingLink),
        parent: options.parent.pipe(Option.map(surroundingSpan)),
      });
      // Everything reads through to the span the surrounding tracer created; only the exit it records is redacted.
      const annotations = Context.add(span.annotations, SurroundingSpan, span);
      return {
        _tag: span._tag,
        addLinks: (links) => span.addLinks(links.map(surroundingLink)),
        annotations,
        attribute: (key, value) => span.attribute(key, value),
        get attributes() {
          return span.attributes;
        },
        end: (endTime, exit) => span.end(endTime, redactExit(exit)),
        event: (name, startTime, attributes) => span.event(name, startTime, attributes),
        get kind() {
          return span.kind;
        },
        get links() {
          return span.links;
        },
        get name() {
          return span.name;
        },
        get parent() {
          return span.parent;
        },
        get sampled() {
          return span.sampled;
        },
        get spanId() {
          return span.spanId;
        },
        get status() {
          return span.status;
        },
        get traceId() {
          return span.traceId;
        },
      };
    },
  });
};

/** Every span created while the effect runs, by the Outbox runtime or by code it calls, records a redacted exit. */
export const withRedactedSpanExits = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value, Failure, Requirements> => Effect.updateService(effect, Tracer.Tracer, redactSpanExits);
