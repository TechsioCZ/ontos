import type { PgClient } from '@effect/sql-pg';
import type { Pool, Scope } from 'effect';
import { Config, Context, Duration, Effect, Metric, Option, Redacted, Schedule } from 'effect';
import type { Reactivity } from 'effect/reactivity';

import { isPoolLabel } from '../observability/pool-label.ts';
import { DatabaseConnectionCapacityError } from './connection-capacity-error.ts';
import type { DatabaseConnectionCapacity } from './connection-capacity-error.ts';
import { DatabaseConnectionError } from './connection-error.ts';
import { openDatabaseClient } from './database-client.ts';
import { SHARED_RUNTIME_IDENTITY } from './database-identity-data.ts';

export interface DatabasePoolDeadlines {
  /** Bounds each physical connection's transport, TLS negotiation, startup, and authentication. */
  readonly connectTimeoutMillis: number;
  /**
   * Opt-in only. Row and advisory lock waits are designed serialization, so the statement
   * deadline is the single bound on them unless a caller explicitly chooses a shorter lock bound.
   */
  readonly lock_timeout?: number;
  readonly statement_timeout: number;
}

// Runtime work should fail promptly when PostgreSQL is unreachable without cutting off ordinary queries.
export const DEFAULT_DATABASE_POOL_DEADLINES: Readonly<DatabasePoolDeadlines> = Object.freeze({
  connectTimeoutMillis: 5000,
  statement_timeout: 30_000,
});

/**
 * One pool a host opens on the shared PostgreSQL node. Its size and acquisition deadline have no
 * default: a pool that does not state them is not built, so no host runs on the driver's ten.
 */
export interface DatabasePoolSettings {
  /** Longest one checkout waits for a connection, opening a new one included, before it fails. */
  readonly acquireTimeoutMillis: number;
  /** Connect and server deadlines over `DEFAULT_DATABASE_POOL_DEADLINES`. */
  readonly deadlines?: Partial<DatabasePoolDeadlines>;
  /** The most physical connections this pool holds on the shared node at once. */
  readonly maxConnections: number;
  /** The pool's fixed role on its host, the only attribute of its wait metrics; never a request value. */
  readonly name: string;
}

/** The host's explicit Core pool: every host composition states it, so none runs on a driver default. */
export class CoreDatabasePool extends Context.Service<CoreDatabasePool, DatabasePoolSettings>()(
  '@app/core-runtime/db/pool-configuration/CoreDatabasePool',
) {}

// No request or operator operation may take a second, so a checkout that waited longer already missed.
const REQUEST_ACQUIRE_TIMEOUT_MILLIS = 1000;
// Background work has no caller waiting; a pool that stays exhausted for a whole statement deadline is a fault.
const BACKGROUND_ACQUIRE_TIMEOUT_MILLIS = DEFAULT_DATABASE_POOL_DEADLINES.statement_timeout;

