import { Data, Effect, Result, Schema } from 'effect';
import type { Exit } from 'effect';

import { searchCostStatementKind } from '../../../packages/core-runtime/tests/support/search-cost-recorder.ts';
import type {
  SearchCostDispatches,
  SearchCostStatementKind,
} from '../../../packages/core-runtime/tests/support/search-cost-recorder.ts';

export {
  searchCostClient,
  searchCostDispatches,
} from '../../../packages/core-runtime/tests/support/search-cost-recorder.ts';

/*
 * Reconciliation counters of real PostgreSQL, per database role (G-LEDGER, P-8). Per-execution cost
 * is recorded in scope by `recordSearchCost`; these counters only reconcile those in-process
 * ledgers against what the server saw, never attribute cost to one execution.
 *
 * Two independent tallies cover the same isolated interval for every requested role:
 * - Dispatched query cycles: what the role's clients wrote, counted by the transport of every
 *   `searchCostClient` of the role in its `SearchCostDispatches`, whether the server then completed
 *   or rejected the cycle.
 * - Completed statements: pg_stat_statements' server-wide counters of the role between two
 *   snapshots, restricted to top-level statements (statements inside a routine are not round
 *   trips), with their families and rows.
 * The counters are complete only when, for every requested role, the completed top-level calls
 * equal the dispatched cycles: the supported workload is one statement per cycle. A rejected,
 * cancelled or multi-statement cycle, an evicted, reset or restarted entry, or a role without a
 * dispatch tally makes them unavailable, never short, also when the application caught the
 * database error. They are valid only when no other session of those roles runs between the
 * snapshots, background redemption sweeps included, and every client of a role dispatches through
 * the role's transport; isolating them is the caller's duty. No wall time is measured.
 *
 * Limits:
 * - The family of an entry is the text PostgreSQL saw first for it, so two statements that differ
 *   only in their family comment share one entry and the first family.
 *
 * Statement text is reduced to its family on read and dropped; nothing of it is kept or logged.
 */

export class SearchStatementCountersUnavailable extends Data.TaggedError('SearchStatementCountersUnavailable')<{
  readonly reason: string;
}> {}

export interface SearchRoleCount {
  readonly count: number;
  readonly role: string;
}

export interface SearchRoleStatements {
  /** Executions of statements of this family by this role. */
  readonly calls: number;
  readonly family: string;
  readonly role: string;
  /** Rows these statements returned or affected. */
  readonly rows: number;
}

/** The dispatch tally of one reconciled role. */
export interface SearchRoleDispatches {
  readonly dispatches: SearchCostDispatches;
  readonly role: string;
}

/**
 * Ordered by role, then family; every per-role list covers every requested role. Transaction
 * control is counted apart from statements.
 */
export interface SearchStatementCounters {
  readonly commits: readonly SearchRoleCount[];
  readonly rollbacks: readonly SearchRoleCount[];
  /** Dispatched query cycles, each one completed top-level statement, transaction control included. */
  readonly roundTrips: readonly SearchRoleCount[];
  readonly statements: readonly SearchRoleStatements[];
  readonly transactions: readonly SearchRoleCount[];
}

export interface SearchStatementRecord<A, E> {
  readonly counters: SearchStatementCounters;
  readonly exit: Exit.Exit<A, E>;
}

/** One pg_stat_statements entry as read; its statement text is dropped by `searchStatementSnapshot`. */
export const SearchStatementRowSchema = Schema.Struct({
  calls: Schema.Number,
  queryid: Schema.String,
  role: Schema.String,
  rows: Schema.Number,
  since: Schema.String,
  statement: Schema.String,
  toplevel: Schema.Boolean,
});
export type SearchStatementRow = typeof SearchStatementRowSchema.Type;
/** pg_stat_statements_info: entries evicted and the last reset of all counters. */
export const SearchStatementInfoSchema = Schema.Struct({
  dealloc: Schema.Number,
  reset: Schema.String,
});
export type SearchStatementInfo = typeof SearchStatementInfoSchema.Type;

const BEGIN = 'BEGIN';
const COMMIT = 'COMMIT';
const ROLLBACK = 'ROLLBACK';
const SEPARATOR = '\u0000';

