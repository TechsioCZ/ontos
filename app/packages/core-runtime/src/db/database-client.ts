import { PgClient } from '@effect/sql-pg';
import { Context, Data, Duration, Effect, HashMap, Layer, Option, Predicate, RcMap } from 'effect';
import type { Redacted, Scope } from 'effect';
import type { Reactivity } from 'effect/reactivity';
import { SqlClient, SqlError } from 'effect/sql';
import type { SqlConnection } from 'effect/sql';

import type { BulkImportPool } from './bulk-import-places.ts';
import { openBulkImportPlaces } from './bulk-import-places.ts';
import type { DatabasePoolConfiguration } from './pool-configuration.ts';
import { rollbackOn, transactionSession, transactionSessionOf } from './transaction-opening.ts';

/** A native client, or an owner's client over one, with the bulk import places of its pool. */
type PooledClient = PgClient.PgClient & SqlClient.SqlClient & BulkImportPool;

/**
 * One native pool at this moment. Every owner that draws from it reports the same numbers under its own service name,
 * so only this record, one for each pool of the process, says what the pool as a whole is short of.
 */
export interface NativePoolOccupancy {
  readonly bulkImportsRunning: number;
  readonly bulkImportsWaiting: number;
  readonly maxConnections: number;
  /** Local to the host registry. Never derived from the connection string or its credentials. */
  readonly poolId: number;
  readonly used: number;
  readonly waiting: number;
}

/** The host owns the registry; each owner scope retains only the pool it uses. */
export interface DatabasePoolRegistry {
  readonly acquire: (
    configuration: DatabasePoolConfiguration,
  ) => Effect.Effect<PooledClient, SqlError.SqlError, Scope.Scope>;
  /** Every native pool that is open in this process, each once, however many owners draw from it. */
  readonly occupancy: Effect.Effect<readonly NativePoolOccupancy[]>;
}

declare global {
  /** Installed and released by the Node host's startup scope, not by owner bundles. */
  var ontosDatabasePoolRegistry: DatabasePoolRegistry | undefined;
}

/** Independent BFF runtimes use the host-owned registry; tests may provide their own scoped registry. */
export const DatabasePools = Context.Reference<DatabasePoolRegistry>('@app/core-runtime/db/DatabasePools', {
  defaultValue: () => ({
    acquire: (configuration) =>
      Effect.suspend(() => {
        const registry = globalThis.ontosDatabasePoolRegistry;
        return registry === undefined
          ? Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.UnknownError({
                  cause: 'The process host has not initialized database pools',
                  message: 'Shared database pools require a scoped process host registry',
                  operation: 'acquire',
                }),
              }),
            )
          : registry.acquire(configuration);
      }),
    occupancy: Effect.suspend(() => globalThis.ontosDatabasePoolRegistry?.occupancy ?? Effect.succeed([])),
  }),
});

/** Opens a native pool together with its bulk import places, so both end with the same scope. */
const openNativePool = (configuration: PgClient.PgPoolConfig) =>
  PgClient.make(configuration).pipe(
    Effect.map((pool) => Object.assign(pool, { bulkImportPlaces: openBulkImportPlaces() })),
  );

const durationMillis = (duration: Duration.Input | undefined) =>
  duration === undefined ? undefined : Duration.toMillis(Duration.fromInputUnsafe(duration));

/**
 * Structural keys retain redaction and include every setting that shapes a native pool. A process-shared pool takes the
 * driver's acquisition default: a named pool's acquisition deadline applies where it owns its pool.
 */
class DatabasePoolKey extends Data.Class<{
  readonly connectTimeout: number | undefined;
  readonly idleTimeout: number | undefined;
  readonly maxConnections: number | undefined;
  readonly minConnections: number;
  readonly startupParameters: HashMap.HashMap<string, string>;
  readonly url: Redacted.Redacted | undefined;
}> {}

