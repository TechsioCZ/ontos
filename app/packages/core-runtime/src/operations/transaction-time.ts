import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Cause, Clock, Context, DateTime, Duration, Effect, Exit, Option, Predicate, Ref, Schema } from 'effect';
import type { CoreDbExecutor, CoreTransaction } from '../db/types.ts';
import { OperationContextUnavailable } from './errors.ts';

const transactionTimeUnavailable = (cause?: unknown): OperationContextUnavailable => {
  const failure = new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'The trusted operation time could not be established',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const readOperationTime = (database: Pick<CoreDbExecutor, 'execute'>, statement: SQL) =>
  database.execute<{ readonly operation_at: Date }>(statement, 'objects').pipe(
    Effect.mapError(transactionTimeUnavailable),
    Effect.flatMap((rows) => {
      const [row] = rows;
      if (row === undefined || !Predicate.isDate(row.operation_at) || !Number.isFinite(row.operation_at.getTime())) {
        return Effect.fail(transactionTimeUnavailable());
      }
      return Effect.succeed(DateTime.fromDateUnsafe(row.operation_at));
    }),
  );

/** Reads PostgreSQL's immutable start time for this open transaction; outside one, the time of this one statement. */
export const trustedTransactionTime = (database: Pick<CoreDbExecutor, 'execute'>) =>
  readOperationTime(database, sql`select transaction_timestamp() as operation_at`);

/**
 * Reads PostgreSQL's `statement_timestamp()` of this one statement: the start of the statement Core
 * issues now, so it is never earlier than any lock wait (a composition fence) earlier in the same
 * transaction, unlike `transaction_timestamp()`.
 */
export const trustedStatementTime = (transaction: CoreTransaction) =>
  readOperationTime(transaction, sql`select statement_timestamp() as operation_at`);

/**
 * The clock of an owner step: the database's own `clock_timestamp()`, asked afresh every time. Core provides it to every
 * owner step, over the step's open transaction where there is one. Without Core there is none, and it fails closed.
 */
export const TrustedClock = Context.Reference<Effect.Effect<DateTime.Utc, OperationContextUnavailable>>(
  '@app/core-runtime/operations/transaction-time/TrustedClock',
  { defaultValue: () => Effect.failSync(transactionTimeUnavailable) },
);

/**
 * One instant the database stated and when, on this process's monotonic clock, it was asked for and had answered. The
 * database was in it somewhere between the two, so at any later moment its clock is between the instant plus the time
 * since the answer and the instant plus the time since the question.
 */
export interface TrustedInstant {
  readonly answeredAtNanos: bigint;
  readonly askedAtNanos: bigint;
  readonly statedAt: DateTime.Utc;
}

type ClockDatabase = Pick<CoreDbExecutor, 'execute'>;
const askDatabaseClock = (database: ClockDatabase) =>
  readOperationTime(database, sql`select clock_timestamp() as operation_at`);

/**
 * How Core reads the clock of a database. Only a test that moves time stands its own clock here, because it cannot move
 * PostgreSQL's; no production code provides it.
 */
export const DatabaseClock = Context.Reference<
  (database: ClockDatabase) => Effect.Effect<DateTime.Utc, OperationContextUnavailable>
>('@app/core-runtime/operations/transaction-time/DatabaseClock', { defaultValue: () => askDatabaseClock });

/** A clock a test moves is asked every time: an instant PostgreSQL stated beside it says nothing about it. */
const isClockMoved = DatabaseClock.pipe(Effect.map((ask) => ask !== askDatabaseClock));

/** The newest instant one request holds, shared by every step and transaction of it: they all read one database. */
interface HeldTrustedInstantState {
  newest: TrustedInstant | null;
  /** The latest millisecond this request already stated as reached, so its own times never run backwards. */
  reachedMillis: number;
}
const HeldTrustedInstant = Context.Reference<HeldTrustedInstantState | null>(
  '@app/core-runtime/operations/transaction-time/HeldTrustedInstant',
  { defaultValue: () => null },
);

/** Two clocks of the same rate drift apart by less than a statement takes; past this the database is asked again. */
const TRUSTED_INSTANT_REUSE = Duration.toNanosUnsafe(Duration.seconds(1));

/** Keeps an instant a statement of this request already carried, so nothing asks the database for it again. */
export const holdTrustedInstant = (instant: TrustedInstant) =>
  HeldTrustedInstant.pipe(
    Effect.flatMap((held) =>
      Effect.sync(() => {
        if (held !== null) {
          held.newest = instant;
          held.reachedMillis = Math.max(held.reachedMillis, DateTime.toEpochMillis(instant.statedAt));
        }
      }),
    ),
  );

const readTrustedInstant = Effect.gen(function* readTrustedInstant() {
  const askedAtNanos = yield* Clock.monotonicTimeNanos;
  const statedAt = yield* Effect.flatten(TrustedClock);
  const instant: TrustedInstant = { answeredAtNanos: yield* Clock.monotonicTimeNanos, askedAtNanos, statedAt };
  yield* holdTrustedInstant(instant);
  return instant;
});

/**
 * An owner's "now". Every owner asks the one database clock, so an instant asked for later is never earlier than one
 * another owner already put on its proof, and an owner routine never sees one ahead of its own clock. Never compare or
 * mix it with the application clock. Ask once where a computation starts, and again where a proof states its end.
 */
export const trustedNow = readTrustedInstant.pipe(Effect.map(({ statedAt }) => statedAt));

const heldTrustedInstant = Effect.gen(function* heldTrustedInstant() {
  const held = yield* HeldTrustedInstant;
  const newest = held?.newest ?? null;
  return newest !== null && (yield* Clock.monotonicTimeNanos) - newest.askedAtNanos < TRUSTED_INSTANT_REUSE
    ? newest
    : yield* readTrustedInstant;
});

const millisBetween = (from: bigint, to: bigint) => Duration.toMillis(Duration.nanos(to - from));

/** The database's clock is at `instant` or earlier than this now. */
export const latestAfter = ({ askedAtNanos, statedAt }: TrustedInstant) =>
  Clock.monotonicTimeNanos.pipe(
    Effect.map((nanos) =>
      // The database states microseconds and a `Date` keeps the millisecond they began in.
      DateTime.makeUnsafe(DateTime.toEpochMillis(statedAt) + 1 + Math.ceil(millisBetween(askedAtNanos, nanos))),
    ),
  );

/**
 * "Now" for judging what another owner stated: no database clock is past it. A proof issued during this very request is
 * never ahead of it, and one that ended is never still current at it. It costs no statement while the request holds an
 * instant. Never write it, state it on a proof or give it to an owner routine: that is `trustedNowAtEarliest`.
 */
export const trustedNowAtLatest = Effect.gen(function* trustedNowAtLatest() {
  return (yield* isClockMoved) ? yield* trustedNow : yield* latestAfter(yield* heldTrustedInstant);
});

/**
 * "Now" for what this owner writes, states on a proof or gives to a routine: the database's clock already reached it, so
 * nobody finds it in the future. It costs no statement while the request holds an instant. It may be behind an instant
 * another owner stated a moment ago, so never judge a proof with it: that is `trustedNowAtLatest`.
 */
export const trustedNowAtEarliest = Effect.gen(function* trustedNowAtEarliest() {
  if (yield* isClockMoved) {
    return yield* trustedNow;
  }
  const { answeredAtNanos, statedAt } = yield* heldTrustedInstant;
  const elapsed = Math.floor(millisBetween(answeredAtNanos, yield* Clock.monotonicTimeNanos));
  const held = yield* HeldTrustedInstant;
  const reached = Math.max(held?.reachedMillis ?? 0, DateTime.toEpochMillis(statedAt) + elapsed);
  if (held !== null) {
    held.reachedMillis = reached;
  }
  return DateTime.makeUnsafe(reached);
});

/** How far the two clocks may drift apart while an instant is reused; far more than a second of drift is. */
const DRIFT_MILLIS = 1;

const secondOf = (millis: number) => Math.floor(millis / 1000);

/**
 * The whole second a database is in, for a process that asks many times a second. One answer of `askMillis` (the
 * database's epoch milliseconds) is reused for at most a second and only while it settles which second the database is
 * in: where its bounds fall into two seconds, the database is asked again. So the result is the one the database would
 * give, never a second behind or ahead of it.
 */
export const databaseSecondClock = <Failure>(askMillis: Effect.Effect<number, Failure>) => {
  const kept = Ref.makeUnsafe(
    Option.none<{ readonly answeredAtNanos: bigint; readonly askedAtNanos: bigint; readonly statedMillis: number }>(),
  );
  const ask = Effect.gen(function* askDatabase() {
    const askedAtNanos = yield* Clock.monotonicTimeNanos;
    const statedMillis = yield* askMillis;
    const answeredAtNanos = yield* Clock.monotonicTimeNanos;
    yield* Ref.set(kept, Option.some({ answeredAtNanos, askedAtNanos, statedMillis }));
    return secondOf(statedMillis);
  });
  return Effect.fnUntraced(function* databaseSecond() {
    const held = yield* Ref.get(kept);
    if (Option.isNone(held)) {
      return yield* ask;
    }
    const { answeredAtNanos, askedAtNanos, statedMillis } = held.value;
    const now = yield* Clock.monotonicTimeNanos;
    const earliest = secondOf(statedMillis + millisBetween(answeredAtNanos, now) - DRIFT_MILLIS);
    const latest = secondOf(statedMillis + millisBetween(askedAtNanos, now) + DRIFT_MILLIS);
    return now - askedAtNanos < TRUSTED_INSTANT_REUSE && earliest === latest ? latest : yield* ask;
  });
};

/** Runs an owner step on the clock of `database`: its open transaction, or the pool where none is open. */
export const withTrustedClock =
  (database: Pick<CoreDbExecutor, 'execute'>) =>
  <Value, Failure, Requirements>(step: Effect.Effect<Value, Failure, Requirements>) =>
    step.pipe(
      Effect.updateService(TrustedClock, () => DatabaseClock.pipe(Effect.flatMap((ask) => ask(database)))),
      Effect.updateService(HeldTrustedInstant, (held) => held ?? { newest: null, reachedMillis: 0 }),
    );

/**
 * The clock an owner step could not read. A step with no failure of its own for it dies with it, so the runtime looks
 * for it in the cause and answers the outage the caller also gets when the database fails anywhere else.
 */
export const lostClockOf = (cause: Cause.Cause<unknown>): Option.Option<OperationContextUnavailable> => {
  for (const reason of cause.reasons) {
    if (Cause.isDieReason(reason) && Schema.is(OperationContextUnavailable)(reason.defect)) {
      return Option.some(reason.defect);
    }
  }
  return Option.none();
};

/** Answers a clock lost anywhere in `program` as that typed outage. */
export const answerLostClock = Effect.fnUntraced(function* answerLostClock<Value, Failure, Requirements>(
  program: Effect.Effect<Value, Failure, Requirements>,
): Effect.fn.Return<Value, Failure | OperationContextUnavailable, Requirements> {
  const exit = yield* Effect.exit(program);
  const lost = Exit.isFailure(exit) ? lostClockOf(exit.cause) : Option.none<OperationContextUnavailable>();
  return yield* Option.isSome(lost) ? Effect.fail(lost.value) : exit;
});

/**
 * The select-list item `operation_at`: PostgreSQL's `statement_timestamp()`, the start of the statement
 * that carries it. Carried by a statement issued after a composition fence returned, it is never earlier
 * than that lock wait, unlike `transaction_timestamp()` or the start of the fence statement itself.
 */
export const trustedStatementTimeColumn: SQL = sql`statement_timestamp() as operation_at`;

/** Decodes the `operation_at` column: a valid `Date` PostgreSQL returned, as a UTC instant. */
export const TrustedOperationTimeSchema = Schema.DateTimeUtcFromDate;