/**
 * Every host pool, sized against the one PostgreSQL 18 node all hosts share (Zerops `db18`) for 50
 * requests in flight.
 *
 * Demand: connections busy in a pool = requests in flight × (elapsed time one request holds a
 * connection of that pool / elapsed time of the request), never more than the 50 in flight. The hold
 * times below are the elapsed allocations of the design's latency budget (p99 at 50 in flight), not
 * measurements; the DEV capacity job pins these pool limits and reports the measured holds that revise
 * them. A governed hop holds one connection for its owner transaction (about 14 statements, at most
 * 18 ms) and never across owner transport, so an owner host visited twice in a 300 ms request keeps
 * about 50 × 36 / 300 = 6 connections busy: `ownerRequest` holds 8. The Commerce Search listing holds
 * its connection for the Core page (400 ms) plus about 36 ms of local statements of a 594 ms request:
 * 50 × 436 / 594 = 37 busy, so `searchRequest` holds 40. The Shell runs the OntOS Search pages in
 * process, where a staff full search holds 25 + 350 + 15 = 390 of 600 ms (33 busy), plus about 2 for
 * every hop's delegation mint: `shellRuntime` holds 40. Beside it run its Better Auth pool (`shellAuth`
 * 4) and the dedicated `shell_gateway_issuer` login of the grant registrar (`gatewayIssuer` 4). Each
 * audience redeems an assertion with one bounded insert under its own role (`assertionRedemption` 2).
 * A vertical's own client beside the Core pool holds `ownerPrivate` 8 on a request host and
 * `workerPrivate` 4 on a worker host, and the Commerce Customer Context portal authentication keeps its
 * own login in `portalAuth` 4. Workers and operator tools serve no request in flight (`worker` 4,
 * `operator` 2).
 *
 * Capacity: the pools admit the designed demand; whether it completes in time is bounded by the node.
 * About ten database cores carry the search budgets, and more active statements than about twice the
 * cores only queue inside PostgreSQL. A pool opens connections lazily and closes them after 60 s idle,
 * so open connections follow demand; demand above a pool's size waits in that pool, bounded by its
 * acquisition deadline and visible in the `ontos_db_pool_*` metrics.
 *
 * Budget: the node's `max_connections` must cover every pool's maximum on every container plus the
 * reserved sessions. Stage runs one container per service (`zerops-import.yaml`): the Shell
 * `shellRuntime` 40 + `shellAuth` 4 + `gatewayIssuer` 4 = 48; Commerce Search `searchRequest` 40 +
 * `ownerPrivate` 8 + `assertionRedemption` 2 = 50; the 22 other request hosts at most `ownerRequest` 8
 * + `ownerPrivate` 8 + `assertionRedemption` 2 = 18 each, 396; Commerce Customer Context's `portalAuth`
 * 4 more; the 10 worker hosts at most `worker` 4 + `workerPrivate` 4 = 8 each, 80; the migrator
 * `operator` 2; SpiceDB's default datastore pools 20 + 10; 3 superuser sessions. That is 613, so stage
 * `db18` needs `max_connections` of at least 650 (PostgreSQL's default is 100). Production runs at
 * least two containers per runtime service, so its budget doubles. `DATABASE_CONNECTION_TOPOLOGIES`
 * declares both budgets (`requiredDatabaseConnections`), and the schema verification of a deployment
 * that names its topology refuses a node whose `max_connections` is below it.
 */
export const DATABASE_POOLS = Object.freeze({
  assertionRedemption: {
    acquireTimeoutMillis: REQUEST_ACQUIRE_TIMEOUT_MILLIS,
    maxConnections: 2,
    name: 'assertion-redemption',
  },
  gatewayIssuer: { acquireTimeoutMillis: REQUEST_ACQUIRE_TIMEOUT_MILLIS, maxConnections: 4, name: 'gateway-issuer' },
  operator: { acquireTimeoutMillis: BACKGROUND_ACQUIRE_TIMEOUT_MILLIS, maxConnections: 2, name: 'operator' },
  ownerPrivate: { acquireTimeoutMillis: REQUEST_ACQUIRE_TIMEOUT_MILLIS, maxConnections: 8, name: 'owner-private' },
  ownerRequest: { acquireTimeoutMillis: REQUEST_ACQUIRE_TIMEOUT_MILLIS, maxConnections: 8, name: 'owner-request' },
  portalAuth: { acquireTimeoutMillis: REQUEST_ACQUIRE_TIMEOUT_MILLIS, maxConnections: 4, name: 'portal-auth' },
  searchRequest: { acquireTimeoutMillis: REQUEST_ACQUIRE_TIMEOUT_MILLIS, maxConnections: 40, name: 'search-request' },
  shellAuth: { acquireTimeoutMillis: REQUEST_ACQUIRE_TIMEOUT_MILLIS, maxConnections: 4, name: 'shell-auth' },
  shellRuntime: { acquireTimeoutMillis: REQUEST_ACQUIRE_TIMEOUT_MILLIS, maxConnections: 40, name: 'shell-runtime' },
  worker: { acquireTimeoutMillis: BACKGROUND_ACQUIRE_TIMEOUT_MILLIS, maxConnections: 4, name: 'worker' },
  workerPrivate: {
    acquireTimeoutMillis: BACKGROUND_ACQUIRE_TIMEOUT_MILLIS,
    maxConnections: 4,
    name: 'worker-private',
  },
} satisfies Readonly<Record<string, DatabasePoolSettings>>);

