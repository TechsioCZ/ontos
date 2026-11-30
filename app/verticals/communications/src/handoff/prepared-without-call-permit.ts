import { Data } from 'effect';

/**
 * The typed failure of a delivery that finds a PREPARED attempt which was never allowed to call, after the window of that
 * attempt passed (#1656). It proves neither that nothing was sent nor that something was: nothing is called and nothing is
 * derived. The delivery ends `dead` after Core's own budget instead of reading as done, so an operator sees it.
 */
export class PreparedWithoutCallPermit extends Data.TaggedError('PreparedWithoutCallPermit')<{
  readonly intentId: string;
}> {}
