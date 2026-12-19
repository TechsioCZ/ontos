import { PgClient } from '@effect/sql-pg';
import { Effect, Function as Fn, Layer, Stream } from 'effect';
import type { Reactivity } from 'effect/reactivity';
import { SqlClient, Statement } from 'effect/sql';
import type { Acquirer, Connection } from 'effect/sql/SqlConnection';
import type { SqlError } from 'effect/sql/SqlError';

/**
 * Test double of the `PgClient` service over scripted in-memory connections.
 *
 * Statements, transactions, and savepoints run through Effect's own `SqlClient` with the PostgreSQL
 * compiler, so Drizzle executes exactly as it does against the native driver. Notifications and raw text results are
 * outside the scripted protocol and die when used.
 */
export const scriptedPgClientLayer = (
  acquirer: Acquirer,
): Layer.Layer<PgClient.PgClient, never, Reactivity.Reactivity> =>
  Layer.effect(
    PgClient.PgClient,
    Effect.gen(function* makeScriptedPgClient() {
      // Transaction control mirrors the native PgClient so scripted fixtures observe its exact statements.
      const client = yield* SqlClient.make({
        acquirer,
        compiler: PgClient.makeCompiler(),
        driver: 'pg',
        prepareTransactionControls: true,
        releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
        spanAttributes: [['db.system.name', 'postgresql']],
      });
      const notificationsUnavailable = Effect.die('Notifications are unavailable on a scripted PostgreSQL client');
      return PgClient.PgClient.of(
        Object.assign(client, {
          config: {},
          json: Fn.flow(Statement.custom<PgClient.PgCustom>('PgJson'), (segment) => Statement.fragment([segment])),
          listen: () => notificationsUnavailable,
          notify: () => notificationsUnavailable,
          [PgClient.TypeId]: PgClient.TypeId,
          poolStats: Effect.succeed({ acquiring: 0, idle: 0, max: 1, min: 1, pending: 0, used: 1 }),
          queryTextValues: () => Effect.die('Raw text results are unavailable on a scripted PostgreSQL client'),
        }),
      );
    }),
  );

export const testSqlConnection = (
  execute: (sql: string, params: readonly unknown[]) => Effect.Effect<readonly object[], SqlError>,
): Connection => {
  const values = (sql: string, params: readonly unknown[]) =>
    execute(sql, params).pipe(Effect.map((rows) => rows.map(Object.values)));
  const connection: Connection = {
    execute,
    executeRaw: execute,
    executeStream: (sql, params) => Stream.fromIterableEffect(execute(sql, params)),
    executeUnprepared: execute,
    executeValues: values,
    executeValuesUnprepared: values,
  };
  return connection;
};
