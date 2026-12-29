import { Cause, Effect, Exit, Logger, References, Tracer } from 'effect';
import { rs } from 'effect-rstest';
import { inspect } from 'node:util';

/**
 * TEST-ONLY capture of what a process says about itself: every log line of every level with its annotations and whole cause,
 * every span, and everything written to the console or the process streams; and the search for a protected text in it.
 */

/** A value as the most talkative sink would print it: nothing is cut at a depth or a length. */
export const rendered = <Value>(value: Value) =>
  inspect(value, { breakLength: Infinity, depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity });

/** The base64 characters that `bytes` determine at each of the three alignments, whatever surrounds them. */
const base64Forms = (bytes: Buffer, encoding: 'base64' | 'base64url') =>
  [0, 1, 2].map((offset) =>
    Buffer.concat([Buffer.alloc(offset), bytes])
      .toString(encoding)
      .slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6)),
  );

/** The forms a protected text takes once something encodes it: bytes as hex or a number list, base64 and percent encoding. */
const encodedFormsOf = (text: string) => {
  const bytes = Buffer.from(text, 'utf-8');
  return {
    /** Looked for with all white space removed, because a rendering of bytes spaces and wraps them. */
    byteValues: [bytes.toString('hex'), [...bytes].join(',')],
    exact: [...base64Forms(bytes, 'base64'), ...base64Forms(bytes, 'base64url')],
    insensitive: [text, encodeURIComponent(text)],
  };
};

const distinctLowerCase = (forms: readonly string[]) => [...new Set(forms.map((form) => form.toLowerCase()))];

/**
 * The places that hold one of the `protectedTexts`, in any letter case or encoding, each cut short so a failure names the
 * leak. Each protected text is also looked for in upper and lower case before it is encoded.
 */
export const leaksIn = (protectedTexts: readonly string[], texts: readonly string[]) => {
  const forms = protectedTexts
    .flatMap((text) => [text, text.toLowerCase(), text.toUpperCase()])
    .map((text) => encodedFormsOf(text));
  const insensitive = distinctLowerCase(forms.flatMap((form) => form.insensitive));
  const byteValues = distinctLowerCase(forms.flatMap((form) => form.byteValues));
  const exact = [...new Set(forms.flatMap((form) => form.exact))];
  return texts.flatMap((text) => {
    const lower = text.toLowerCase();
    const joined = lower.replaceAll(/\s+/gu, '');
    const at = [
      ...insensitive.map((form) => lower.indexOf(form)),
      ...byteValues.map((form) => joined.indexOf(form)),
      ...exact.map((form) => text.indexOf(form)),
    ].find((index) => index !== -1);
    return at === undefined ? [] : [`${text.slice(0, 80)} ... ${text.slice(Math.max(0, at - 80), at + 80)}`];
  });
};

const CONSOLE_METHODS = ['debug', 'error', 'info', 'log', 'trace', 'warn'] as const;

/** Everything written to the console and the process streams while the effect runs is also kept in `written`. */
const capturingOutput =
  (written: string[]) =>
  <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.acquireUseRelease(
      // observation only: every call still reaches its stream
      Effect.sync(() => [
        ...CONSOLE_METHODS.map((name) => rs.spyOn(console, name)),
        rs.spyOn(process.stdout, 'write'),
        rs.spyOn(process.stderr, 'write'),
      ]),
      () => effect,
      (spies) =>
        Effect.sync(() => {
          for (const spy of spies) {
            written.push(...spy.mock.calls.map(rendered));
            spy.mockRestore();
          }
        }),
    );

/** Every log line, span and process output of a program, as a log sink or a span exporter could keep them. */
export const diagnostics = () => {
  const logs: string[] = [];
  const output: string[] = [];
  const spans: string[] = [];
  const logger = Logger.make(({ cause, fiber, message }) => {
    // the pretty cause is what a text sink prints; the inspected one is what a structured sink keeps of its errors
    const failure = cause.reasons.length === 0 ? '' : `${Cause.pretty(cause)} ${rendered(cause)}`;
    logs.push(`${rendered(message)} ${rendered(fiber.getRef(References.CurrentLogAnnotations))} ${failure}`);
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
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
      capturingOutput(output),
    );
  return { capture, logs, output, spans };
};
