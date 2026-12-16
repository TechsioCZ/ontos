import { Schema } from 'effect';

/**
 * How a holder of derived Content treats the D24 Content change feed and the concrete Content reads, as D2 states it. All of
 * it is a decision about what to do with held derived state: nothing here writes, deletes or frees an address, and no
 * answer of it is a permission to serve.
 */

/**
 * What the feed (`GET /contents`, `GET /content-changes`) answered, as the four things a holder tells apart:
 * `RESTART_REQUIRED` is 409 `CONTENT_CHANGES_RESTART_REQUIRED` or a refused cursor or position (400 `REQUEST_INVALID` on a
 * request that carried one), `CALLER_ERROR` is a request the owner refused that carried none, so no restart can cure it,
 * `FORBIDDEN` is 403 (the client's binding, host, permission or visibility no longer covers the context) and `UNAVAILABLE`
 * is 503 `CONTENT_UNAVAILABLE` or anything the holder cannot read as an owner answer.
 */
export const ContentFeedFailureSchema = Schema.Literals([
  'CALLER_ERROR',
  'FORBIDDEN',
  'RESTART_REQUIRED',
  'UNAVAILABLE',
]);
export type ContentFeedFailure = typeof ContentFeedFailureSchema.Type;

/** What the request that failed carried: a cursor of the list, or a position (`after`) of the change feed. */
export interface ContentFeedRequest {
  readonly after?: number | undefined;
  readonly cursor?: string | undefined;
}

const carriedPosition = ({ after, cursor }: ContentFeedRequest): boolean =>
  cursor !== undefined || (after !== undefined && after > 0);

/**
 * How a failed feed read is told. A refused cursor or position is the owner's only way to say "start again", and it says it
 * as 400 `REQUEST_INVALID`; but a bad value in a request that carried neither (a Market the Tenant lacks, a use key, a limit)
 * is the same status and code, and starting again would only repeat it. So the code is a restart only for a request that
 * could have been refused for its cursor or position, which is why every caller states what its request carried (`{}` for
 * neither): a default would tell a refused cursor as a caller error and never start again.
 */
export const classifyContentFeedFailure = (
  status: number,
  code: string | undefined,
  request: ContentFeedRequest,
): ContentFeedFailure => {
  if (status === 409 && code === 'CONTENT_CHANGES_RESTART_REQUIRED') {
    return 'RESTART_REQUIRED';
  }
  if (status === 400 && code === 'REQUEST_INVALID') {
    return carriedPosition(request) ? 'RESTART_REQUIRED' : 'CALLER_ERROR';
  }
  return status === 403 ? 'FORBIDDEN' : 'UNAVAILABLE';
};

/**
 * What the holder does with its derived Content for the affected scope, and with everything of the address owner.
 * `DROP` discards the derived Content and reads from the first page again, at most `restartBound` times in a row;
 * `STOP` serves none of this context; `HOLD_UNVERIFIED` keeps it unserved. Whether anything held may be released before a
 * concrete read proves it current is never: `serveHeld` is false for every failure. `retry` says when repeating the read can
 * help: `AT_ONCE` (a restart), `LATER` (the owner is unavailable), `AFTER_CORRECTION` (the request or the binding is wrong).
 */
export interface ContentFeedAction {
  /** The address assignments, canonicals, aliases and retirements are never touched by a Content feed. */
  readonly addressHistory: 'KEEP';
  readonly derivedContent: 'DROP' | 'HOLD_UNVERIFIED' | 'STOP';
  /** The restarts in a row this action allows; none for an action that is no restart. */
  readonly restartBound: number;
  readonly restartFromFirstPage: boolean;
  readonly retry: 'AFTER_CORRECTION' | 'AT_ONCE' | 'LATER';
  readonly serveHeld: false;
}

/** Restarts in a row before a feed that keeps asking for one is held unverified. */
const RESTART_BOUND = 3;

