import { Data } from 'effect';

/**
 * The typed failure of a delivery that finds a PREPARED attempt without a call permit that the database could not close
 * after the window of that attempt passed (#1656): an attempt without a provider binding, written before the call permit
 * existed. A bound attempt without a permit is closed as not attempted instead (`worker_close_unpermitted_attempt`), because
 * no permit can be written after its window. Nothing is called and nothing is derived here. The delivery ends `dead` after
 * Core's own budget instead of reading as done, so an operator sees it.
 */
export class PreparedWithoutCallPermit extends Data.TaggedError('PreparedWithoutCallPermit')<{
  readonly intentId: string;
}> {}
