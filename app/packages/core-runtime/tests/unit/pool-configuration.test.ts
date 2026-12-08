import type { Pool } from 'effect';
import { Duration, Effect, Fiber, Metric, Predicate, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';

import {
  DATABASE_POOLS,
  DEFAULT_DATABASE_POOL_DEADLINES,
  configureDatabasePool,
  openDatabasePool,
} from '../../src/db/pool-configuration.ts';
import type { DatabasePoolSettings } from '../../src/db/pool-configuration.ts';
import { serveScriptedPostgres } from '../support/native-postgres-wire.ts';

const runtimeUrl = 'postgresql://runtime:secret@localhost:5432/ontos';
const ownerPool = DATABASE_POOLS.ownerRequest;
const invalidSizeReason = 'Database pools must set maxConnections to a positive integer';
const invalidAcquireReason = 'Database pools must set acquireTimeoutMillis to a positive 32-bit millisecond integer';
const ownerSettings = (overrides: Partial<DatabasePoolSettings>): DatabasePoolSettings => ({
  ...ownerPool,
  ...overrides,
});

const rejection = (settings: DatabasePoolSettings) =>
  Effect.flip(configureDatabasePool(Redacted.make(runtimeUrl), settings)).pipe(
    Effect.map((error) => ({ reason: error.reason, tagged: Predicate.isTagged(error, 'DatabaseConnectionError') })),
  );

it.effect('every documented host pool states its own size and acquisition deadline', () =>
  Effect.forEach(Object.values(DATABASE_POOLS), (pool) =>
    Effect.gen(function* verifyPool() {
      const configuration = yield* configureDatabasePool(Redacted.make(runtimeUrl), pool);
      expect(configuration.maxConnections).toBe(pool.maxConnections);
      expect(configuration.acquireTimeout).toStrictEqual(Duration.millis(pool.acquireTimeoutMillis));
      expect(pool.maxConnections).toBeGreaterThan(0);
      expect(pool.acquireTimeoutMillis).toBeLessThanOrEqual(DEFAULT_DATABASE_POOL_DEADLINES.statement_timeout);
    }),
  ),
);

it.effect('the native pool configuration carries only the pool size, deadlines, startup parameters and URL', () =>
  Effect.gen(function* verifyConfigurationKeys() {
    const configuration = yield* configureDatabasePool(Redacted.make(runtimeUrl), ownerPool);
    expect(Object.keys(configuration).toSorted()).toStrictEqual([
      'acquireTimeout',
      'connectTimeout',
      'maxConnections',
      'startupParameters',
      'url',
    ]);
  }),
);

it('every documented host pool has its own name', () => {
  const names = Object.values(DATABASE_POOLS).map((pool) => pool.name);
  expect(new Set(names).size).toBe(names.length);
});

it('the page pools carry 50 requests in flight at the designed elapsed hold', () => {
  // Design section 8 budgets every page for 50 requests in flight (rulings-perf.md P-1..P-8 header).
  const requestsInFlight = 50;
  // Design section 8: the listing holds the Core page 400 ms plus 36 ms of local statements of 594 ms.
  const listingBusy = Math.ceil((requestsInFlight * (400 + 36)) / 594);
  // Design section 8: staff full search holds access 25, page 350 and evidence 15 ms of 600 ms.
  const staffSearchBusy = Math.ceil((requestsInFlight * (25 + 350 + 15)) / 600);
  // Adjudication ruling 4(c): about 2 Shell connections for delegation mints, added on top of the
  // design section 8 staff full search budget, which does not list them.
  const delegationMintBusy = 2;
  expect(DATABASE_POOLS.searchRequest.maxConnections).toBeGreaterThanOrEqual(listingBusy);
  expect(DATABASE_POOLS.searchRequest.maxConnections).toBeLessThanOrEqual(requestsInFlight);
  expect(DATABASE_POOLS.shellRuntime.maxConnections).toBeGreaterThanOrEqual(staffSearchBusy + delegationMintBusy);
  expect(DATABASE_POOLS.shellRuntime.maxConnections).toBeLessThanOrEqual(requestsInFlight);
});

it.effect('a pool without a positive integer size is refused before any connection', () =>
  Effect.gen(function* verifySizeRequired() {
    const refusals = yield* Effect.forEach([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY], (maxConnections) =>
      rejection(ownerSettings({ maxConnections })),
    );
    expect(refusals).toStrictEqual(Array.from({ length: 5 }, () => ({ reason: invalidSizeReason, tagged: true })));
  }),
);

it.effect('a pool without a bounded acquisition deadline is refused', () =>
  Effect.gen(function* verifyAcquireDeadlineRequired() {
    const refusals = yield* Effect.forEach([0, -5, 2.5, 2_147_483_648], (acquireTimeoutMillis) =>
      rejection(ownerSettings({ acquireTimeoutMillis })),
    );
    expect(refusals).toStrictEqual(Array.from({ length: 4 }, () => ({ reason: invalidAcquireReason, tagged: true })));
    expect(yield* rejection(ownerSettings({ name: '' }))).toStrictEqual({
      reason: 'Database pools must be named',
      tagged: true,
    });
  }),
);

it.effect('uses connect and statement deadlines without opting into a lock deadline', () =>
  Effect.gen(function* verifyDefaults() {
    const connectionString = Redacted.make(`${runtimeUrl}?sslmode=require`);
    const configuration = yield* configureDatabasePool(connectionString, ownerPool);

    expect(configuration.connectTimeout).toStrictEqual(
      Duration.millis(DEFAULT_DATABASE_POOL_DEADLINES.connectTimeoutMillis),
    );
    expect(configuration.startupParameters).toStrictEqual({
      statement_timeout: `${DEFAULT_DATABASE_POOL_DEADLINES.statement_timeout}ms`,
    });
    expect(configuration.url === undefined ? undefined : Redacted.value(configuration.url)).toBe(
      `${runtimeUrl}?sslmode=require`,
    );
  }),
);

it.effect('includes an explicitly opted-in lock deadline', () =>
  Effect.gen(function* verifyLockDeadline() {
    const configuration = yield* configureDatabasePool(
      Redacted.make(runtimeUrl),
      ownerSettings({ deadlines: { lock_timeout: 250 } }),
    );

    expect(configuration.startupParameters?.['lock_timeout']).toBe('250ms');
  }),
);

it.effect('rejects URL deadline overrides with a typed configuration failure', () =>
  Effect.forEach(
    [
      'connectTimeoutMillis=1',
      'connectionTimeoutMillis=1',
      'connect_timeout=1',
      'lock_timeout=1',
      'statement_timeout=1',
      'query_timeout=1',
      'options=-c%20statement_timeout%3D1',
    ],
    (parameter) =>
      Effect.gen(function* verifyParameter() {
        const error = yield* Effect.flip(configureDatabasePool(Redacted.make(`${runtimeUrl}?${parameter}`), ownerPool));
        expect(Predicate.isTagged(error, 'DatabaseConnectionError')).toBe(true);
        expect(error.reason).toBe(
          'Database URL deadline parameters and startup options are unsupported; use deadlines',
        );
      }),
    { concurrency: 'unbounded' },
  ),
);

it.effect('rejects invalid deadline values with a typed configuration failure', () =>
  Effect.gen(function* verifyInvalidDeadline() {
    const error = yield* Effect.flip(
      configureDatabasePool(Redacted.make(runtimeUrl), ownerSettings({ deadlines: { statement_timeout: 0 } })),
    );

    expect(Predicate.isTagged(error, 'DatabaseConnectionError')).toBe(true);
    expect(error.reason).toBe('Database pool deadlines must be positive 32-bit millisecond integers');
  }),
);

const ACQUIRE_DEADLINE_MILLIS = 1000;
const SAMPLE_INTERVAL_MILLIS = ACQUIRE_DEADLINE_MILLIS / 4;
const QUEUE_POLL_LIMIT = 10_000;
const probe = 'select 1 as ok';

const deadlinePool = (name: string): DatabasePoolSettings => ({
  acquireTimeoutMillis: ACQUIRE_DEADLINE_MILLIS,
  maxConnections: 1,
  name,
});

/** The latest state of one pool metric, read the way an exporter reads it. */
const poolMetric = (id: string, pool: string) =>
  Metric.snapshot.pipe(
    Effect.map((metrics) => metrics.find((metric) => metric.id === id && metric.attributes?.['pool'] === pool)?.state),
  );

/** The pool's cumulative sampled checkout wait, in milliseconds. */
const checkoutWaitMillis = (pool: string) =>
  poolMetric('ontos_db_pool_checkout_wait_millis_total', pool).pipe(
    Effect.map((state) => (state !== undefined && 'count' in state ? Number(state.count) : 0)),
  );

/** Lets forked fibers run until exactly one checkout waits in the pool, failing after a bounded number of turns. */
const awaitOneWaitingCheckout = (occupancy: Effect.Effect<Pool.Stats>, remaining: number): Effect.Effect<void> =>
  occupancy.pipe(
    Effect.flatMap((stats) => {
      if (stats.pending === 1) {
        return Effect.void;
      }
      if (remaining === 0) {
        return Effect.die(new Error('The second checkout never waited in the pool'));
      }
      return Effect.andThen(Effect.yieldNow, awaitOneWaitingCheckout(occupancy, remaining - 1));
    }),
  );

/** One pool of a single connection on a scripted PostgreSQL server that records every statement it serves. */
const openScriptedPool = (name: string) =>
  Effect.gen(function* openScripted() {
    const statements: string[] = [];
    const port = yield* serveScriptedPostgres((statement) =>
      Effect.sync(() => {
        statements.push(statement.sql);
        return { columns: [{ name: 'ok', oid: 23 }], command: 'SELECT 1', rows: [[1]] };
      }),
    );
    const reactivity = yield* Reactivity.make;
    const client = yield* openDatabasePool(
      Redacted.make(`postgresql://runtime:secret@127.0.0.1:${port}/ontos`),
      deadlinePool(name),
    ).pipe(Effect.provideService(Reactivity.Reactivity, reactivity));
    return { client, statements };
  });

it.effect('a checkout beyond the explicit size waits in the pool and fails at its acquisition deadline', () =>
  Effect.gen(function* verifyAcquisitionDeadline() {
    const name = 'acquisition-deadline-timeout-test';
    const { client, statements } = yield* openScriptedPool(name);

    const held = yield* Effect.scoped(
      Effect.gen(function* holdOnlyConnection() {
        yield* client.reserve;
        const waiting = yield* Effect.forkChild(Effect.flip(client.unsafe(probe)));
        yield* awaitOneWaitingCheckout(client.poolStats, QUEUE_POLL_LIMIT);

        yield* TestClock.adjust(Duration.millis(SAMPLE_INTERVAL_MILLIS));
        const whileWaiting = {
          inUse: yield* poolMetric('ontos_db_pool_connections_in_use', name),
          max: yield* poolMetric('ontos_db_pool_connections_max', name),
          waiting: yield* poolMetric('ontos_db_pool_waiting_checkouts', name),
        };

        yield* TestClock.adjust(Duration.millis(ACQUIRE_DEADLINE_MILLIS - SAMPLE_INTERVAL_MILLIS - 1));
        const beforeDeadline = yield* client.poolStats;

        yield* TestClock.adjust(Duration.millis(1));
        const error = yield* Fiber.join(waiting);
        return { beforeDeadline, error, whileWaiting };
      }),
    );

    expect(held.whileWaiting).toStrictEqual({ inUse: { value: 1 }, max: { value: 1 }, waiting: { value: 1 } });
    expect(held.beforeDeadline.pending).toBe(1);
    expect(Predicate.isTagged(held.error.reason, 'ConnectionError')).toBe(true);
    expect(held.error.reason.message).toBe('PgPool: Timed out waiting for a pooled connection');
    expect(statements).toStrictEqual([]);

    // The released connection serves the next checkout, and the pool never grew past its size.
    expect(yield* client.unsafe<{ ok: number }>(probe)).toStrictEqual([{ ok: 1 }]);
    expect(statements).toStrictEqual([probe]);
    expect(yield* client.poolStats).toMatchObject({ max: 1, pending: 0 });

    expect(yield* checkoutWaitMillis(name)).toBeGreaterThanOrEqual(3 * SAMPLE_INTERVAL_MILLIS);
  }),
);

it.effect('a checkout that waits and is then served is recorded as wait time', () =>
  Effect.gen(function* verifyServedWait() {
    const name = 'acquisition-deadline-served-test';
    const { client } = yield* openScriptedPool(name);

    const waiting = yield* Effect.scoped(
      Effect.gen(function* holdOnlyConnection() {
        yield* client.reserve;
        const waiter = yield* Effect.forkChild(client.unsafe<{ ok: number }>(probe));
        yield* awaitOneWaitingCheckout(client.poolStats, QUEUE_POLL_LIMIT);
        yield* TestClock.adjust(Duration.millis(2 * SAMPLE_INTERVAL_MILLIS));
        return waiter;
      }),
    );

    expect(yield* Fiber.join(waiting)).toStrictEqual([{ ok: 1 }]);
    expect(yield* checkoutWaitMillis(name)).toBeGreaterThanOrEqual(2 * SAMPLE_INTERVAL_MILLIS);
  }),
);
