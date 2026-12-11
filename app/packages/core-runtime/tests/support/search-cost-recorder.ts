import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { Socket as NetSocket } from 'node:net';

import { NodeSocket, NodeSocketServer } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Clock, Context, Data, Effect, Fiber, Option, Predicate, Queue, Result, Scheduler, Schema } from 'effect';
import type { Exit, Scope } from 'effect';
import { NetAddress } from 'effect/net';
import type { Reactivity } from 'effect/reactivity';
import { Socket } from 'effect/socket';
import type { SqlError } from 'effect/sql/SqlError';
import { TestClock } from 'effect/testing';

/*
 * Deterministic per-execution cost recorder for PR gates (F-5, P-8). No wall time is measured.
 *
 * - SQL is observed where it is dispatched: a PostgreSQL client built by `searchCostClient` runs
 *   each session over a stream whose writes are read at the stream itself, beneath any wrapper,
 *   after the driver has encoded them, once per query cycle: one extended-protocol cycle up to its
 *   `Sync`, or one simple `Query`. A cycle counts once the session stream has accepted its bytes,
 *   also when it then signals backpressure; a cycle the driver refuses before writing it (a
 *   checkout or an encoding failure) or that the stream refuses (by throwing, or because it is
 *   already destroyed, ending or errored) counts nothing; a cycle the server then rejects counts; a
 *   cycle the driver re-dispatches by itself (a stale prepared statement parsed again) counts again.
 *   Tracing, span propagation, timing, statement transformers and the `Connection` API play no
 *   part. Every cycle is one round trip, classified once by the statement text the server
 *   receives, so after any statement transformer: a transaction control (BEGIN, START, COMMIT, END,
 *   ROLLBACK, ABORT, SAVEPOINT, RELEASE, read across whitespace and comments) or a business
 *   statement under its family label. Controls count apart from statements, whether the driver or
 *   the caller sent them; `ROLLBACK [WORK | TRANSACTION] TO` is a savepoint control, never a full
 *   rollback. Only the family label or the control is kept, never the text, its parameters or
 *   protocol bytes.
 * - Attribution: a cycle belongs to the recording whose execution issued it. The execution runs in
 *   an asynchronous context of its recording, which every fiber it forks keeps across suspensions
 *   and which the callbacks those fibers schedule inherit. An observed client never multiplexes, so
 *   each of its sessions writes every cycle synchronously from the fiber that issued it: the
 *   context of the write is the issuing recording's, whichever client view, connection or
 *   transaction it went through and whoever else shares the client. Code outside every recording
 *   reports nothing. Nothing of a recording is kept once it ends. Limit: work the execution hands to
 *   a fiber started outside it (a long-lived worker) is that fiber's, not the execution's.
 * - Coverage: besides the observed streams, every Node socket a client dials or a server accepts is
 *   watched from its creation, and a socket whose first write opens a PostgreSQL session is a
 *   generic session. A recording dies instead of returning SQL counts that would read as idle when
 *   its execution writes on a generic session (a statement, a transaction control, a reserved
 *   connection's raw SQL, a connection's startup), when a generic session writes outside every
 *   recording while it runs (a multiplexed session may then be sending a statement the execution
 *   queued), or when a generic session that asked for encryption is open while it runs. Limit: a
 *   client driven over a custom stream that is not a Node socket is seen only if `searchCostClient`
 *   built it.
 * - Owner calls, mints, redemptions, evidence rows and bytes: the gate's fakes report them
 *   through `SearchCostRecorder`.
 * - Causal depth: every owner call parks for one step of the recording's own logical axis before
 *   it runs; the axis is private to the recording and never moves a clock the execution uses for
 *   deadlines or sleeps. Depth is the longest chain of owner calls in which each one starts inside
 *   the previous one or at or after its end. It is exact whenever owner calls are the only thing
 *   the execution waits for: concurrent calls then start at the same step and do not add up,
 *   nested and dependent calls do. It is never lower than the true chain, because a successor
 *   always starts at or after its predecessor's end; it over-counts only when a concurrent branch
 *   also waits on a sleep or on real asynchronous work, so a call of that branch starts after an
 *   unrelated call ended.
 * - One recording at a time per TestClock: a recording that would overlap another on the same
 *   clock is a defect. The execution lives only as long as its recording: when the recording fails
 *   (live bound, defect, interruption) the execution is interrupted and its finalizers have run
 *   before the clock is released.
 */

/** A family label is the content of the statement's leading block comment, e.g. `catalog-search-source fence`. */
const FAMILY_COMMENT = /^\s*\/\*\s*(?<family>[a-z][a-z0-9-]*(?: [a-zA-Z0-9.:-]+)?)\s*\*\//u;
/** Statements without a recognised family comment share this label. */
export const SEARCH_COST_UNTAGGED = 'untagged';
const LABEL = /^[a-z][a-z0-9.:/-]{0,199}$/u;
const BEGIN = 'BEGIN';
const COMMIT = 'COMMIT';
const ROLLBACK = 'ROLLBACK';
const ROLLBACK_TO = 'ROLLBACK TO';
/** The commands that control a transaction; anything else is a statement. */
const ABORT = 'ABORT';
const END = 'END';
const START = 'START';
const CONTROL_COMMANDS: ReadonlySet<string> = new Set([
  ABORT,
  BEGIN,
  COMMIT,
  END,
  'RELEASE',
  ROLLBACK,
  'SAVEPOINT',
  START,
]);
/** What a control command means; savepoints and `ROLLBACK TO` count as round trips only. */
const CONTROL_MEANINGS: ReadonlyMap<string, string> = new Map([
  [ABORT, ROLLBACK],
  [BEGIN, BEGIN],
  [COMMIT, COMMIT],
  [END, COMMIT],
  [ROLLBACK, ROLLBACK],
  [START, BEGIN],
]);
/** The optional noise word of `ROLLBACK [WORK | TRANSACTION] TO [SAVEPOINT] name`. */
const ROLLBACK_NOISE: ReadonlySet<string> = new Set(['TRANSACTION', 'WORK']);
const BLOCK_OPEN = '/*';
const BLOCK_CLOSE = '*/';
const LINE_COMMENT = '--';
/** PostgreSQL ends a line comment at a line feed or at a carriage return. */
const LINE_END = /[\n\r]/u;
/** PostgreSQL's whitespace: space, tab, line feed, carriage return, form feed and vertical tab. */
const WHITESPACE = /^[\t\n\v\f\r ]$/u;
const WORD = /^[a-z_]+/iu;
/** Live time between two looks at an execution that waits on something other than an owner call. */
const LIVE_POLL_MILLIS = 1;
/** Live time an execution may take before the recorder dies; below the 120 s test timeout. */
export const SEARCH_COST_LIVE_BOUND_MILLIS = 60_000;

