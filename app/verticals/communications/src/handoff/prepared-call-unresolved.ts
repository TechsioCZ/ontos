import { Data } from 'effect';

/**
 * The typed failure of a delivery that finds a PREPARED attempt whose call was permitted and whose answer is not recorded,
 * after the window of that attempt passed (#1656). The effect is unknown: nothing is called, ever, for that attempt and
 * nothing is derived. The delivery ends `dead` after Core's own budget instead of reading as done, so an operator sees it and a
 * redrive evaluates the history again, in which the late holder may have recorded that it never called.
 */
export class PreparedCallUnresolved extends Data.TaggedError('PreparedCallUnresolved')<{
  readonly intentId: string;
}> {}
