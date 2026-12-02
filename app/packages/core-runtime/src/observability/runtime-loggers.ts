import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Cause, Logger, Predicate, Schema } from 'effect';

import { keepBoundValuesOutOfQueryErrors } from '../db/query-error-redaction.ts';

/*
 * What a runtime process may write about a failure. An error's message, its other properties and a thrown value can
 * hold a request value, customer data or a credential, so none of them is written. What stays is enough to find the
 * fault: the error's type, the identifiers a database or platform states about it, its stack frames and the same of
 * what it wraps.
 */

// A process that installs these loggers is on a storefront request path, so none of them prints what a failed statement
// bound. Other processes keep Drizzle's message as it is.
keepBoundValuesOutOfQueryErrors();

/** A failure as it is written: the shape Effect prints, holding only what may be written. */
export interface DiagnosticFailure {
  readonly cause?: DiagnosticFailure;
  readonly message: string;
  readonly name: string;
  readonly stack: string;
}

/** What a log call was given, with every failure and unknown object in it reduced. */
type Written = boolean | number | string | null | undefined | DiagnosticFailure | WrittenRecord | readonly Written[];
interface WrittenRecord {
  readonly [key: string]: Written;
}

/** A tag, SQLSTATE, constraint or similar name. Text with any other character is not written. */
const isIdentifier = Schema.is(Schema.String.check(Schema.isPattern(/^[\w.:-]{1,128}$/u)));
const isText = Schema.is(Schema.String);
const isScalar = Schema.is(Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null, Schema.Undefined]));
const identifierFields = ['code', 'constraint', 'table', 'column', 'schema', 'routine', 'severity', 'syscall'] as const;
/** Where an error keeps the failure it wraps. */
const wrappingFields = ['cause', 'reason'] as const;
const MAXIMUM_DEPTH = 8;
/** A frame of a file or of Node itself, so that a line of a multi-line message is not mistaken for one. */
const stackFrame = /^\s+at (?:.*\()?(?:\/|file:|node:)[^()]*:\d+:\d+\)?$/u;

const identifierOf = <Value>(value: Value, field: string): string | undefined => {
  if (!Predicate.hasProperty(value, field)) {
    return undefined;
  }
  const stated = value[field];
  return isIdentifier(stated) ? stated : undefined;
};

const textOf = <Value>(value: Value, field: string): string => {
  if (!Predicate.hasProperty(value, field)) {
    return '';
  }
  const stated = value[field];
  return isText(stated) ? stated : '';
};

const factsOf = <Value>(value: Value): string => {
  // A database query error states its parameterized statement; the values bound to it stay unwritten.
  if (Schema.is(EffectDrizzleQueryError)(value)) {
    return `Failed query: ${value.query}`;
  }
  return identifierFields
    .flatMap((field) => {
      const stated = identifierOf(value, field);
      return stated === undefined ? [] : [`${field}=${stated}`];
    })
    .join(' ');
};

const framesOf = <Value>(value: Value): readonly string[] => {
  const stack = textOf(value, 'stack');
  const message = textOf(value, 'message');
  const header = message.length > 0 ? stack.indexOf(message) : -1;
  const body = header === -1 ? stack : stack.slice(header + message.length);
  return body.split('\n').filter((line) => stackFrame.test(line));
};

const written = (name: string, message: string, frames: readonly string[]): DiagnosticFailure => ({
  message,
  name,
  stack: [`${name}: ${message}`, ...frames].join('\n'),
});

/** The failure reduced to what may be written, with the failure it wraps. */
const describeFailure = <Failure>(failure: Failure, seen: ReadonlySet<unknown> = new Set()): DiagnosticFailure => {
  if (!Predicate.isObjectKeyword(failure)) {
    return written('Defect', 'a thrown value that is not an object', []);
  }
  const visited = new Set([...seen, failure]);
  const described = written(
    identifierOf(failure, '_tag') ?? identifierOf(failure, 'name') ?? 'Error',
    factsOf(failure),
    framesOf(failure),
  );
  const wrapped = wrappingFields
    .flatMap((field) => (Predicate.hasProperty(failure, field) ? [failure[field]] : []))
    .find((candidate) => Predicate.isObjectKeyword(candidate) && !visited.has(candidate));
  return wrapped === undefined || visited.size >= MAXIMUM_DEPTH
    ? described
    : { ...described, cause: describeFailure(wrapped, visited) };
};

/** The same reasons, in order and with their span annotations, without anything their failures state. */
export const redactDiagnosticCause = <Failure>(cause: Cause.Cause<Failure>): Cause.Cause<DiagnosticFailure> =>
  Cause.fromReasons(
    cause.reasons.map((reason) => {
      if (Cause.isInterruptReason(reason)) {
        return reason;
      }
      const redacted = Cause.isFailReason(reason)
        ? Cause.makeFailReason(describeFailure(reason.error))
        : Cause.makeDieReason(describeFailure(reason.defect));
      return redacted.annotate(Cause.reasonAnnotations(reason));
    }),
  );

/**
 * What a log call was given besides its cause. Authored text, numbers and plain records are written as they are; a
 * failure or any other object, which can carry anything, is reduced as a cause is.
 */
const redactLogged = <Value>(value: Value, depth = 0): Written => {
  if (isScalar(value)) {
    return value;
  }
  if (depth >= MAXIMUM_DEPTH) {
    return '[nested]';
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactLogged(entry, depth + 1));
  }
  const plain =
    Predicate.isObject(value) &&
    !Predicate.hasProperty(value, '_tag') &&
    Reflect.getPrototypeOf(value) === Object.prototype;
  return plain
    ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactLogged(entry, depth + 1)]))
    : describeFailure(value);
};

/** The logger, handed only what may be written of a log call. */
export const redactingLogger = <Output>(logger: Logger.Logger<unknown, Output>): Logger.Logger<unknown, Output> =>
  Logger.make(({ cause, message, ...options }) =>
    logger.log({ ...options, cause: redactDiagnosticCause(cause), message: redactLogged(message) }),
  );

/**
 * The platform's console and span loggers of a runtime process, which write no failure content. Each runtime root
 * installs them with `Logger.layer`.
 */
export const redactingRuntimeLoggers = [
  redactingLogger(Logger.defaultLogger),
  redactingLogger(Logger.tracerLogger),
] as const;