const actions = {
  CALLER_ERROR: {
    addressHistory: 'KEEP',
    derivedContent: 'HOLD_UNVERIFIED',
    restartBound: 0,
    restartFromFirstPage: false,
    retry: 'AFTER_CORRECTION',
    serveHeld: false,
  },
  FORBIDDEN: {
    addressHistory: 'KEEP',
    derivedContent: 'STOP',
    restartBound: 0,
    restartFromFirstPage: false,
    retry: 'AFTER_CORRECTION',
    serveHeld: false,
  },
  RESTART_REQUIRED: {
    addressHistory: 'KEEP',
    derivedContent: 'DROP',
    restartBound: RESTART_BOUND,
    restartFromFirstPage: true,
    retry: 'AT_ONCE',
    serveHeld: false,
  },
  UNAVAILABLE: {
    addressHistory: 'KEEP',
    derivedContent: 'HOLD_UNVERIFIED',
    restartBound: 0,
    restartFromFirstPage: false,
    retry: 'LATER',
    serveHeld: false,
  },
} as const satisfies Record<ContentFeedFailure, ContentFeedAction>;

/**
 * The action for a failure. `restartsInARow` is how many restarts the holder already made without reading a page to its end:
 * a feed that still asks for one past the bound is unavailable, never an endless drop-and-read.
 */
export const contentFeedAction = (failure: ContentFeedFailure, restartsInARow = 0): ContentFeedAction =>
  failure === 'RESTART_REQUIRED' && restartsInARow >= RESTART_BOUND ? actions.UNAVAILABLE : actions[failure];

/** The position a holder commits after it processed a page of the change feed. */
export interface PositionStep {
  readonly commit: number;
  /** The page ends before the position committed: the feed was replaced or rolled back, so the holder starts again. */
  readonly regressed: boolean;
}

/**
 * The position to commit after a page was processed. It only moves forward: a duplicate page changes nothing, and a page
 * that ends before the committed position is a feed that went backwards, which is a restart and never a state to adopt.
 */
export const advanceContentPosition = (committed: number | undefined, nextPosition: number): PositionStep =>
  committed === undefined || nextPosition > committed
    ? { commit: nextPosition, regressed: false }
    : { commit: committed, regressed: nextPosition < committed };

/** What the concrete Content read of one held use answered, in the owner's own words. */
export const ContentCurrentKindSchema = Schema.Literals([
  'CONFIGURATION_CONFLICT',
  'FORBIDDEN',
  'NO_SELECTION',
  'PUBLISHED',
  'SELECTED_NOT_PUBLISHED',
  'SELECTED_WITHDRAWN',
  'UNAVAILABLE',
]);
export type ContentCurrentAnswer =
  /** `PUBLISHED` carries the revision the owner reads now: an answer that names none proves nothing. */
  | { readonly kind: 'PUBLISHED'; readonly revisionId?: string }
  | { readonly kind: Exclude<typeof ContentCurrentKindSchema.Type, 'PUBLISHED'> };

const NOT_SERVED: ReadonlySet<typeof ContentCurrentKindSchema.Type> = new Set([
  'NO_SELECTION',
  'SELECTED_NOT_PUBLISHED',
  'SELECTED_WITHDRAWN',
]);

/**
 * What a held representation becomes after its concrete read, whatever signal made it stale.
 * `KEEP` only for the same published revision, and only when both sides name one; `REPLACE` renders from this read and never
 * from a signal; `DROP` removes the derived representation (a withdrawn or unselected use is not served, and not from another
 * language or an older revision); `STOP` is a refusal, the same as the feed's: none of this context is served;
 * `UNVERIFIED` is an owner that could not say, or a read that proved no revision: nothing is served and nothing is deleted,
 * and it is not a withdrawal.
 */
export const settleContent = (
  held: { readonly revisionId?: string },
  answer: ContentCurrentAnswer,
): 'DROP' | 'KEEP' | 'REPLACE' | 'STOP' | 'UNVERIFIED' => {
  if (answer.kind === 'PUBLISHED') {
    if (answer.revisionId === undefined) {
      return 'UNVERIFIED';
    }
    return answer.revisionId === held.revisionId ? 'KEEP' : 'REPLACE';
  }
  if (answer.kind === 'FORBIDDEN') {
    return 'STOP';
  }
  return NOT_SERVED.has(answer.kind) ? 'DROP' : 'UNVERIFIED';
};