export interface SearchCostOptions {
  /** Live time the execution may take before the recording dies; `SEARCH_COST_LIVE_BOUND_MILLIS` by default. */
  readonly liveBoundMillis?: number;
}

export interface SearchCostCount {
  readonly count: number;
  readonly key: string;
}

/** The cost of one execution. Lists are ordered by key. */
export interface SearchCostLedger {
  readonly bytes: readonly SearchCostCount[];
  /**
   * Longest chain of governed owner calls (serial hops); local transactions are not depth units,
   * they are counted by `transactions`; exact when owner calls are the execution's only clock
   * waits; otherwise an upper bound, never an under-count.
   */
  readonly causalDepth: number;
  readonly commits: number;
  readonly evidenceRows: number;
  readonly mints: number;
  readonly ownerCalls: number;
  readonly ownerCallTargets: readonly SearchCostCount[];
  readonly redemptions: number;
  readonly rollbacks: number;
  /** Query cycles dispatched to the server: business attempts plus transaction controls. */
  readonly roundTrips: number;
  readonly statementFamilies: readonly SearchCostCount[];
  /** Dispatched business attempts; a driver re-dispatch is a second attempt. */
  readonly statements: number;
  /** Top-level transactions begun (BEGIN). */
  readonly transactions: number;
}

export interface SearchCostRecord<A, E> {
  readonly exit: Exit.Exit<A, E>;
  readonly ledger: SearchCostLedger;
}