const sharedPoolKey = (configuration: DatabasePoolConfiguration) =>
  new DatabasePoolKey({
    connectTimeout: durationMillis(configuration.connectTimeout),
    idleTimeout: durationMillis(configuration.idleTimeout),
    maxConnections: configuration.maxConnections,
    minConnections: configuration.minConnections,
    startupParameters: HashMap.fromIterable(Object.entries(configuration.startupParameters ?? {})),
    url: configuration.url,
  });

const occupancyOf = (poolId: number, pool: PooledClient): Effect.Effect<NativePoolOccupancy> =>
  pool.poolStats.pipe(
    Effect.map((stats) => {
      const bulkImports = pool.bulkImportPlaces?.occupancy?.();
      return {
        bulkImportsRunning: bulkImports?.running ?? 0,
        bulkImportsWaiting: bulkImports?.waiting ?? 0,
        maxConnections: stats.max,
        poolId,
        used: stats.used,
        waiting: stats.pending,
      };
    }),
  );

/** RcMap coalesces first acquisition and releases the native client with its final owner scope. */
export const DatabasePoolRegistryLive = Layer.effect(
  DatabasePools,
  Effect.gen(function* makeRegistry() {
    let nextPoolId = 0;
    const open = new Map<number, Effect.Effect<NativePoolOccupancy>>();
    const track = (pool: PooledClient) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          nextPoolId += 1;
          open.set(nextPoolId, occupancyOf(nextPoolId, pool));
          return nextPoolId;
        }),
        (poolId) => Effect.sync(() => open.delete(poolId)),
      );
    const pools = yield* RcMap.make({
      lookup: (key: DatabasePoolKey) =>
        openNativePool({
          connectTimeout: key.connectTimeout,
          idleTimeout: key.idleTimeout,
          maxConnections: key.maxConnections,
          minConnections: key.minConnections,
          startupParameters: Object.fromEntries(key.startupParameters),
          url: key.url,
        }).pipe(Effect.tap(track)),
    });
    return {
      acquire: (configuration: DatabasePoolConfiguration) => RcMap.get(pools, sharedPoolKey(configuration)),
      occupancy: Effect.suspend(() => Effect.all([...open.values()], { concurrency: 1 })),
    } satisfies DatabasePoolRegistry;
  }),
);

/** PostgreSQL answers `COMMIT` with `ROLLBACK` when the transaction had already failed. */
const commitUnlessAborted = (connection: SqlConnection.Connection) =>
  connection.executeRaw('COMMIT', []).pipe(
    Effect.flatMap((result) =>
      Predicate.hasProperty(result, 'command') && result.command === 'ROLLBACK'
        ? Effect.fail(
            new SqlError.SqlError({
              reason: new SqlError.UnknownError({
                cause: result,
                message: 'PgClient: COMMIT rolled back an aborted transaction',
                operation: 'commit',
              }),
            }),
          )
        : Effect.void,
    ),
  );

/**
 * This owner's own client over the shared pool. It keeps its own transaction service and Reactivity, exactly as a
 * private `PgClient.make` would: a statement through it inside another client's transaction checks out its own pooled
 * connection instead of joining that transaction, and transaction-scoped settings never cross clients. Statements,
 * transactions, and `reserve` all take an exclusive session from the shared pool for their duration.
 *
 * The native driver has no public PgClient constructor over an existing pool or SqlConnection acquirer.
 * SqlClient.make is the public seam for a separate transaction identity. Only PostgreSQL transaction controls and
 * tracing attributes are supplied here; the native client owns connections, protocol, codecs, JSON and notifications.
 * `BEGIN` travels with the transaction's first statement (`transactionSession`), and a transaction that ran no
 * statement sends nothing.
 * The COMMIT check is necessary because PostgreSQL reports ROLLBACK, not an error, after an ignored statement error.
 */