/** One kind of container of a deployment: the pools each container opens and how many containers run. */
export interface DatabaseHostPools {
  /** Containers of this kind on the node: services of the kind times their replicas. */
  readonly containers: number;
  readonly name: string;
  readonly pools: readonly DatabasePoolSettings[];
}

/** Everything that may hold a connection on the shared PostgreSQL node in one deployment. */
export interface DatabaseConnectionTopology {
  /** Connections of clients without a host pool here, such as SpiceDB's datastore pools. */
  readonly auxiliaryConnections: number;
  readonly hosts: readonly DatabaseHostPools[];
  readonly name: string;
  /** Sessions kept free for superusers and operators. */
  readonly reservedConnections: number;
}

/** The most connections a topology may hold on the node: every pool maximum on every container, plus the rest. */
export const requiredDatabaseConnections = (topology: DatabaseConnectionTopology): number =>
  topology.hosts.reduce(
    (total, host) => total + host.containers * host.pools.reduce((pools, pool) => pools + pool.maxConnections, 0),
    topology.auxiliaryConnections + topology.reservedConnections,
  );

/**
 * Compares the node's configured `max_connections` with the declared topology's requirement and
 * refuses a node that cannot admit every pool at its maximum. It reports the configured capacity as
 * measured; it never infers an outage from it.
 */
export const verifyDatabaseConnectionCapacity = (
  topology: DatabaseConnectionTopology,
  configured: number,
): Effect.Effect<DatabaseConnectionCapacity, DatabaseConnectionCapacityError> => {
  const capacity: DatabaseConnectionCapacity = {
    configured,
    required: requiredDatabaseConnections(topology),
    topology: topology.name,
  };
  return capacity.configured >= capacity.required
    ? Effect.succeed(capacity)
    : Effect.fail(
        new DatabaseConnectionCapacityError({
          capacity,
          reason: `PostgreSQL max_connections is ${capacity.configured}, but the ${capacity.topology} topology may open ${capacity.required} connections`,
        }),
      );
};

/** The request hosts besides the Shell and Commerce Search, and the worker hosts, of `zerops-import.yaml`. */
const OWNER_REQUEST_SERVICES = 22;
const WORKER_SERVICES = 10;
/** SpiceDB's default datastore pools (read 20, write 10). */
const SPICEDB_CONNECTIONS = 30;
/** PostgreSQL's `superuser_reserved_connections` default. */
const SUPERUSER_RESERVED_CONNECTIONS = 3;

/** The request hosts of one replica set: the Shell, Commerce Search and the other owner request hosts. */
const requestHosts = (replicas: number): readonly DatabaseHostPools[] => [
  {
    containers: replicas,
    name: 'shell',
    pools: [DATABASE_POOLS.shellRuntime, DATABASE_POOLS.shellAuth, DATABASE_POOLS.gatewayIssuer],
  },
  {
    containers: replicas,
    name: 'commerce-search',
    pools: [DATABASE_POOLS.searchRequest, DATABASE_POOLS.ownerPrivate, DATABASE_POOLS.assertionRedemption],
  },
  {
    containers: OWNER_REQUEST_SERVICES * replicas,
    name: 'owner-request',
    pools: [DATABASE_POOLS.ownerRequest, DATABASE_POOLS.ownerPrivate, DATABASE_POOLS.assertionRedemption],
  },
  { containers: replicas, name: 'portal-authentication', pools: [DATABASE_POOLS.portalAuth] },
  {
    containers: WORKER_SERVICES * replicas,
    name: 'worker',
    pools: [DATABASE_POOLS.worker, DATABASE_POOLS.workerPrivate],
  },
  { containers: 1, name: 'migrator', pools: [DATABASE_POOLS.operator] },
];

const topologyOf = (name: string, replicas: number): DatabaseConnectionTopology => ({
  auxiliaryConnections: SPICEDB_CONNECTIONS,
  hosts: requestHosts(replicas),
  name,
  reservedConnections: SUPERUSER_RESERVED_CONNECTIONS,
});

/**
 * The declared deployment topologies (the budget of `DATABASE_POOLS`): stage runs one container per
 * runtime service, production at least two. The deployment names its topology to the schema
 * verification, which compares it with the node; an isolated test database declares none.
 */
export const DATABASE_CONNECTION_TOPOLOGIES = Object.freeze({
  production: topologyOf('production', 2),
  stage: topologyOf('stage', 1),
} satisfies Readonly<Record<string, DatabaseConnectionTopology>>);