export interface SearchCostRecorderService {
  /** Adds payload bytes under a channel label, for example `page` or `response`. */
  readonly bytes: (channel: string, count: number) => Effect.Effect<void>;
  readonly evidenceRows: (count: number) => Effect.Effect<void>;
  readonly mint: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** One governed owner call to `target`; nested and later calls deepen the causal chain. */
  readonly ownerCall: (target: string) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly redemption: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export class SearchCostRecorder extends Context.Service<SearchCostRecorder, SearchCostRecorderService>()(
  '@app/core-runtime/tests/support/search-cost-recorder/SearchCostRecorder',
) {}

/** Ids of the owner calls the current fiber runs inside, outermost first. */
const EnclosingOwnerCalls = Context.Reference<readonly number[]>(
  '@app/core-runtime/tests/support/search-cost-recorder/EnclosingOwnerCalls',
  { defaultValue: () => [] },
);

interface OwnerCallSpan {
  readonly enclosing: readonly number[];
  end?: number;
  readonly start: number;
  readonly target: string;
}

interface CostCounters {
  evidenceRows: number;
  mints: number;
  redemptions: number;
}

/** What the execution's fibers are doing, as the settling driver sees it. */
interface Activity {
  /** Tasks the execution's fibers scheduled that have not run yet. */
  pending: number;
}

/** The recording's private logical axis of owner-call steps; no clock reads or moves it. */
interface DepthAxis {
  /** Owner calls parked at the current step, each resumed when the driver advances it. */
  readonly parked: Set<() => void>;
  step: number;
}

/** The dispatched query cycles of one recording. */
interface SqlTally {
  /** Transaction controls by meaning (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `ROLLBACK TO`). */
  readonly controls: Map<string, number>;
  readonly statements: Map<string, number>;
  /** Writes on PostgreSQL sessions whose query cycles are not observed, which may be the execution's. */
  unobserved: number;
}

interface CostState {
  readonly activity: Activity;
  readonly bytes: Map<string, number>;
  readonly counters: CostCounters;
  readonly depth: DepthAxis;
  readonly ownerCalls: OwnerCallSpan[];
  readonly sql: SqlTally;
}

const increment = (counts: Map<string, number>, key: string, by = 1): void => {
  counts.set(key, (counts.get(key) ?? 0) + by);
};
const sorted = (counts: ReadonlyMap<string, number>): readonly SearchCostCount[] =>
  [...counts]
    .map(([key, count]) => ({ count, key }))
    .toSorted((left, right) => (left.key < right.key ? -1 : Number(left.key > right.key)));
const sum = (counts: ReadonlyMap<string, number>): number => {
  let total = 0;
  for (const count of counts.values()) {
    total += count;
  }
  return total;
};

/** The family label of one compiled statement; the text itself is dropped here. */
export const searchCostStatementFamily = (sql: string): string =>
  FAMILY_COMMENT.exec(sql)?.groups?.['family'] ?? SEARCH_COST_UNTAGGED;

/**
 * The index of the first character at or after `from` that is neither whitespace nor inside a
 * comment, as PostgreSQL reads them: line comments ending at a line feed or carriage return, and
 * block comments that nest.
 */
const skipIgnorable = (text: string, from: number): number => {
  let index = from;
  let depth = 0;
  while (index < text.length) {
    if (text.startsWith(BLOCK_OPEN, index)) {
      depth += 1;
      index += BLOCK_OPEN.length;
    } else if (depth > 0) {
      const closes = text.startsWith(BLOCK_CLOSE, index);
      depth -= closes ? 1 : 0;
      index += closes ? BLOCK_CLOSE.length : 1;
    } else if (text.startsWith(LINE_COMMENT, index)) {
      const end = text.slice(index).search(LINE_END);
      index = end === -1 ? text.length : index + end + 1;
    } else if (WHITESPACE.test(text.charAt(index))) {
      index += 1;
    } else {
      return index;
    }
  }
  return index;
};

/** Up to `count` leading keywords, uppercased, read across whitespace and comments; nothing else of the text is kept. */
const leadingKeywords = (text: string, count: number): readonly string[] => {
  const keywords: string[] = [];
  let index = skipIgnorable(text, 0);
  let word = WORD.exec(text.slice(index))?.[0];
  while (word !== undefined && keywords.length < count) {
    keywords.push(word.toUpperCase());
    index = skipIgnorable(text, index + word.length);
    word = WORD.exec(text.slice(index))?.[0];
  }
  return keywords;
};

/** Whether `ROLLBACK` is followed, across comments, by `[WORK | TRANSACTION] TO`: a rollback to a savepoint. */
const rollsBackToSavepoint = ([, second, third]: readonly string[]): boolean =>
  second === 'TO' || (second !== undefined && ROLLBACK_NOISE.has(second) && third === 'TO');

/** How one sent SQL text counts; nothing else of the text is kept. */
export interface SearchCostStatementKind {
  /**
   * For transaction control only: `BEGIN`, `COMMIT` or `ROLLBACK` for a control that opens or ends
   * a transaction, otherwise the savepoint command (`SAVEPOINT`, `RELEASE`, `ROLLBACK TO`).
   */
  readonly control?: string;
  /** The family label of a statement, or the command of a control. */
  readonly family: string;
}

/** Classifies one SQL text by its command after the leading comments; any other statement keeps its family comment. */
export const searchCostStatementKind = (sql: string): SearchCostStatementKind => {
  const keywords = leadingKeywords(sql, 3);
  const [keyword] = keywords;
  if (keyword === undefined || !CONTROL_COMMANDS.has(keyword)) {
    return { family: searchCostStatementFamily(sql) };
  }
  const command = keyword === ROLLBACK && rollsBackToSavepoint(keywords) ? ROLLBACK_TO : keyword;
  return { control: CONTROL_MEANINGS.get(command) ?? command, family: command };
};

/**
 * Longest chain of owner calls: a call follows another when it started inside it or at or after
 * its end. Every owner call starts at least one unit after anything it follows, so ordering by
 * start is a topological order.
 */
const causalDepth = (calls: readonly OwnerCallSpan[]): number => {
  const order = calls.map((call, id) => ({ call, id })).toSorted((left, right) => left.call.start - right.call.start);
  const depths = new Map<number, number>();
  let deepest = 0;
  for (const { call, id } of order) {
    let before = 0;
    for (const candidate of order) {
      const precedes =
        candidate.id !== id &&
        (call.enclosing.includes(candidate.id) ||
          (candidate.call.end !== undefined && candidate.call.end <= call.start));
      before = precedes ? Math.max(before, depths.get(candidate.id) ?? 0) : before;
    }
    depths.set(id, before + 1);
    deepest = Math.max(deepest, before + 1);
  }
  return deepest;
};

const ledgerOf = (state: CostState): SearchCostLedger => {
  const targets = new Map<string, number>();
  for (const { target } of state.ownerCalls) {
    increment(targets, target);
  }
  return {
    bytes: sorted(state.bytes),
    causalDepth: causalDepth(state.ownerCalls),
    commits: state.sql.controls.get(COMMIT) ?? 0,
    evidenceRows: state.counters.evidenceRows,
    mints: state.counters.mints,
    ownerCalls: state.ownerCalls.length,
    ownerCallTargets: sorted(targets),
    redemptions: state.counters.redemptions,
    rollbacks: state.sql.controls.get(ROLLBACK) ?? 0,
    roundTrips: sum(state.sql.statements) + sum(state.sql.controls),
    statementFamilies: sorted(state.sql.statements),
    statements: sum(state.sql.statements),
    transactions: state.sql.controls.get(BEGIN) ?? 0,
  };
};

const checkedLabel = (label: string): Effect.Effect<string> =>
  LABEL.test(label) ? Effect.succeed(label) : Effect.die('A search cost label must be a stable lowercase key');
const checkedCount = (count: number): Effect.Effect<number> =>
  Number.isSafeInteger(count) && count >= 0 ? Effect.succeed(count) : Effect.die('A search cost count must be natural');

const addCounter = (counters: CostCounters, counter: keyof CostCounters, by: number): Effect.Effect<void> =>
  Effect.sync(() => {
    counters[counter] += by;
  });

const counted =
  (counters: CostCounters, counter: keyof CostCounters) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.andThen(addCounter(counters, counter, 1), effect);

const finishOwnerCall = (span: OwnerCallSpan, depth: DepthAxis): Effect.Effect<void> =>
  Effect.sync(() => {
    span.end = depth.step;
  });

/** One owner call's step: parked from registration until the driver advances the axis, or until it is interrupted. */
const depthStep = (depth: DepthAxis): Effect.Effect<void> =>
  Effect.callback<boolean>((resume) => {
    const release = (): void => resume(Effect.succeed(true));
    depth.parked.add(release);
    return Effect.sync(() => {
      depth.parked.delete(release);
    });
  }).pipe(Effect.asVoid);

/** Moves the axis one step and resumes every owner call parked at the step before. */
const advanceDepth = (depth: DepthAxis): Effect.Effect<void> =>
  Effect.sync(() => {
    const released = [...depth.parked];
    depth.parked.clear();
    depth.step += 1;
    for (const release of released) {
      release();
    }
  });

const ownerCall =
  (calls: OwnerCallSpan[], depth: DepthAxis, target: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function* recordOwnerCall() {
      const label = yield* checkedLabel(target);
      const enclosing = yield* EnclosingOwnerCalls;
      const span: OwnerCallSpan = { enclosing, start: depth.step, target: label };
      const id = calls.push(span) - 1;
      return yield* depthStep(depth).pipe(
        Effect.andThen(effect),
        Effect.provideService(EnclosingOwnerCalls, [...enclosing, id]),
        Effect.ensuring(finishOwnerCall(span, depth)),
      );
    });

const makeService = (state: CostState): SearchCostRecorderService => ({
  bytes: (channel, count) =>
    Effect.flatMap(Effect.all([checkedLabel(channel), checkedCount(count)]), ([label, bytes]) =>
      Effect.sync(() => increment(state.bytes, label, bytes)),
    ),
  evidenceRows: (count) =>
    Effect.flatMap(checkedCount(count), (rows) => addCounter(state.counters, 'evidenceRows', rows)),
  mint: counted(state.counters, 'mints'),
  ownerCall: (target) => ownerCall(state.ownerCalls, state.depth, target),
  redemption: counted(state.counters, 'redemptions'),
});

/**
 * The recording whose execution is running: every fiber of a recorded execution runs in its
 * recording's asynchronous context, and so does every callback such a fiber schedules. Code outside
 * every recording runs in none.
 */
const writingContext = new AsyncLocalStorage<SqlTally>();
/** The recordings running now, whatever their clock. */
const activeRecordings = new Set<SqlTally>();

/** Every query cycle dispatched by the observed clients that share it, attributed to a recording or not. */
export interface SearchCostDispatches {
  cycles: number;
}
export const searchCostDispatches = (): SearchCostDispatches => ({ cycles: 0 });

/** The duplex stream the PostgreSQL driver runs one session over (its `stream` option). */
export type SearchCostSessionStream = ReturnType<NonNullable<PgClient.PgClientConfig['stream']>>;

/** Why the transport refused to carry a session: it could not read the session's query cycles. */
const SearchCostTransportRefused = Data.TaggedError('SearchCostTransportRefused')<{ readonly reason: string }>;
type TransportRefusal = InstanceType<typeof SearchCostTransportRefused>;

const refused = (reason: string) => Result.fail(new SearchCostTransportRefused({ reason }));
const MALFORMED = 'A PostgreSQL frontend message is malformed';

/** Startup request codes after which the session is encrypted and its cycles cannot be read. */
const ENCRYPTION_REQUESTS: ReadonlySet<number> = new Set([80_877_103, 80_877_104]);
/** A startup packet carries the protocol version, major version in the high 16 bits. */
const PROTOCOL_3_FIRST = 196_608;
const PROTOCOL_3_END = 262_144;
/** The length and code fields that open every startup-phase message. */
const STARTUP_HEADER = 8;
const TYPE_BIND = 0x42;
const TYPE_CLOSE = 0x43;
const TYPE_PARSE = 0x50;
const TYPE_QUERY = 0x51;
const TYPE_SYNC = 0x53;
const CLOSE_STATEMENT = 0x53;
const UNTAGGED_KIND: SearchCostStatementKind = { family: SEARCH_COST_UNTAGGED };
const NO_CYCLE = Result.succeed(Option.none<SearchCostStatementKind>());

/** What one observed session knows: statement kinds by prepared name, never their text. */
interface TransportSession {
  /** The kind of the cycle being written: its bound statement, or its parsed one before a Bind. */
  cycle: Option.Option<SearchCostStatementKind>;
  readonly named: Map<string, SearchCostStatementKind>;
  pending: Buffer;
  startup: boolean;
  unnamed: Option.Option<SearchCostStatementKind>;
}

/** The NUL-terminated string at `from` and the offset after it. */
const cString = (body: Buffer, from: number): Option.Option<readonly [string, number]> => {
  const end = body.indexOf(0, from);
  return end === -1 ? Option.none() : Option.some([body.toString('utf-8', from, end), end + 1]);
};
/** The two NUL-terminated strings at the start of `body`. */
const twoStrings = (body: Buffer): Option.Option<readonly [string, string]> =>
  Option.flatMap(cString(body, 0), ([first, next]) => Option.map(cString(body, next), ([second]) => [first, second]));

/** Records a Parse: the statement's kind under its name, reduced from the text at once. */
const parseMessage = (session: TransportSession, body: Buffer) => {
  const parsed = twoStrings(body);
  if (Option.isNone(parsed)) {
    return refused(MALFORMED);
  }
  const [name, query] = parsed.value;
  const kind = searchCostStatementKind(query);
  if (name === '') {
    session.unnamed = Option.some(kind);
  } else {
    session.named.set(name, kind);
  }
  session.cycle = Option.some(kind);
  return NO_CYCLE;
};

/** Records a Bind: the cycle executes the named or unnamed statement. */
const bindMessage = (session: TransportSession, body: Buffer) => {
  const bound = twoStrings(body);
  if (Option.isNone(bound)) {
    return refused(MALFORMED);
  }
  const [, statement] = bound.value;
  const kind = statement === '' ? session.unnamed : Option.fromUndefinedOr(session.named.get(statement));
  if (Option.isNone(kind)) {
    return refused('A Bind names a statement this session never parsed');
  }
  session.cycle = kind;
  return NO_CYCLE;
};

/** Records a Close of a prepared statement: its name no longer has a kind. */
const closeMessage = (session: TransportSession, body: Buffer) => {
  const name = cString(body, 1);
  if (Option.isNone(name)) {
    return refused(MALFORMED);
  }
  if (body[0] === CLOSE_STATEMENT) {
    session.named.delete(name.value[0]);
  }
  return NO_CYCLE;
};

/** Ends the cycle being written at its Sync. */
const syncMessage = (session: TransportSession) => {
  const kind = Option.getOrElse(session.cycle, () => UNTAGGED_KIND);
  session.cycle = Option.none();
  return Result.succeed(Option.some(kind));
};

/** Applies one typed frontend message; the kind of the cycle it ends, if it ends one. */
const frontendMessage = (
  session: TransportSession,
  type: number,
  body: Buffer,
): Result.Result<Option.Option<SearchCostStatementKind>, TransportRefusal> => {
  switch (type) {
    case TYPE_PARSE: {
      return parseMessage(session, body);
    }
    case TYPE_BIND: {
      return bindMessage(session, body);
    }
    case TYPE_CLOSE: {
      return closeMessage(session, body);
    }
    case TYPE_SYNC: {
      return syncMessage(session);
    }
    case TYPE_QUERY: {
      const query = cString(body, 0);
      return Option.isNone(query)
        ? refused(MALFORMED)
        : Result.succeed(Option.some(searchCostStatementKind(query.value[0])));
    }
    default: {
      return NO_CYCLE;
    }
  }
};

/** Applies one untyped startup-phase message: a startup packet ends the phase, an encryption request is refused. */
const startupMessage = (session: TransportSession, frame: Buffer) => {
  if (frame.length < STARTUP_HEADER) {
    return refused(MALFORMED);
  }
  const code = frame.readInt32BE(4);
  if (ENCRYPTION_REQUESTS.has(code)) {
    return refused('An encrypted PostgreSQL session hides its query cycles from the transport');
  }
  session.startup = code < PROTOCOL_3_FIRST || code >= PROTOCOL_3_END;
  return NO_CYCLE;
};

/** The query cycles that complete in `chunk`, in order; a partial message waits for the next chunk. */
const observeChunk = (
  session: TransportSession,
  chunk: Buffer,
): Result.Result<readonly SearchCostStatementKind[], TransportRefusal> => {
  const cycles: SearchCostStatementKind[] = [];
  let pending = Buffer.concat([session.pending, chunk]);
  let header = session.startup ? 4 : 5;
  while (pending.length >= header) {
    const length = session.startup ? pending.readInt32BE(0) : pending.readInt32BE(1) + 1;
    if (length < header) {
      return refused(MALFORMED);
    }
    if (pending.length < length) {
      break;
    }
    const step = session.startup
      ? startupMessage(session, pending.subarray(0, length))
      : frontendMessage(session, pending[0] ?? 0, pending.subarray(header, length));
    if (Result.isFailure(step)) {
      return Result.fail(step.failure);
    }
    cycles.push(...Option.toArray(step.success));
    pending = pending.subarray(length);
    header = session.startup ? 4 : 5;
  }
  session.pending = pending;
  return Result.succeed(cycles);
};

const bytesOf = (chunk: Uint8Array): Buffer => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

/** The session streams of clients built by `searchCostClient`. */
const observedStreams = new WeakSet<SearchCostSessionStream>();
/**
 * Generic PostgreSQL sessions that asked to be encrypted and have not since started in plaintext:
 * their later writes go through an encryption layer the recorder cannot watch.
 */
const encryptedSessions = new Set<SearchCostSessionStream>();

/** What a stream calls once a write has been handled. */
type WriteDone = (error: Error | null | undefined) => void;
/** A stream's own `write`, taking every argument a caller may pass after the chunk. */
type StreamWrite = (chunk: Uint8Array, encoding?: BufferEncoding | WriteDone, written?: WriteDone) => boolean;

/** The stream's own `write`, before any replacement, called as the caller called the replacement. */
const ownWrite = (stream: SearchCostSessionStream): StreamWrite => {
  const send = stream.write.bind(stream);
  return (chunk, encoding, written) =>
    Predicate.isString(encoding) ? send(chunk, encoding, written) : send(chunk, encoding ?? written);
};

/** Whether a write is a whole startup-phase message whose code is `accepted`: a startup packet or a request to encrypt. */
const startupCode = (chunk: Uint8Array, accepted: (code: number) => boolean): boolean => {
  if (!ArrayBuffer.isView(chunk) || chunk.byteLength < STARTUP_HEADER) {
    return false;
  }
  const frame = bytesOf(chunk);
  const length = frame.readInt32BE(0);
  return length >= STARTUP_HEADER && length <= frame.length && accepted(frame.readInt32BE(4));
};
const isProtocol3 = (code: number): boolean => code >= PROTOCOL_3_FIRST && code < PROTOCOL_3_END;

/** Marks the recording of the writing execution, or every running one when no recording is writing, as uncertified. */
const uncertify = (): void => {
  const writer = writingContext.getStore();
  for (const tally of writer === undefined ? activeRecordings : [writer]) {
    tally.unobserved += 1;
  }
};

/** What a generic session is, as its writes so far show. */
interface GenericSession {
  /** Whether its first write has been seen. */
  decided: boolean;
  /** It asked to be encrypted and has not since started in plaintext. */
  encrypting: boolean;
  /** Its first write opened a PostgreSQL session. */
  postgres: boolean;
}

/**
 * Applies one write of a generic session. Its first write decides whether it carries PostgreSQL at
 * all: a protocol 3 startup packet in plaintext, or a request to encrypt; a later startup packet
 * after such a request means the server declined to encrypt.
 */
const genericWritten = (session: GenericSession, chunk: Uint8Array): void => {
  const startup = startupCode(chunk, isProtocol3);
  const encryption = startupCode(chunk, (code) => ENCRYPTION_REQUESTS.has(code));
  if (!session.decided) {
    session.decided = true;
    session.postgres = startup || encryption;
  }
  session.encrypting = encryption || (session.encrypting && !startup);
};

/**
 * Watches one stream of a client not built by `searchCostClient`. Its writes are never counted: a
 * write of a PostgreSQL session uncertifies the recording whose execution made it or, outside
 * every recording, every running recording, because a multiplexed session may be sending a
 * statement a recorded execution queued. An encrypted session uncertifies every recording that runs
 * while it is open. The stream receives every write unchanged.
 */
const watchGenericStream = (stream: SearchCostSessionStream): void => {
  const session: GenericSession = { decided: false, encrypting: false, postgres: false };
  const send = ownWrite(stream);
  stream.once('close', () => {
    encryptedSessions.delete(stream);
  });
  stream.write = (chunk: Uint8Array, encoding?: BufferEncoding | WriteDone, written?: WriteDone): boolean => {
    if (!observedStreams.has(stream)) {
      genericWritten(session, chunk);
      if (session.encrypting) {
        encryptedSessions.add(stream);
      } else {
        encryptedSessions.delete(stream);
      }
      if (session.postgres) {
        uncertify();
      }
    }
    return send(chunk, encoding, written);
  };
};

/* Every Node socket a client dials or a server accepts is watched from its creation, before it writes. */
const SocketMessage = Schema.Struct({ socket: Schema.instanceOf(NetSocket) });
for (const channel of ['net.client.socket', 'net.server.socket']) {
  subscribe(channel, (message) => {
    Option.map(Schema.decodeUnknownOption(SocketMessage)(message), ({ socket }) => watchGenericStream(socket));
  });
}

/** Publishes dispatched cycles: in `dispatches` always, and in the recording whose execution wrote them. */
const tallyCycles = (dispatches: SearchCostDispatches, cycles: readonly SearchCostStatementKind[]): void => {
  dispatches.cycles += cycles.length;
  const writer = writingContext.getStore();
  if (writer === undefined) {
    return;
  }
  for (const { control, family } of cycles) {
    increment(control === undefined ? writer.statements : writer.controls, control ?? family);
  }
};

/**
 * A session stream of an observed client: every write the driver makes on it is read as it is
 * made, and the query cycles it carries are published once the stream has accepted them, whatever
 * backpressure it then signals. A write the stream refuses publishes nothing: one that throws, one
 * on a stream that is already destroyed, ending or errored (Node then returns false and reports the
 * failure later), and one that fails at once and so destroys the stream. The transport keeps the
 * kind of each prepared statement by name, never its text, parameters or bytes. A write it cannot
 * read (not bytes, a malformed message, an encryption request: connect it to a plaintext endpoint)
 * destroys the session instead of reaching the stream.
 */
const observeStream = (stream: SearchCostSessionStream, dispatches: SearchCostDispatches): SearchCostSessionStream => {
  const session: TransportSession = {
    cycle: Option.none(),
    named: new Map(),
    pending: Buffer.alloc(0),
    startup: true,
    unnamed: Option.none(),
  };
  const send = ownWrite(stream);
  observedStreams.add(stream);
  stream.write = (chunk: Uint8Array, encoding?: BufferEncoding | WriteDone, written?: WriteDone): boolean => {
    const cycles = ArrayBuffer.isView(chunk) ? observeChunk(session, bytesOf(chunk)) : refused(MALFORMED);
    if (Result.isFailure(cycles)) {
      stream.destroy(cycles.failure);
      return false;
    }
    const open = stream.writable;
    const accepted = send(chunk, encoding, written);
    if (open && !stream.destroyed && stream.errored === null) {
      tallyCycles(dispatches, cycles.success);
    }
    return accepted;
  };
  return stream;
};

/** Options of an observed client: those of `PgClient.makeClient`, without its own `stream` and `multiplex`. */
export type SearchCostClientOptions = Omit<PgClient.PgClientConfig, 'multiplex' | 'stream'>;

/**
 * A PostgreSQL client whose query cycles a recording can count: each session runs over the
 * plaintext stream `connect` opens, every cycle it dispatches is counted in `dispatches` and in the
 * recording whose execution issued it. The client never multiplexes: a multiplexed session writes
 * the statements several fibers queued in one batch, from whichever fiber or reply flushes it, so
 * the write would not carry each cycle's issuer, whereas a single-statement session writes every
 * cycle from the fiber that issued it. The number of cycles does not depend on it: every statement
 * is one cycle either way. Recordings refuse SQL sent on PostgreSQL sessions not built here.
 */
export const searchCostClient = (
  options: SearchCostClientOptions,
  connect: () => SearchCostSessionStream,
  dispatches: SearchCostDispatches,
): Effect.Effect<PgClient.PgClient, SqlError, Scope.Scope | Reactivity.Reactivity> =>
  PgClient.makeClient({ ...options, multiplex: false, stream: () => observeStream(connect(), dispatches) });

/**
 * The ambient scheduler, counting the tasks the execution's fibers schedule until they run, so the
 * driver knows when every runnable fiber of the execution has reached its own park.
 */
const trackingScheduler = (parent: Scheduler.Scheduler, activity: Activity): Scheduler.Scheduler => ({
  executionMode: parent.executionMode,
  makeDispatcher: () => {
    const dispatcher = parent.makeDispatcher();
    return {
      flush: () => dispatcher.flush(),
      scheduleTask: (task, priority) => {
        activity.pending += 1;
        dispatcher.scheduleTask(() => {
          activity.pending -= 1;
          task();
        }, priority);
      },
    };
  },
  shouldYield: (fiber) => parent.shouldYield(fiber),
});

/** The clocks a recording currently claims. */
const claimedClocks = new WeakSet<Clock.Clock>();
/** Claims the current clock for one recording; a second recording on it is a defect. */
const claimClock = Clock.clockWith((clock) =>
  claimedClocks.has(clock)
    ? Effect.die('Search cost recordings must not overlap on one TestClock')
    : Effect.sync(() => {
        claimedClocks.add(clock);
        return clock;
      }),
);
const releaseClock = (clock: Clock.Clock): Effect.Effect<void> =>
  Effect.sync(() => {
    claimedClocks.delete(clock);
  });

const liveNow = TestClock.withLive(Clock.currentTimeMillis);
const livePause = TestClock.withLive(Effect.sleep(LIVE_POLL_MILLIS));

/**
 * Drives the execution to its exit: one step of the private depth axis at a time, and only while
 * an owner call is parked and no other fiber of the execution can still run; otherwise it waits on
 * the live clock, so real asynchronous work is awaited. It never moves the execution's clock.
 */
const settle = <A, E>(fiber: Fiber.Fiber<A, E>, state: CostState, deadline: number): Effect.Effect<Exit.Exit<A, E>> =>
  Effect.suspend(() => {
    const exit = fiber.pollUnsafe();
    if (exit !== undefined) {
      return Effect.succeed(exit);
    }
    const step = state.depth.parked.size > 0 && state.activity.pending === 0 ? advanceDepth(state.depth) : livePause;
    return Effect.andThen(step, liveNow).pipe(
      Effect.flatMap((now) =>
        now > deadline
          ? Effect.die('The recorded execution did not settle within the live bound')
          : settle(fiber, state, deadline),
      ),
    );
  });

/**
 * Forks the execution into its recording's asynchronous context. Its fiber enters the context as
 * its first step, inside the scope its own resumption runs in, so the context ends with that
 * slice; every suspension then keeps it, every fiber it forks takes it along and the callbacks
 * they schedule inherit it.
 */
const forkRecorded = <A, E, R>(execution: Effect.Effect<A, E, R>, tally: SqlTally) =>
  Effect.forkChild(
    Effect.andThen(
      Effect.sync(() => {
        writingContext.enterWith(tally);
      }),
      execution,
    ),
  );

/** The execution lives only as long as its recording: however the driver ends, it is interrupted and awaited. */
const runExecution = <A, E, R>(execution: Effect.Effect<A, E, R>, state: CostState, deadline: number) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(forkRecorded(execution, state.sql), (fiber) =>
      restore(settle(fiber, state, deadline)).pipe(Effect.ensuring(Fiber.interrupt(fiber))),
    ),
  );

