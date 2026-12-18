import { Schema } from 'effect';

/**
 * The address the page was resolved at is no longer the current one: the head moved between the decision and the head of
 * the page. The page is not released from two revisions, and the request is answered as a temporary outage; the next
 * request decides again (C2-F23).
 */
export class PageRevisionChangedError extends Schema.TaggedError<PageRevisionChangedError>()(
  'PageRevisionChangedError',
  { reason: Schema.Literals(['CANONICAL_CHANGED', 'NO_ADDRESS', 'REVISION_CHANGED']) },
) {}