interface SnapshotEntry extends SearchCostStatementKind {
  readonly calls: number;
  readonly role: string;
  readonly rows: number;
  readonly since: string;
}

/** One snapshot without statement text: entries by (role, queryid, toplevel), and the server's info. */
export interface SearchStatementSnapshot {
  readonly entries: ReadonlyMap<string, SnapshotEntry>;
  readonly info: SearchStatementInfo;
}

/** Reduces the rows of one read to a snapshot; each statement text is replaced by its family here. */
export const searchStatementSnapshot = (
  rows: readonly SearchStatementRow[],
  info: SearchStatementInfo,
): SearchStatementSnapshot => ({
  entries: new Map(
    rows.map(({ calls, queryid, role, rows: affected, since, statement, toplevel }) => [
      [role, queryid, String(toplevel)].join(SEPARATOR),
      { ...searchCostStatementKind(statement), calls, role, rows: affected, since },
    ]),
  ),
  info,
});

const unavailable = (reason: string) => new SearchStatementCountersUnavailable({ reason });

/** Why the counters between two snapshots would be short, or `undefined` when they are complete. */
const shortCountReason = (before: SearchStatementSnapshot, after: SearchStatementSnapshot): string | undefined => {
  if (before.info.dealloc !== after.info.dealloc) {
    return 'pg_stat_statements evicted entries between the snapshots';
  }
  if (before.info.reset !== after.info.reset) {
    return 'pg_stat_statements was reset between the snapshots';
  }
  const changed = [...before.entries].map(([id, prior]) => ({ current: after.entries.get(id), prior }));
  if (changed.some(({ current }) => current === undefined)) {
    return 'An entry of the first snapshot is absent from the second';
  }
  if (changed.some(({ current, prior }) => current !== undefined && current.calls < prior.calls)) {
    return 'The calls of an entry decreased between the snapshots';
  }
  return changed.some(({ current, prior }) => current !== undefined && current.since !== prior.since)
    ? 'An entry was restarted between the snapshots'
    : undefined;
};

interface Delta extends SearchCostStatementKind {
  readonly calls: number;
  readonly role: string;
  readonly rows: number;
}

const byRoleAndFamily = (left: Delta, right: Delta): number => {
  const leftKey = `${left.role}${SEPARATOR}${left.family}`;
  const rightKey = `${right.role}${SEPARATOR}${right.family}`;
  return leftKey < rightKey ? -1 : Number(leftKey > rightKey);
};

/** The deltas of every entry that ran between the snapshots, merged by role and family. */
const deltasOf = (before: SearchStatementSnapshot, after: SearchStatementSnapshot): readonly Delta[] => {
  const merged = new Map<string, Delta>();
  for (const [id, entry] of after.entries) {
    const prior = before.entries.get(id);
    const calls = entry.calls - (prior?.calls ?? 0);
    const key = `${entry.role}${SEPARATOR}${entry.family}`;
    const known = merged.get(key);
    const rows = entry.rows - (prior?.rows ?? 0);
    const base = entry.control === undefined ? {} : { control: entry.control };
    merged.set(key, {
      ...base,
      calls: calls + (known?.calls ?? 0),
      family: entry.family,
      role: entry.role,
      rows: rows + (known?.rows ?? 0),
    });
  }
  return [...merged.values()].filter(({ calls }) => calls > 0).toSorted(byRoleAndFamily);
};

const byRole = (left: SearchRoleCount, right: SearchRoleCount): number =>
  left.role < right.role ? -1 : Number(left.role > right.role);

/** The completed calls `select` admits, for every role of `roles`, zeros included. */
const perRole = (
  roles: readonly string[],
  deltas: readonly Delta[],
  select: (delta: Delta) => boolean,
): readonly SearchRoleCount[] =>
  roles
    .map((role) => ({
      count: deltas.reduce((total, delta) => total + (delta.role === role && select(delta) ? delta.calls : 0), 0),
      role,
    }))
    .toSorted(byRole);