const recordClaimed = <A, E, R>(effect: Effect.Effect<A, E, R>, liveBoundMillis: number) =>
  Effect.gen(function* recordExecutionCost() {
    const state: CostState = {
      activity: { pending: 0 },
      bytes: new Map(),
      counters: { evidenceRows: 0, mints: 0, redemptions: 0 },
      depth: { parked: new Set(), step: 0 },
      ownerCalls: [],
      sql: { controls: new Map(), statements: new Map(), unobserved: 0 },
    };
    const scheduler = yield* Scheduler.Scheduler;
    const deadline = (yield* liveNow) + liveBoundMillis;
    const execution = effect.pipe(
      Effect.provideService(SearchCostRecorder, makeService(state)),
      Effect.provideService(Scheduler.Scheduler, trackingScheduler(scheduler, state.activity)),
    );
    const exit = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        activeRecordings.add(state.sql);
        state.sql.unobserved += encryptedSessions.size;
      }),
      () => runExecution(execution, state, deadline),
      () => Effect.sync(() => activeRecordings.delete(state.sql)),
    );
    if (state.sql.unobserved > 0) {
      return yield* Effect.die(
        'The execution wrote on a PostgreSQL session without observed dispatch (build its client with searchCostClient); its cost cannot be certified',
      );
    }
    const record: SearchCostRecord<A, E> = { exit, ledger: ledgerOf(state) };
    return record;
  });

