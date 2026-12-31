import { Deferred, Effect, Fiber, Stream } from 'effect';
import type { SqlConnection } from 'effect/sql';
import { expect, it } from 'effect-rstest';

import { rollbackOn, transactionSession, transactionSessionOf } from '../../src/db/transaction-opening.ts';

/** A native session that records every message batch; `hold` runs before the answer to a batch. */
const recordingConnection = (hold: (batch: readonly string[]) => Effect.Effect<void> = () => Effect.void) => {
  const sent: string[][] = [];
  const answer = (batch: string[]) =>
    Effect.suspend(() => {
      sent.push(batch);
      return hold(batch);
    });
  const single = (sql: string) => answer([sql]).pipe(Effect.as([]));
  const native: SqlConnection.Connection = {
    execute: single,
    executeRaw: single,
    executeStream: () => Stream.empty,
    executeUnprepared: single,
    executeValues: single,
    executeValuesUnprepared: single,
  };
  const batching: SqlConnection.Connection = {
    ...native,
    executeBatch: (statements) =>
      answer(statements.map(([sql]) => sql)).pipe(Effect.as(statements.map(([sql]) => [{ sql }]))),
  };
  return { batching, native, sent };
};

const rows = (connection: SqlConnection.Connection, sql: string) => connection.execute(sql, [], (result) => result);

it.effect('answers the opening statement with its own rows', () =>
  Effect.gen(function* ownRows() {
    const { batching, sent } = recordingConnection();
    const connection = transactionSession(batching);
    const session = yield* transactionSessionOf(connection);
    yield* session.begin('BEGIN');
    expect(yield* rows(connection, 'select 1')).toEqual([{ sql: 'select 1' }]);
    expect(sent).toEqual([['BEGIN', 'select 1']]);
  }),
);

it.effect('sends BEGIN again after an interrupted opening, so later work never leaves the transaction', () =>
  Effect.gen(function* interruptedOpening() {
    const reached = yield* Deferred.make<boolean>();
    const { batching, sent } = recordingConnection((batch) =>
      batch.includes('select slow') ? Deferred.succeed(reached, true).pipe(Effect.andThen(Effect.never)) : Effect.void,
    );
    const connection = transactionSession(batching);
    const session = yield* transactionSessionOf(connection);
    yield* session.begin('BEGIN');
    const slow = yield* Effect.forkChild(rows(connection, 'select slow'));
    yield* Deferred.await(reached);
    yield* Fiber.interrupt(slow);
    yield* rows(connection, 'select next');
    yield* session.end(rollbackOn);
    expect(sent).toEqual([['BEGIN', 'select slow'], ['BEGIN', 'select next'], ['ROLLBACK']]);
  }),
);

it.effect('ends a transaction on the server once anything was sent, and only then', () =>
  Effect.gen(function* endedTransactions() {
    const { batching, sent } = recordingConnection((batch) =>
      batch.includes('select broken') ? Effect.die('connection lost') : Effect.void,
    );
    const connection = transactionSession(batching);
    const session = yield* transactionSessionOf(connection);
    yield* session.begin('BEGIN');
    yield* session.end(rollbackOn);
    expect(sent).toEqual([]);

    yield* session.begin('BEGIN');
    yield* Effect.exit(rows(connection, 'select broken'));
    yield* session.end(rollbackOn);
    expect(sent).toEqual([['BEGIN', 'select broken'], ['ROLLBACK']]);
  }),
);

it.effect('opens the transaction first on a connection that cannot batch', () =>
  Effect.gen(function* withoutBatch() {
    const { native, sent } = recordingConnection();
    const connection = transactionSession(native);
    const session = yield* transactionSessionOf(connection);
    yield* session.begin('BEGIN');
    yield* rows(connection, 'select 1');
    yield* rows(connection, 'select 2');
    expect(sent).toEqual([['BEGIN'], ['select 1'], ['select 2']]);
  }),
);
