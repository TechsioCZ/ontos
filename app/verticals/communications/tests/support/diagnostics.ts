import { Cause, Effect, Exit, Logger, References, Tracer } from 'effect';
import { inspect } from 'node:util';

/** TEST-ONLY capture of what a process says about itself: every log line of every level, and every span. */

/** A value as the most talkative sink would print it. */
export const rendered = <Value>(value: Value) =>
  inspect(value, { breakLength: Infinity, depth: 8, maxStringLength: Infinity });

/** Every log line and every span of a program, as a log sink or a span exporter could keep them. */
export const diagnostics = () => {
  const logs: string[] = [];
  const spans: string[] = [];
  const logger = Logger.make(({ cause, fiber, message }) => {
    logs.push(
      `${rendered(message)} ${rendered(fiber.getRef(References.CurrentLogAnnotations))} ${Cause.pretty(cause)}`,
    );
  });
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        const failure = Exit.isFailure(exit) ? `${Cause.pretty(exit.cause)} ${rendered(exit.cause)}` : '';
        spans.push(`${span.name} ${rendered([...span.attributes])} ${rendered(span.events)} ${failure}`);
        end(endTime, exit);
      };
      return span;
    },
  });
  const capture = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    effect.pipe(
      Effect.provideService(References.MinimumLogLevel, 'All'),
      Effect.provideService(Tracer.Tracer, tracer),
      Effect.provide(Logger.layer([logger])),
    );
  return { capture, logs, spans };
};