/**
 * Runs `effect` as one execution and returns its exit and its cost. Needs the TestClock (every
 * `effect-rstest` test has it) only to wait on live time; it never moves it. Owner calls advance
 * the recording's private depth axis, one step per causal step, while a call is parked and every
 * other runnable fiber of the execution has reached its own park. The execution's own sleeps and
 * deadlines move only when the caller adjusts the TestClock. CPU work and real asynchronous work
 * (a promise, a PostgreSQL statement) are awaited on the live clock. An execution that has not
 * exited after the live bound (`SEARCH_COST_LIVE_BOUND_MILLIS` unless `options` sets one) is a
 * defect, never a partial ledger, and is interrupted and awaited before the recording ends. A
 * failed execution returns its exit and its measured ledger. A recording during which a PostgreSQL
 * session of a client not built by `searchCostClient` wrote for the execution, or outside every
 * recording, dies: its SQL counts cannot be certified. Recordings on one TestClock must not
 * overlap: the later one dies before it runs anything.
 */
export const recordSearchCost = <A, E, R>(effect: Effect.Effect<A, E, R>, options: SearchCostOptions = {}) =>
  Effect.acquireUseRelease(
    claimClock,
    () => recordClaimed(effect, options.liveBoundMillis ?? SEARCH_COST_LIVE_BOUND_MILLIS),
    releaseClock,
  );

