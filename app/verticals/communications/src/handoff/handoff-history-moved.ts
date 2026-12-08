import { Data } from 'effect';

/**
 * The typed, retryable failure of a delivery that was about to complete over attempts that changed while it was deciding, and
 * that now ask for more (#1656): for example the holder of an attempt recorded that it never called after this delivery had
 * read the attempt as PREPARED. Nothing is lost by completing too early, because the redelivered step reads everything afresh.
 */
export class HandoffHistoryMoved extends Data.TaggedError('HandoffHistoryMoved')<{
  readonly intentId: string;
}> {}
