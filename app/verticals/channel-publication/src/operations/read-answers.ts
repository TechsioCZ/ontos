import { ReadHandlerNotFound, ReadHandlerUnavailable } from '@app/core-runtime';
import { Effect } from 'effect';

/*
 * A diagnostic Read's answer in the Read runtime's shape. A target of another Tenant is as unknown as one that does not
 * exist, and a store that could not be read is never an empty answer.
 */

export const answered = <Result, Failure, Requirements>(
  read: Effect.Effect<Result, Failure, Requirements>,
  resultCount: (result: Result) => number,
) => read.pipe(Effect.map((result) => ({ evidence: { resultCount: resultCount(result) }, result })));

export const targetNotFound = () =>
  Effect.fail(
    new ReadHandlerNotFound({ code: 'read_handler_not_found', reason: 'The publication target was not found' }),
  );

export const storeUnavailable = () =>
  Effect.fail(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The publication store could not be read',
    }),
  );