/*
 * A scripted PostgreSQL backend: the server side of the wire, observing on its own what it
 * receives, so that a proof compares the recorder's counts with what the peer actually got.
 */

const LOOPBACK = '127.0.0.1';
const PROTOCOL_3 = 196_608;
const LATIN1 = 'latin1';
/* Type bytes shared by several protocol messages. */
/** Frontend Close, backend CommandComplete, the code field of an error. */
const C_BYTE = 'C';
/** Frontend Execute, backend ErrorResponse, the failed transaction status. */
const E_BYTE = 'E';
/** Frontend Sync, the severity field of an error, the statement target of a Close. */
const S_BYTE = 'S';
const IDLE = 'I';
const IN_TRANSACTION = 'T';
const FAILED = E_BYTE;
const LOGIN_REFUSED = '28P01';
const LEADING_COMMENTS = /^(?:\s|\/\*[^]*?\*\/)*/u;
const TO_SAVEPOINT = /\bto\b/iu;
const OPENING: ReadonlySet<string> = new Set([BEGIN, START]);
const CLOSING: ReadonlySet<string> = new Set([ABORT, COMMIT, END, ROLLBACK]);

/** A SQLSTATE for a statement the backend refuses, by its text and whether its cycle reused a prepared name. */
export type SearchCostRefusal = (text: string, reused: boolean) => string | undefined;