const clientOnSharedPool = Effect.fnUntraced(function* clientOnSharedPool(
  pool: PooledClient,
  maxConnections: number | undefined,
) {
  const { config } = pool;
  const acquire = pool.reserve.pipe(
    Effect.timed,
    Effect.tap(([duration]) =>
      Duration.toMillis(duration) < 1000
        ? Effect.void
        : Effect.gen(function* reportSlowCheckout() {
            const statistics = yield* pool.poolStats;
            yield* Effect.logWarning('Shared database pool checkout waited at least one second').pipe(
              Effect.annotateLogs({
                elapsedMs: Duration.toMillis(duration),
                maxConnections,
                poolState: statistics,
              }),
            );
          }),
    ),
    Effect.map(([, connection]) => connection),
  );
  const client = yield* SqlClient.make({
    acquirer: acquire,
    begin: (connection, statement = 'BEGIN') =>
      transactionSessionOf(connection).pipe(Effect.flatMap((session) => session.begin(statement))),
    commit: (connection) =>
      transactionSessionOf(connection).pipe(Effect.flatMap((session) => session.end(commitUnlessAborted))),
    compiler: PgClient.makeCompiler(),
    driver: 'pg',
    // As with queryTextValues, the transaction session carries the reserved driver's connection. When a late
    // cancellation retired it, there is nothing to roll back. A live session still has to complete ROLLBACK.
    isTransaction: PgClient.isTransaction,
    prepareTransactionControls: true,
    releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    rollback: (connection) =>
      transactionSessionOf(connection).pipe(Effect.flatMap((session) => session.end(rollbackOn))),
    spanAttributes: [
      ...Object.entries(config.spanAttributes ?? {}),
      ['db.system.name', 'postgresql'],
      ['db.namespace', config.database ?? config.username ?? 'postgres'],
      ['server.address', config.host ?? 'localhost'],
      ['server.port', config.port ?? 5432],
    ],
    transactionAcquirer: acquire.pipe(Effect.map((connection) => transactionSession(connection))),
  });
  const pgClient: PooledClient = Object.assign(client, {
    bulkImportPlaces: pool.bulkImportPlaces,
    config,
    json: pool.json,
    listen: pool.listen,
    notify: pool.notify,
    [PgClient.TypeId]: PgClient.TypeId,
    poolStats: pool.poolStats,
    queryTextValues: (sql: string, params?: readonly unknown[]) =>
      client.transactionService.pipe(
        Effect.serviceOption,
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: ([connection]) =>
              transactionSessionOf(connection).pipe(Effect.flatMap((session) => session.open())),
          }),
        ),
        Effect.andThen(pool.queryTextValues(sql, params)),
        Effect.updateContext((context: Context.Context<never>) => {
          // The native query reads the pool's transaction service. Route it using this owner's transaction instead.
          const transaction = Context.getOption(context, client.transactionService);
          return Option.isSome(transaction)
            ? Context.add(context, pool.transactionService, transaction.value)
            : Context.omit(pool.transactionService)(context);
        }),
      ),
  });
  return pgClient;
});

/**
 * The native PostgreSQL client for a configured pool. With `ONTOS_DATABASE_POOL_SHARED=true` every client in this
 * process with the same connection identity and pool settings draws from one native pool, which stays open while any
 * of their scopes is open; otherwise the client owns its pool, as `PgClient.make` does. A session that holds state
 * past one transaction, such as a session advisory lock, takes `PgClient.make` directly and never joins a shared pool.
 */
export const openDatabaseClient = (
  configuration: DatabasePoolConfiguration,
): Effect.Effect<PooledClient, SqlError.SqlError, Scope.Scope | Reactivity.Reactivity> =>
  configuration.processShared
    ? DatabasePools.pipe(
        Effect.flatMap((registry) => registry.acquire(configuration)),
        Effect.flatMap((pool) => clientOnSharedPool(pool, configuration.maxConnections)),
      )
    : openNativePool(configuration);