// PostgreSQL treats zero as disabled; oversized Node timers overflow to 1ms.
const isTimerMillis = (value: number): boolean => Number.isInteger(value) && value > 0 && value <= 2_147_483_647;

// PostgreSQL accepts these deadlines from the startup packet and URL `options`; only the pool settings may set them.
const REJECTED_URL_PARAMETERS = [
  'connectTimeoutMillis',
  'connectionTimeoutMillis',
  'connect_timeout',
  'lock_timeout',
  'statement_timeout',
  'query_timeout',
  'options',
] as const;

/**
 * The native configuration of one host pool: its explicit size and acquisition deadline, and its
 * deadlines in every physical connection's startup packet. Deadlines come only from the pool settings,
 * never from connection-string parameters; URL startup options are unsupported because PostgreSQL can
 * use them to override deadlines. Other URL settings, including SSL, reach the native driver unchanged.
 *
 * One host process serves every owner, and each owner opens several pools, so the process environment bounds every
 * pool: `ONTOS_DATABASE_POOL_MAX_CONNECTIONS` caps its connections and `ONTOS_DATABASE_POOL_IDLE_TIMEOUT_MILLIS`
 * closes idle ones soon. `ONTOS_DATABASE_POOL_SHARED=true` lets every owner in the process draw from one pool per
 * configuration (`openDatabaseClient`), so a process holds at most the cap under the shared runtime role and
 * `privateLoginConnections` under any other, however many owners it serves, keeping two overlapping releases inside
 * the server's connection slots.
 *
 * `ONTOS_DATABASE_POOL_MIN_CONNECTIONS` (default 0) keeps that many connections of the process-shared runtime-role
 * pool open past the idle timeout, so the first request after a pause skips the TLS handshake. Only that pool keeps
 * them: administrator, other roles' and private sessions stay at 0. It may not exceed the cap, so the cap stays the
 * ceiling.
 */
const DatabasePoolBudgetConfig = Config.all({
  idleTimeoutMillis: Config.option(Config.Int('ONTOS_DATABASE_POOL_IDLE_TIMEOUT_MILLIS')),
  maxConnections: Config.option(Config.Int('ONTOS_DATABASE_POOL_MAX_CONNECTIONS')),
  minConnections: Config.Int('ONTOS_DATABASE_POOL_MIN_CONNECTIONS').pipe(Config.withDefault(0)),
  processShared: Config.Boolean('ONTOS_DATABASE_POOL_SHARED').pipe(Config.withDefault(false)),
});

/**
 * The size of a process-shared pool of any login but the shared runtime one, from the process budget: half of it, 3 to 5.
 * Such a login serves one owner or one task of a process, never the process's whole traffic. In 25 hours of STABLE
 * (2026-12-31) the gateway issuer held at most 2 connections, Assortment 1, and Party Registry 5 for imports, staff and
 * registering customers together. Two bulk imports may hold a connection each while they read through a third.
 */
export const privateLoginConnections = (processBudget: number): number =>
  Math.min(processBudget, Math.max(3, Math.min(5, Math.ceil(processBudget / 2))));

/** The native pool settings, and whether owners in this process share the pool these settings describe. */
export interface DatabasePoolConfiguration extends Pick<
  PgClient.PgPoolConfig,
  'acquireTimeout' | 'connectTimeout' | 'idleTimeout' | 'maxConnections' | 'startupParameters' | 'url'
> {
  /** Connections the pool keeps open while idle; above 0 only for the process-shared runtime-role pool. */
  readonly minConnections: number;
  readonly processShared: boolean;
}

/** The pool's own size, bounded by the process budget. */
const budgetedMaxConnections = (requested: number, budget: Option.Option<number>) =>
  Option.match(budget, { onNone: () => requested, onSome: (limit) => Math.min(requested, limit) });