export interface SearchCostScriptedBackend {
  /** Opens the next prepared session stream; a stream past the prepared ones is already destroyed. */
  readonly connect: () => SearchCostSessionStream;
  /** The statement text each received query cycle executed, in order; test memory only. */
  readonly cycles: readonly string[];
}

export interface SearchCostScriptedBackendOptions {
  /** Whether the backend trusts every login (the default) or refuses all. */
  readonly login?: boolean;
  /** What the backend refuses; nothing by default. */
  readonly refuse?: SearchCostRefusal;
  /** How many sessions are prepared: the client's and the spares, for example for a cancel request. Two by default. */
  readonly sessions?: number;
}

interface BackendSession {
  /** The statement text of the cycle being received; empty before its Parse or Bind. */
  current: string;
  failed: boolean;
  readonly named: Map<string, string>;
  readonly parsedHere: Set<string>;
  status: string;
  unnamed: string;
}

const int32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(value);
  return bytes;
};
const terminated = (text: string): Buffer => Buffer.from(`${text}\u0000`, 'utf-8');
const backendMessage = (type: string, ...parts: readonly Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type, LATIN1), int32(body.length + 4), body]);
};
const readyForQuery = (status: string): Buffer => backendMessage('Z', Buffer.from(status, LATIN1));
const errorResponse = (code: string): Buffer =>
  backendMessage(
    E_BYTE,
    Buffer.from(S_BYTE, LATIN1),
    terminated('ERROR'),
    Buffer.from(C_BYTE, LATIN1),
    terminated(code),
    Buffer.from('M', LATIN1),
    terminated('scripted refusal'),
    Buffer.alloc(1),
  );
const NOTHING = Buffer.alloc(0);

/** The NUL-terminated string at `from` and the offset after it; an empty string past the end. */
const stringAt = (body: Buffer, from: number): readonly [string, number] => {
  const end = body.indexOf(0, from);
  return end === -1 ? ['', body.length] : [body.toString('utf-8', from, end), end + 1];
};
const commandOf = (text: string): string => (text.replace(LEADING_COMMENTS, '').split(/[\s;]/u)[0] ?? '').toUpperCase();
const statusAfter = (status: string, text: string): string => {
  const command = commandOf(text);
  if (OPENING.has(command) || (command === ROLLBACK && TO_SAVEPOINT.test(text))) {
    return IN_TRANSACTION;
  }
  return CLOSING.has(command) ? IDLE : status;
};

const refuseWith = (session: BackendSession, code: string): Buffer => {
  session.failed = true;
  session.status = session.status === IDLE ? IDLE : FAILED;
  return errorResponse(code);
};

const backendParse = (session: BackendSession, refuse: SearchCostRefusal | undefined, body: Buffer): Buffer => {
  const [name, next] = stringAt(body, 0);
  const [query] = stringAt(body, next);
  if (name === '') {
    session.unnamed = query;
  } else {
    session.named.set(name, query);
    session.parsedHere.add(name);
  }
  session.current = query;
  const code = refuse?.(query, false);
  return code === undefined ? backendMessage('1') : refuseWith(session, code);
};

