import type { SQL } from 'drizzle-orm';
import { Clock, Context, DateTime, Effect, Layer, Option, Semaphore } from 'effect';
import type { Result } from 'effect';

import type { PersistenceFailure } from '../database/persistence-failure.ts';
import type { AnyOutboxWorkerRegistration } from './definition.ts';

/** One admitted worker the board asks about, with the owner's own claim predicate. */
export interface WatchedOutboxWorker {
  readonly claimable: SQL | undefined;
  readonly registration: AnyOutboxWorkerRegistration;
}

/** Reads which of these workers have a delivery they could claim at `now`, in one statement. */
type ReadDueWorkers = (
  workers: readonly WatchedOutboxWorker[],
  now: Date,
) => Effect.Effect<ReadonlySet<string>, PersistenceFailure>;

export interface OutboxDueBoardService {
  /**
   * Whether any of these workers has claimable work. The first loop that asks within a slot reads the answer for every
   * worker of the host; the other loops take theirs from it, a failure included.
   */
  readonly anyDue: (
    workers: readonly WatchedOutboxWorker[],
    read: ReadDueWorkers,
  ) => Effect.Effect<boolean, PersistenceFailure>;
}

/** The host's shared answer to "who has work"; a loop that runs outside a host has none and asks for itself. */
export const OutboxDueBoard = Context.Reference<Option.Option<OutboxDueBoardService>>(
  '@app/core-runtime/outbox/due-board/OutboxDueBoard',
  { defaultValue: () => Option.none() },
);

interface BoardAnswer {
  readonly asked: ReadonlySet<string>;
  readonly due: Result.Result<ReadonlySet<string>, PersistenceFailure>;
  readonly slot: number;
}

/**
 * Slots are `slotMs` of the clock. An idle loop polls again at a slot boundary at most two slots ahead (see
 * `repeatWithIdleBackoff`), so work that becomes due just after a slot's answer waits no longer than the idle cap.
 */
const makeOutboxDueBoard = Effect.fn('OutboxDueBoard.make')(function* makeOutboxDueBoard(slotMs: number) {
  const permit = yield* Semaphore.make(1);
  const watched = new Map<string, WatchedOutboxWorker>();
  let latest: BoardAnswer | undefined;

  const answerSince = Effect.fnUntraced(function* answerSince(
    askedSlot: number,
    workerKeys: readonly string[],
    read: ReadDueWorkers,
  ) {
    const answer = latest;
    const now = yield* Clock.currentTimeMillis;
    const slot = Math.floor(now / slotMs);
    // An answer from a later slot than now was given before the clock was set back; keeping it would hide new work.
    if (
      answer !== undefined &&
      answer.slot >= askedSlot &&
      answer.slot <= slot &&
      workerKeys.every((key) => answer.asked.has(key))
    ) {
      return answer.due;
    }
    const workers = [...watched.values()];
    const due = yield* Effect.result(read(workers, DateTime.toDateUtc(DateTime.makeUnsafe(now))));
    latest = {
      asked: new Set(workers.map(({ registration }) => registration.descriptor.workerKey)),
      due,
      slot,
    };
    return due;
  });

  const board: OutboxDueBoardService = {
    anyDue: Effect.fnUntraced(function* anyDue(workers, read) {
      const workerKeys = workers.map(({ registration }) => registration.descriptor.workerKey);
      for (const worker of workers) {
        watched.set(worker.registration.descriptor.workerKey, worker);
      }
      const askedSlot = Math.floor((yield* Clock.currentTimeMillis) / slotMs);
      const due = yield* permit
        .withPermit(answerSince(askedSlot, workerKeys, read))
        .pipe(Effect.flatMap(Effect.fromResult));
      return workerKeys.some((key) => due.has(key));
    }),
  };
  return board;
});

/** One board for every loop of a host; `slotMs` is the loops' poll interval. */
export const outboxDueBoardLayer = (slotMs: number) =>
  Layer.effect(OutboxDueBoard, makeOutboxDueBoard(slotMs).pipe(Effect.map(Option.some)));