export const configureDatabasePool = Effect.fn('PoolConfiguration.configureDatabasePool')(
  function* configureDatabasePool(
    connectionString: Redacted.Redacted,
    pool: DatabasePoolSettings,
  ): Effect.fn.Return<DatabasePoolConfiguration, DatabaseConnectionError> {
    if (pool.name.length === 0) {
      return yield* new DatabaseConnectionError({ reason: 'Database pools must be named' });
    }
    if (!Number.isSafeInteger(pool.maxConnections) || pool.maxConnections < 1) {
      return yield* new DatabaseConnectionError({
        reason: 'Database pools must set maxConnections to a positive integer',
      });
    }
    if (!isTimerMillis(pool.acquireTimeoutMillis)) {
      return yield* new DatabaseConnectionError({
        reason: 'Database pools must set acquireTimeoutMillis to a positive 32-bit millisecond integer',
      });
    }
    const budget = yield* DatabasePoolBudgetConfig.pipe(
      Effect.mapError(
        (cause) => new DatabaseConnectionError({ cause, reason: 'Database pool budget settings are malformed' }),
      ),
    );
    if (
      [budget.idleTimeoutMillis, budget.maxConnections].some(
        (setting) => Option.isSome(setting) && !isTimerMillis(setting.value),
      )
    ) {
      return yield* new DatabaseConnectionError({
        reason: 'Database pool budget settings must be positive 32-bit integers',
      });
    }
    if (!Number.isInteger(budget.minConnections) || budget.minConnections < 0) {
      return yield* new DatabaseConnectionError({
        reason: 'Database pool minimum connections must be a non-negative integer',
      });
    }
    const { connectTimeoutMillis, ...serverDeadlines } = { ...DEFAULT_DATABASE_POOL_DEADLINES, ...pool.deadlines };
    const deadlines = [connectTimeoutMillis, ...Object.values(serverDeadlines)];
    if (deadlines.some((value) => value !== undefined && !isTimerMillis(value))) {
      return yield* new DatabaseConnectionError({
        reason: 'Database pool deadlines must be positive 32-bit millisecond integers',
      });
    }

    const url = URL.parse(Redacted.value(connectionString));
    if (url === null || !['postgres:', 'postgresql:'].includes(url.protocol)) {
      return yield* new DatabaseConnectionError({ reason: 'Database connection string must be a PostgreSQL URL' });
    }

    // Reject rather than strip them, preserving all unrelated URL settings verbatim and keeping one deadline policy.
    if (REJECTED_URL_PARAMETERS.some((key) => url.searchParams.has(key))) {
      return yield* new DatabaseConnectionError({
        reason: 'Database URL deadline parameters and startup options are unsupported; use deadlines',
      });
    }

    // Server deadlines belong in every physical connection's startup packet, so PostgreSQL cancels the
    // work itself. Do not race queries against a client timer: that rejects without cancelling server work.
    const startupParameters: Readonly<Record<string, string>> = Object.fromEntries(
      Object.entries(serverDeadlines).flatMap(([name, value]) => (value === undefined ? [] : [[name, `${value}ms`]])),
    );
    // A process-shared pool is sized by its login and the process budget, not by the named pool asking for it: every
    // client of one login and deadline policy in the process meets in one native pool, whatever named pool it asked for.
    const sharedRuntimeLogin = decodeURIComponent(url.username) === SHARED_RUNTIME_IDENTITY.role;
    const processBudget = budget.maxConnections.pipe(
      Option.map((limit) => (sharedRuntimeLogin ? limit : privateLoginConnections(limit))),
    );
    const maxConnections = budget.processShared
      ? Option.getOrElse(processBudget, () => pool.maxConnections)
      : budgetedMaxConnections(pool.maxConnections, budget.maxConnections);
    // Only the shared runtime role's default-deadline pool keeps connections warm: one warm pool per process.
    const sharedRuntimePool = budget.processShared && pool.deadlines === undefined && sharedRuntimeLogin;
    return {
      acquireTimeout: Duration.millis(pool.acquireTimeoutMillis),
      connectTimeout: Duration.millis(connectTimeoutMillis),
      // An unset idle timeout leaves the driver default (a minute of idleness).
      idleTimeout: Option.isSome(budget.idleTimeoutMillis)
        ? Duration.millis(budget.idleTimeoutMillis.value)
        : undefined,
      maxConnections,
      // A pool asking for fewer connections than the minimum keeps all of them warm, never more than it may open.
      minConnections: sharedRuntimePool ? Math.min(budget.minConnections, maxConnections) : 0,
      processShared: budget.processShared,
      startupParameters,
      url: connectionString,
    };
  },
);

