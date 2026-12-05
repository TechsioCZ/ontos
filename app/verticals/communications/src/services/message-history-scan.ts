import { Array as EffectArray, Effect, Option } from 'effect';
import type { DateTime } from 'effect';

import type { MessageAttention } from '../../shared/communication-history.ts';
import { CommunicationRequestIdSchema, MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { MESSAGE_HISTORY_MAX_SCAN_PAGES } from '../../shared/message-history-read.ts';
import type {
  MessageHistoryCursor,
  MessageHistoryItem,
  MessageHistoryRequestItem,
} from '../../shared/message-history-read.ts';

/**
 * The budgeted scan of the history list (#1672): pages of candidate rows, newest first, until the page holds `limit` rows that
 * match the `attention` filter or `MESSAGE_HISTORY_MAX_SCAN_PAGES` pages were read. It never answers an empty page with a cursor
 * unless that budget ended, and then it says so. An unfiltered list keeps every row, so it is one page.
 *
 * Each page is scanned by the caller (one owner transaction); what is decided here is pure, so the Read can scan a page, learn
 * from Core which of its messages are stuck there and only then filter it (#1660, #1672).
 */

/** One row of the merged page: a message (by its intent) or a request-level decision (by its request), newest first. */
export interface PageRow {
  readonly at: DateTime.Utc;
  readonly id: string;
  readonly kind: 'intent' | 'request';
  readonly requestId: string;
}

export type ProjectedRow =
  | { readonly item: MessageHistoryItem; readonly kind: 'message' }
  | { readonly item: MessageHistoryRequestItem; readonly kind: 'request' };

/** One row of a scanned page with its safe projection. */
export interface ScannedRow {
  readonly projected: ProjectedRow;
  readonly source: PageRow;
}

/** One scanned page: its rows, at most `limit`, and whether more candidates follow. */
export interface ScannedPage {
  readonly more: boolean;
  readonly rows: readonly ScannedRow[];
}

export interface MessageHistoryPage {
  readonly items: readonly MessageHistoryItem[];
  readonly nextCursor?: MessageHistoryCursor;
  /** The request-level rows of the page: no-message decisions and unresolved slots. */
  readonly requests: readonly MessageHistoryRequestItem[];
  /** True when a filtered Read ended because its scan budget was spent, not because the page was full. */
  readonly scanBudgetSpent?: true;
}

export interface Scanning {
  readonly cursor: MessageHistoryCursor | undefined;
  /** The rows found so far, at most `limit`. */
  readonly held: readonly ScannedRow[];
  readonly kind: 'SCANNING';
  /** The pages scanned so far. */
  readonly scanned: number;
}
export type ScanState = Scanning | { readonly kind: 'ANSWERED'; readonly page: MessageHistoryPage };

/** What the filter keeps of a page: the requested `attention` (all rows when absent) and how many rows a page answers. */
export interface ScanFilter {
  readonly attention: ReadonlySet<MessageAttention> | undefined;
  readonly limit: number;
}

export const cursorOf = ({ at, id, kind }: PageRow): MessageHistoryCursor =>
  kind === 'intent'
    ? { createdAt: at, intentId: MessageIntentIdSchema.make(id) }
    : { createdAt: at, requestId: CommunicationRequestIdSchema.make(id) };

const answered = (
  kept: readonly ScannedRow[],
  rest: { readonly nextCursor?: MessageHistoryCursor; readonly scanBudgetSpent?: true },
) =>
  ({
    kind: 'ANSWERED',
    page: {
      items: kept.flatMap(({ projected }) => (projected.kind === 'message' ? [projected.item] : [])),
      requests: kept.flatMap(({ projected }) => (projected.kind === 'request' ? [projected.item] : [])),
      ...rest,
    },
  }) satisfies ScanState;

/** Holds the rows of one scanned page that match, and answers when the page is complete or the budget is spent. */
export const advanceScan = (
  { attention, limit }: ScanFilter,
  state: Scanning,
  { more, rows }: ScannedPage,
): ScanState => {
  const wanted = rows.filter(
    ({ projected }) =>
      projected.kind === 'request' || attention === undefined || attention.has(projected.item.headline.attention),
  );
  const kept = [...state.held, ...wanted.slice(0, limit - state.held.length)];
  const last = rows.at(-1)?.source;
  const lastKept = kept.at(-1);
  if (state.held.length + wanted.length > limit && lastKept !== undefined) {
    // more matches were found than fit: the next page resumes right after the last row that was returned
    return answered(kept, { nextCursor: cursorOf(lastKept.source) });
  }
  if (!more || last === undefined) {
    return answered(kept, {});
  }
  if (kept.length >= limit) {
    return answered(kept, { nextCursor: cursorOf(last) });
  }
  if (state.scanned + 1 >= MESSAGE_HISTORY_MAX_SCAN_PAGES) {
    return answered(kept, { nextCursor: cursorOf(last), scanBudgetSpent: true });
  }
  return { cursor: cursorOf(last), held: kept, kind: 'SCANNING', scanned: state.scanned + 1 };
};

/**
 * The page the budgeted scan answers from `cursor`, where `step` scans one more page from a state and advances it. A fold over at
 * most the budgeted pages: a step after the answer keeps it, and the last allowed step always answers, so `None` is unreachable
 * unless a step breaks that rule.
 */
export const scanWithinBudget = <E, R>(
  cursor: MessageHistoryCursor | undefined,
  step: (state: Scanning) => Effect.Effect<ScanState, E, R>,
): Effect.Effect<Option.Option<MessageHistoryPage>, E, R> =>
  Effect.reduce(
    EffectArray.range(1, MESSAGE_HISTORY_MAX_SCAN_PAGES),
    (): ScanState => ({ cursor, held: [], kind: 'SCANNING', scanned: 0 }),
    (state) => (state.kind === 'ANSWERED' ? Effect.succeed(state) : step(state)),
  ).pipe(Effect.map((final) => (final.kind === 'ANSWERED' ? Option.some(final.page) : Option.none())));
