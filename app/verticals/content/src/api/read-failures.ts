import { ReadHandlerNotFound, ReadHandlerUnavailable } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

import type { ContentUnavailable } from '../../shared/content-errors.ts';

/** No such record, or one outside the chain of the record the caller was authorised for: both answer alike. */
export const contentRecordNotFound = () =>
  new ReadHandlerNotFound({ code: 'read_handler_not_found', reason: 'No such Content record' });

export const contentReadUnavailable = () =>
  new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Content cannot answer now' });

/** A stored fact that cannot be read now is a retryable failure and never a partial or empty answer. */
export const answerableOrUnavailable = <Value, Requirements>(
  statements: Effect.Effect<Value, typeof ContentUnavailable.Type, Requirements>,
) => statements.pipe(Effect.catchTag('ContentUnavailable', () => Effect.fail(contentReadUnavailable())));

/**
 * The response a schema reads from the stored facts. A schema failure prints the values it refused, so only whether
 * they are readable is taken from it.
 */
export const readableResponse = <Response extends Schema.ConstraintDecoder<unknown>>(response: Response) => {
  const decode = Schema.decodeUnknownOption(Schema.toType(response), { onExcessProperty: 'error' });
  return <Candidate>(candidate: Candidate) =>
    Option.match(decode(candidate), {
      onNone: () => Effect.fail(contentReadUnavailable()),
      onSome: (value) => Effect.succeed(value),
    });
};
