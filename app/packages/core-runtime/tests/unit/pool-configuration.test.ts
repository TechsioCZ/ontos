import type { Pool } from 'effect';
import { Duration, Effect, Fiber, Metric, Predicate, Redacted, Tracer } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';
import { Statement } from 'effect/sql';
import { TestClock } from 'effect/testing';

import { databaseTracer } from '../../src/db/database-telemetry.ts';
import {
  DATABASE_CONNECTION_TOPOLOGIES,
  DATABASE_POOLS,
  DEFAULT_DATABASE_POOL_DEADLINES,
  configureDatabasePool,
  observeDatabasePool,
  openDatabasePool,
  requiredDatabaseConnections,
  verifyDatabaseConnectionCapacity,
} from '../../src/db/pool-configuration.ts';
import type { DatabaseConnectionTopology, DatabasePoolSettings } from '../../src/db/pool-configuration.ts';
import { isPoolLabel } from '../../src/observability/pool-label.ts';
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

it('the declared topologies require every pool maximum on every container, auxiliary clients and reserved sessions', () => {
  const single: DatabaseConnectionTopology = {
    auxiliaryConnections: 30,
    hosts: [
      { containers: 1, name: 'shell', pools: [DATABASE_POOLS.shellRuntime, DATABASE_POOLS.shellAuth] },
      { containers: 3, name: 'owner', pools: [DATABASE_POOLS.ownerRequest, DATABASE_POOLS.ownerPrivate] },
    ],
    name: 'single',
    reservedConnections: 3,
  };
  expect(requiredDatabaseConnections(single)).toBe(125);
  expect(
    requiredDatabaseConnections({
      ...single,
      hosts: single.hosts.map((host) => ({ ...host, containers: host.containers * 2 })),
    }),
  ).toBe(217);
  // Stage: Shell 48, Commerce Search 50, 22 request hosts of 18, portal 4, 10 workers of 8, the
  // migrator 2, SpiceDB 30 and 3 reserved sessions. Production doubles every runtime container.
  expect(requiredDatabaseConnections(DATABASE_CONNECTION_TOPOLOGIES.stage)).toBe(613);
  expect(requiredDatabaseConnections(DATABASE_CONNECTION_TOPOLOGIES.production)).toBe(1191);
});

it.effect('the capacity check refuses a short node and reports the configured capacity of a sufficient one', () =>
  Effect.gen(function* verifyCapacity() {
    const { production, stage } = DATABASE_CONNECTION_TOPOLOGIES;
    const short = yield* Effect.flip(verifyDatabaseConnectionCapacity(stage, 100));
    expect(Predicate.isTagged(short, 'DatabaseConnectionCapacityError')).toBe(true);
    expect(short.capacity).toStrictEqual({ configured: 100, required: 613, topology: 'stage' });
    expect(short.reason).toBe('PostgreSQL max_connections is 100, but the stage topology may open 613 connections');
    expect(yield* verifyDatabaseConnectionCapacity(stage, 650)).toStrictEqual({
      configured: 650,
      required: 613,
      topology: 'stage',
    });
    expect(yield* verifyDatabaseConnectionCapacity(stage, 613)).toStrictEqual({
      configured: 613,
      required: 613,
      topology: 'stage',
    });
    const multi = yield* Effect.flip(verifyDatabaseConnectionCapacity(production, 650));
    expect(multi.capacity).toStrictEqual({ configured: 650, required: 1191, topology: 'production' });
    expect(yield* verifyDatabaseConnectionCapacity(production, 1200)).toStrictEqual({
      configured: 1200,
      required: 1191,
      topology: 'production',
    });
  }),
);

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

const withDatabaseMetrics = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const registry: Metric.MetricRegistry = new Map();
  return effect.pipe(
    Effect.withTracer(databaseTracer(Tracer.nativeTracer, registry)),
    Effect.provideService(Statement.SpanPropagationEnabled, true),
    Effect.provideService(Metric.MetricRegistry, registry),
  );
};

it.effect('a checkout beyond the explicit size waits in the pool and fails at its acquisition deadline', () =>
  Effect.gen(function* verifyAcquisitionDeadline() {
    const { name } = DATABASE_POOLS.ownerRequest;
    const { client, statements } = yield* openScriptedPool(name);

    const held = yield* Effect.scoped(
      Effect.gen(function* holdOnlyConnection() {
        yield* client.reserve;
        const waiting = yield* client.unsafe(probe).pipe(Effect.flip, Effect.forkChild);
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
    const timeout = (yield* Metric.snapshot).find((metric) => metric.id === 'db.client.connection.timeouts');
    expect(timeout?.state).toMatchObject({ count: 1 });
    expect(timeout?.attributes).toStrictEqual({
      'db.system.name': 'postgresql',
      'effect.sql.method': 'execute',
      'ontos.outcome': 'failure',
    });

    // The released connection serves the next checkout, and the pool never grew past its size.
    expect(yield* client.unsafe<{ ok: number }>(probe)).toStrictEqual([{ ok: 1 }]);
    expect(statements).toStrictEqual([probe]);
    expect(yield* client.poolStats).toMatchObject({ max: 1, pending: 0 });

    expect(yield* checkoutWaitMillis(name)).toBeGreaterThanOrEqual(3 * SAMPLE_INTERVAL_MILLIS);
  }).pipe(withDatabaseMetrics),
);

it.effect('a checkout that waits and is then served is recorded as wait time', () =>
  Effect.gen(function* verifyServedWait() {
    const { name } = DATABASE_POOLS.ownerPrivate;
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
    const wait = (yield* Metric.snapshot).find((metric) => metric.id === 'db.client.connection.wait_time');
    expect(wait?.state).toMatchObject({ count: 1, sum: 0.5 });
  }).pipe(withDatabaseMetrics),
);

it('keeps every configured host pool distinct in telemetry', () => {
  for (const pool of Object.values(DATABASE_POOLS)) {
    expect(isPoolLabel(pool.name), pool.name).toBe(true);
  }
  expect(isPoolLabel('untrusted-pool-name')).toBe(false);
});

it.effect('pool telemetry uses a bounded alias and the effective native limit without ambient request labels', () =>
  Effect.gen(function* sampleCapacity() {
    yield* observeDatabasePool(ownerSettings({ name: 'untrusted-pool-name' }))(
      Effect.succeed({ acquiring: 0, idle: 0, max: 2, min: 0, pending: 0, used: 1 }),
    ).pipe(Effect.provideService(Metric.CurrentMetricAttributes, { request: 'untrusted-id' }));
    yield* TestClock.adjust(Duration.millis(SAMPLE_INTERVAL_MILLIS));
    const metrics = (yield* Metric.snapshot).filter((metric) => metric.id.startsWith('ontos_db_pool_'));
    expect(metrics).toHaveLength(4);
    for (const metric of metrics) {
      expect(metric.attributes).toStrictEqual({ pool: 'other' });
    }
    expect(yield* poolMetric('ontos_db_pool_connections_max', 'other')).toStrictEqual({ value: 2 });
  }).pipe(withDatabaseMetrics),
);