/** Why the dispatch tallies do not cover the completed statements, or `undefined` when they do. */
const coverageReason = (dispatched: readonly SearchRoleCount[], deltas: readonly Delta[]): string | undefined => {
  const roles = new Set(dispatched.map(({ role }) => role));
  if (roles.size === 0) {
    return 'No role was reconciled';
  }
  if (roles.size !== dispatched.length) {
    return 'A role has more than one dispatch tally';
  }
  if (dispatched.some(({ count }) => !Number.isSafeInteger(count) || count < 0)) {
    return 'A dispatch tally is not a natural number';
  }
  if (deltas.some(({ role }) => !roles.has(role))) {
    return 'A role ran statements without a dispatch tally';
  }
  const completed = perRole([...roles], deltas, () => true);
  return dispatched.toSorted(byRole).some(({ count }, index) => completed[index]?.count !== count)
    ? 'The completed statements of a role disagree with its dispatched query cycles'
    : undefined;
};

/**
 * The counters between two snapshots for the roles of `dispatched`, each with the query cycles its
 * clients dispatched over the same interval, or why they are unavailable: eviction, a reset, an
 * entry that vanished, went backwards or restarted would make them short, and a role whose
 * completed calls differ from its dispatched cycles (a rejected or multi-statement cycle) or that
 * has no dispatch tally would make them unreconciled, so none is returned then.
 */
export const searchStatementCounters = (
  before: SearchStatementSnapshot,
  after: SearchStatementSnapshot,
  dispatched: readonly SearchRoleCount[],
): Result.Result<SearchStatementCounters, SearchStatementCountersUnavailable> => {
  const deltas = deltasOf(before, after);
  const reason = shortCountReason(before, after) ?? coverageReason(dispatched, deltas);
  if (reason !== undefined) {
    return Result.fail(unavailable(reason));
  }
  const roles = dispatched.map(({ role }) => role);
  return Result.succeed({
    commits: perRole(roles, deltas, ({ control }) => control === COMMIT),
    rollbacks: perRole(roles, deltas, ({ control }) => control === ROLLBACK),
    roundTrips: dispatched.toSorted(byRole),
    statements: deltas.flatMap(({ calls, control, family, role, rows }) =>
      control === undefined ? [{ calls, family, role, rows }] : [],
    ),
    transactions: perRole(roles, deltas, ({ control }) => control === BEGIN),
  });
};

/** Reads one snapshot of the pg_stat_statements counters of `roles`, or why it cannot. */
export type SearchStatementSnapshots = (
  roles: readonly string[],
) => Effect.Effect<SearchStatementSnapshot, SearchStatementCountersUnavailable>;

/** Each role with the cycles its clients have dispatched so far. */
const openDispatches = (roles: readonly SearchRoleDispatches[]) =>
  Effect.sync(() => roles.map((entry) => ({ ...entry, from: entry.dispatches.cycles })));
/** The cycles each role's clients dispatched since `opened`. */
const closeDispatches = (opened: readonly (SearchRoleDispatches & { readonly from: number })[]) =>
  Effect.sync(() => opened.map(({ dispatches, from, role }) => ({ count: dispatches.cycles - from, role })));

/**
 * Runs `effect` once and returns its exit with the counters of `roles` between two snapshots
 * `snapshots` reads around it, each role with the cycles its clients dispatched in between. Fails
 * with `SearchStatementCountersUnavailable` when a snapshot cannot be read, or when the counters
 * would be short or disagree with the dispatched cycles, whatever the exit of `effect`: a database
 * error the effect caught still leaves its dispatched cycle uncompleted.
 */
export const reconcileSearchStatementsWith = <A, E, R>(
  snapshots: SearchStatementSnapshots,
  roles: readonly [SearchRoleDispatches, ...SearchRoleDispatches[]],
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* reconcileStatements() {
    const names = roles.map(({ role }) => role);
    const before = yield* snapshots(names);
    const opened = yield* openDispatches(roles);
    const exit = yield* Effect.exit(effect);
    const dispatched = yield* closeDispatches(opened);
    const after = yield* snapshots(names);
    const counters = yield* Effect.fromResult(searchStatementCounters(before, after, dispatched));
    const record: SearchStatementRecord<A, E> = { counters, exit };
    return record;
  });