const backendBind = (session: BackendSession, refuse: SearchCostRefusal | undefined, body: Buffer): Buffer => {
  const [, next] = stringAt(body, 0);
  const [name] = stringAt(body, next);
  const text = name === '' ? session.unnamed : (session.named.get(name) ?? '');
  session.current = text;
  const code = refuse?.(text, name !== '' && !session.parsedHere.has(name));
  return code === undefined ? backendMessage('2') : refuseWith(session, code);
};

const backendExecute = (session: BackendSession): Buffer => {
  const command = commandOf(session.current);
  session.status = statusAfter(session.status, session.current);
  return backendMessage(C_BYTE, terminated(command === 'SELECT' ? 'SELECT 0' : command));
};

const backendSync = (session: BackendSession, cycles: string[]): Buffer => {
  cycles.push(session.current);
  session.current = '';
  session.failed = false;
  session.parsedHere.clear();
  return readyForQuery(session.status);
};

/** The reply to one typed frontend message; nothing for a message the backend skips after an error. */
const backendReply = (
  session: BackendSession,
  refuse: SearchCostRefusal | undefined,
  cycles: string[],
  type: string,
  body: Buffer,
): Buffer => {
  if (type === S_BYTE) {
    return backendSync(session, cycles);
  }
  if (session.failed) {
    return NOTHING;
  }
  switch (type) {
    case 'P': {
      return backendParse(session, refuse, body);
    }
    case 'B': {
      return backendBind(session, refuse, body);
    }
    case 'D': {
      return backendMessage('n');
    }
    case E_BYTE: {
      return backendExecute(session);
    }
    case C_BYTE: {
      if (body[0] === S_BYTE.codePointAt(0)) {
        session.named.delete(stringAt(body, 1)[0]);
      }
      return backendMessage('3');
    }
    default: {
      return NOTHING;
    }
  }
};

/** The backend side of one session: the reply to each chunk the client writes. */
const backendSession = (refuse: SearchCostRefusal | undefined, login: boolean, cycles: string[]) => {
  const session: BackendSession = {
    current: '',
    failed: false,
    named: new Map(),
    parsedHere: new Set(),
    status: IDLE,
    unnamed: '',
  };
  let pending = Buffer.alloc(0);
  let startup = true;
  /** The length of the first complete message in `pending`, or zero while it is incomplete. */
  const complete = (): number => {
    const header = startup ? 4 : 5;
    const length = pending.length < header ? 0 : pending.readInt32BE(header - 4) + header - 4;
    return pending.length < length ? 0 : length;
  };
  /** The reply to the first message of `pending`, `length` bytes long. */
  const replyTo = (length: number): Buffer => {
    if (!startup) {
      return backendReply(session, refuse, cycles, pending.toString(LATIN1, 0, 1), pending.subarray(5, length));
    }
    if (pending.readInt32BE(4) !== PROTOCOL_3) {
      return NOTHING;
    }
    startup = false;
    return login
      ? Buffer.concat([backendMessage('R', int32(0)), backendMessage('K', int32(1), int32(2)), readyForQuery(IDLE)])
      : errorResponse(LOGIN_REFUSED);
  };
  return (chunk: Uint8Array): Buffer => {
    pending = Buffer.concat([pending, chunk]);
    const replies: Buffer[] = [];
    let length = complete();
    while (length > 0) {
      replies.push(replyTo(length));
      pending = pending.subarray(length);
      length = complete();
    }
    return Buffer.concat(replies);
  };
};

/** Serves one PostgreSQL session on the dialled end of a socket pair until it closes. */
const serveSession = (socket: Socket.Socket, refuse: SearchCostRefusal | undefined, login: boolean, cycles: string[]) =>
  Effect.scoped(
    Effect.gen(function* serveBackendSession() {
      const pull = yield* Socket.readerBytes(socket);
      const { write } = yield* socket.writer;
      const receive = backendSession(refuse, login, cycles);
      const answer = (reply: Buffer) => (reply.length > 0 ? write(reply) : Effect.void);
      return yield* pull.pipe(
        Effect.flatMap((chunks) => answer(Buffer.concat(chunks.map(receive)))),
        Effect.forever,
      );
    }),
  ).pipe(Effect.catchTag('SocketError', () => Effect.void));

/**
 * A scripted PostgreSQL backend for the scope of a test, over loopback socket pairs: the driver's
 * session stream is the accepted end of a pair, the backend serves the dialled end. It trusts every
 * login (or refuses all with `login` false), answers every statement with no rows, refuses what
 * `refuse` names with its SQLSTATE, and records each query cycle it receives, independently of the
 * recorder: it is the peer a proof compares a ledger with.
 */
export const searchCostScriptedBackend = ({
  login = true,
  refuse,
  sessions = 2,
}: SearchCostScriptedBackendOptions = {}) =>
  Effect.gen(function* listenScriptedBackend() {
    const cycles: string[] = [];
    const accepted = yield* Queue.unbounded<SearchCostSessionStream>();
    const server = yield* NodeSocketServer.make({ host: LOOPBACK, port: 0 });
    /* The server pauses what it accepts; the driver reads its session stream as a fresh connection. */
    const keepAccepted = Effect.serviceOption(NodeSocket.NetSocket).pipe(
      Effect.flatMap((stream) =>
        Option.isSome(stream) ? Queue.offer(accepted, stream.value.resume()) : Effect.die('No accepted stream'),
      ),
      Effect.andThen(Effect.never),
    );
    yield* server.run(() => keepAccepted).pipe(Effect.forkScoped);
    const { address } = server;
    if (!NetAddress.isInetAddress(address)) {
      return yield* Effect.die('The scripted backend must bind one loopback TCP port');
    }
    const pair = Effect.gen(function* dialSessionPair() {
      const dialled = yield* NodeSocket.makeNet({ host: LOOPBACK, port: address.port });
      yield* serveSession(dialled, refuse, login, cycles).pipe(Effect.forkScoped);
      return yield* Queue.take(accepted);
    });
    const ready = [...(yield* Effect.replicateEffect(pair, sessions))];
    /* One more session, closed at once: what `connect` opens once the prepared ones are taken. */
    const exhausted = yield* pair;
    exhausted.destroy(new SearchCostTransportRefused({ reason: 'The scripted backend has no prepared session left' }));
    const backend: SearchCostScriptedBackend = { connect: () => ready.shift() ?? exhausted, cycles };
    return backend;
  });
