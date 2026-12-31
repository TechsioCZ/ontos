import { Effect, MutableRef, Schema, Semaphore, Stream } from 'effect';
import type { SqlConnection, SqlError } from 'effect/sql';

type Connection = SqlConnection.Connection;
type Statements = Parameters<NonNullable<Connection['executeBatch']>>[0];
type Rows = readonly SqlConnection.Row[];
type Answer<Value> = Effect.Effect<Value, SqlError.SqlError>;

/**
 * Unnamed statements in one round trip, so a transaction control or a one-off opening never fills the prepared
 * statement cache. `executeBatch` is optional on a connection; one without it runs the statements in order.
 */
const batchOn = (native: Connection, statements: Statements): Answer<readonly Rows[]> =>
  native.executeBatch?.(statements) ??
  Effect.forEach(statements, ([sql, params]) => native.executeUnprepared(sql, params, (rows) => rows), {
    concurrency: 1,
  });

/**
 * A reserved session whose `BEGIN` travels with its transaction's first statement.
 *
 * `BEGIN` alone costs every transaction a round trip that answers nothing. PostgreSQL accepts it in the same message
 * batch as the next statement, which then runs inside the transaction with its own snapshot, exactly as if it had been
 * sent afterwards.
 *
 * Statements of concurrent fibers wait until the opening one is answered, so none can reach the server ahead of `BEGIN`.
 * After an opening statement that failed or was interrupted the next one sends `BEGIN` again: an aborted transaction
 * refuses it, an open one only warns, and a transaction the server never saw is opened, so no statement can ever run
 * outside its transaction.
 */
class TransactionSession implements Connection {
  private readonly gate = Semaphore.makeUnsafe(1);
  private readonly native: Connection;
  /** `owed` until the server confirmed BEGIN; `sent` once any statement of the transaction left for the server. */
  private readonly state = MutableRef.make({ begin: 'BEGIN', owed: false, sent: false });

  constructor(native: Connection) {
    this.native = native;
    // The driver's raw text query reads its own fields from the connection it handed out. A field may only be added:
    // one that replaced a method here would send its statement without the owed BEGIN.
    Object.assign(this, Object.fromEntries(Object.entries(native).filter(([field]) => !(field in this))));
  }

  /** Asks for a transaction; the first statement, not this call, sends `BEGIN`. */
  begin(begin: string): Effect.Effect<void> {
    return Effect.sync(() => MutableRef.set(this.state, { begin, owed: true, sent: false }));
  }

  /** Runs COMMIT or ROLLBACK on the native session, unless the server never heard of the transaction. */
  end(control: (native: Connection) => Answer<void>): Answer<void> {
    return Effect.suspend(() => {
      const { owed, sent } = MutableRef.get(this.state);
      return owed && !sent ? Effect.void : control(this.native);
    });
  }

  /** Sends a `BEGIN` still owed on its own, for a call that cannot share its round trip. */
  open(): Answer<void> {
    return this.afterOpening(() => Effect.void, Effect.asVoid(this.withBegin([])));
  }

  execute(...[sql, params, transformRows]: Parameters<Connection['execute']>): Answer<Rows> {
    return this.afterOpening(
      () => this.native.execute(sql, params, transformRows),
      this.firstRows(sql, params, transformRows),
    );
  }

  executeBatch(statements: Statements): Answer<readonly Rows[]> {
    return this.afterOpening(() => batchOn(this.native, statements), this.withBegin(statements));
  }

  executeRaw(...[sql, params]: Parameters<Connection['executeRaw']>): ReturnType<Connection['executeRaw']> {
    return this.separately(this.native.executeRaw(sql, params));
  }

  executeStream(
    ...[sql, params, transformRows]: Parameters<Connection['executeStream']>
  ): ReturnType<Connection['executeStream']> {
    return this.open().pipe(Effect.as(this.native.executeStream(sql, params, transformRows)), Stream.unwrap);
  }

  executeUnprepared(...[sql, params, transformRows]: Parameters<Connection['executeUnprepared']>): Answer<Rows> {
    return this.afterOpening(
      () => this.native.executeUnprepared(sql, params, transformRows),
      this.firstRows(sql, params, transformRows),
    );
  }

  executeValues(...[sql, params]: Parameters<Connection['executeValues']>): ReturnType<Connection['executeValues']> {
    return this.separately(this.native.executeValues(sql, params));
  }

  executeValuesUnprepared(
    ...[sql, params]: Parameters<Connection['executeValuesUnprepared']>
  ): ReturnType<Connection['executeValuesUnprepared']> {
    return this.separately(this.native.executeValuesUnprepared(sql, params));
  }

  /** `alone`, asked of the driver only once the transaction is open; until then `first`, one caller at a time. */
  private afterOpening<Value>(alone: () => Answer<Value>, first: Answer<Value>): Answer<Value> {
    const opened = Effect.suspend(() => (MutableRef.get(this.state).owed ? this.confirming(first) : alone()));
    return Effect.suspend(() => (MutableRef.get(this.state).owed ? this.gate.withPermit(opened) : alone()));
  }

  private confirming<Value>(first: Answer<Value>): Answer<Value> {
    const mark = (progress: { readonly owed: boolean }) =>
      Effect.sync(() => MutableRef.update(this.state, ({ begin }) => ({ begin, sent: true, ...progress })));
    return mark({ owed: true }).pipe(
      Effect.andThen(first),
      Effect.tap(() => mark({ owed: false })),
    );
  }

  /** The statements behind the owed `BEGIN` in one round trip, answered without its empty result. */
  private withBegin(statements: Statements): Answer<readonly Rows[]> {
    return Effect.suspend(() => batchOn(this.native, [[MutableRef.get(this.state).begin, []], ...statements])).pipe(
      Effect.map((results) => results.slice(1)),
    );
  }

  private firstRows(...[sql, params, transformRows]: Parameters<Connection['execute']>): Answer<Rows> {
    return this.withBegin([[sql, params]]).pipe(
      Effect.map(([rows = []]) => (transformRows === undefined ? rows : transformRows(rows))),
    );
  }

  /** For results the driver's batch cannot carry, such as positional rows or the command tag. */
  private separately<Value>(statement: Answer<Value>): Answer<Value> {
    return this.open().pipe(Effect.andThen(statement));
  }
}

const isTransactionSession = Schema.is(Schema.instanceOf(TransactionSession));

export const transactionSession = (native: Connection): Connection => new TransactionSession(native);

/** The session behind a transaction's connection. Only `transactionSession` reserves connections for one. */
export const transactionSessionOf = (connection: Connection): Effect.Effect<TransactionSession> =>
  isTransactionSession(connection)
    ? Effect.succeed(connection)
    : Effect.die('A transaction ran on a connection its client did not reserve');

export const rollbackOn = (native: Connection): Answer<void> => Effect.asVoid(batchOn(native, [['ROLLBACK', []]]));
