import { Data } from 'effect';

/**
 * The typed, retryable failure of an attempt the call boundary refused before any request (#1656): the window of the delivery
 * had passed, the history or the pinned template no longer allows the call, or no time was left. The attempt is recorded as
 * `NOT_ATTEMPTED` / `CALL_NOT_AUTHORIZED` first, and the redelivered step evaluates everything afresh.
 */
export class CallNotAuthorizedRetryDue extends Data.TaggedError('CallNotAuthorizedRetryDue')<{
  readonly intentId: string;
}> {}
