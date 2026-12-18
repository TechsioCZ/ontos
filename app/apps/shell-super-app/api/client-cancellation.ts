import { Cause } from 'effect';

/**
 * A recovered cause is a client cancellation when every reason is an interruption: the request was abandoned
 * (the browser or the storefront server closed it) and nothing failed. Any failure or defect in the cause, even
 * next to an interruption, keeps the error path.
 */
export const isClientCancellation = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.length > 0 && cause.reasons.every(Cause.isInterruptReason);