/*
 * Pool wait, tagged only with the pool's fixed name. A sampler reads the pool's occupancy at once and
 * then a few times within every acquisition deadline: it sets the waiting checkouts and connections in
 * use, and adds the waiting checkouts times the sample interval to a cumulative wait counter. That
 * counter is a sampled estimate. A checkout that waits to its deadline is seen by at least three
 * samples, so a missed deadline raises the counter by about one acquisition deadline. Native statement
 * and transaction spans separately report connection hand-off times and failed checkout deadlines.
 */
const waitingCheckouts = Metric.gauge('ontos_db_pool_waiting_checkouts', {
  description: 'Checkouts waiting for a connection at the latest sample, by pool.',
});
const connectionsInUse = Metric.gauge('ontos_db_pool_connections_in_use', {
  description: 'Connections checked out of the pool at the latest sample, by pool.',
});
const connectionsMax = Metric.gauge('ontos_db_pool_connections_max', {
  description: 'The explicit size of the pool, by pool.',
});
const checkoutWaitMillis = Metric.counter('ontos_db_pool_checkout_wait_millis_total', {
  description:
    'Time checkouts spent waiting for a connection, summed over waiting checkouts, estimated from samples, by pool.',
  incremental: true,
});

// Samples per acquisition deadline, so a checkout that misses its deadline is seen at least three times.
const POOL_SAMPLES_PER_ACQUIRE_DEADLINE = 4;
// Background pools wait up to a statement deadline; one sample a second keeps their gauges current.
const MAX_POOL_SAMPLE_INTERVAL_MILLIS = 1000;

/**
 * Records one open pool's wait metrics for as long as the caller's scope lives: its effective size and
 * occupancy at once and then every quarter of its acquisition deadline, at most every second.
 */
export const observeDatabasePool =
  (pool: DatabasePoolSettings) =>
  (occupancy: Effect.Effect<Pool.Stats>): Effect.Effect<void, never, Scope.Scope> => {
    const attributes = { pool: isPoolLabel(pool.name) ? pool.name : 'other' };
    const intervalMillis = Math.max(
      1,
      Math.min(
        MAX_POOL_SAMPLE_INTERVAL_MILLIS,
        Math.floor(pool.acquireTimeoutMillis / POOL_SAMPLES_PER_ACQUIRE_DEADLINE),
      ),
    );
    const sample = Effect.gen(function* samplePool() {
      const stats = yield* occupancy;
      yield* connectionsMax.pipe(Metric.withAttributes(attributes), Metric.update(stats.max));
      yield* waitingCheckouts.pipe(Metric.withAttributes(attributes), Metric.update(stats.pending));
      yield* connectionsInUse.pipe(Metric.withAttributes(attributes), Metric.update(stats.used));
      yield* checkoutWaitMillis.pipe(Metric.withAttributes(attributes), Metric.update(stats.pending * intervalMillis));
    });
    return sample.pipe(
      Effect.repeat(Schedule.spaced(Duration.millis(intervalMillis))),
      Effect.forkScoped,
      Effect.asVoid,
      Effect.updateContext(Context.omit(Metric.CurrentMetricAttributes)),
    );
  };

/**
 * Opens one host pool on the shared node: lazily, never above its explicit size, failing a checkout
 * that waits longer than its acquisition deadline, and recording its wait metrics. With
 * `ONTOS_DATABASE_POOL_SHARED=true` every owner of the process with the same settings draws from one pool.
 */
export const openDatabasePool = Effect.fn('PoolConfiguration.openDatabasePool')(function* openDatabasePool(
  connectionString: Redacted.Redacted,
  pool: DatabasePoolSettings,
): Effect.fn.Return<
  (typeof PgClient.PgClient)['Service'],
  DatabaseConnectionError,
  Scope.Scope | Reactivity.Reactivity
> {
  const configuration = yield* configureDatabasePool(connectionString, pool);
  const client = yield* Effect.mapError(
    openDatabaseClient(configuration),
    (cause) => new DatabaseConnectionError({ cause, reason: 'Unable to initialize the native PostgreSQL pool' }),
  );
  yield* observeDatabasePool(pool)(client.poolStats);
  return client;
});
