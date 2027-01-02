import { NodeSocketServer } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import {
  Cause,
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  Option,
  Redacted,
  Scope,
} from 'effect';
import { NetAddress } from 'effect/net';
import { Socket } from 'effect/socket';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { expect, it } from 'effect-rstest';

import { bulkImportPlacesOf } from '../../src/db/bulk-import-places.ts';
import { guardedPgClientLayer, makeCoreDatabase } from '../../src/db/client.ts';
import { DatabasePoolRegistryLive, DatabasePools, openDatabaseClient } from '../../src/db/database-client.ts';
import { DATABASE_POOLS, configureDatabasePool } from '../../src/db/pool-configuration.ts';
import {
  IoInsideDatabaseTransaction,
  guardPoolAcquisition,
  insideDatabaseTransaction,
} from '../../src/db/transaction-io-guard.ts';

/** One physical backend session the fake server accepted. */
interface FakeSession {
  closed: boolean;
  /** Opens once the backend connection has ended. */
  readonly ended: Latch.Latch;
  /** The statements of each message batch the server answered at once: one entry is one round trip. */
  readonly roundTrips: string[][];
  readonly statements: string[];
  user: string;
}

interface FakePostgres {
  readonly sessions: FakeSession[];
  /** Completes once at least this many sessions have sent their startup packet. */
  readonly started: (count: number) => Effect.Effect<void>;
  readonly url: (role: string) => Redacted.Redacted;
}

const int16 = (value: number) => {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
};
const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};
const cString = (value: string) => Buffer.from(`${value}\0`);
const message = (type: string, ...body: Buffer[]) => {
  const payload = Buffer.concat(body);
  return Buffer.concat([Buffer.from(type), int32(payload.length + 4), payload]);
};
const readCString = (buffer: Buffer, offset: number) => {
  const end = buffer.indexOf(0, offset);
  return { next: end + 1, value: buffer.toString('utf-8', offset, end) };
};

/** Lock functions answer one binary boolean column (true); every other statement answers no rows. */
const booleanResult = (sql: string) => /pg_(?:try_)?advisory_(?:un)?lock/u.test(sql);
const rowDescription = (sql: string) =>
  booleanResult(sql)
    ? message('T', int16(1), cString('result'), int32(0), int16(0), int32(16), int16(1), int32(-1), int16(1))
    : message('n');

/**
 * A minimal PostgreSQL backend: trust authentication, the simple and extended query protocols, transaction
 * status, an error for any statement containing `fail`, and the server's `ROLLBACK` answer to a failed COMMIT.
 */
const serveSession = Effect.fnUntraced(function* serveSession(
  socket: Socket.Socket,
  sessions: FakeSession[],
  onStarted: () => void,
) {
  const session: FakeSession = { closed: false, ended: yield* Latch.make(), roundTrips: [], statements: [], user: '' };
  sessions.push(session);
  const prepared = new Map<string, string>();
  const portals = new Map<string, string>();
  let pending = Buffer.alloc(0);
  let started = false;
  let skipping = false;
  let status = 'I';
  let batch: string[] = [];
  const connection = { terminated: false };

  const execute = (sql: string): Buffer[] => {
    session.statements.push(sql);
    batch.push(sql);
    const statement = sql.trim().toLowerCase();
    // An aborted transaction refuses everything except its end.
    if (statement.includes('fail') || (status === 'E' && !/^(?:commit|rollback)/u.test(statement))) {
      status = status === 'I' ? 'I' : 'E';
      skipping = true;
      return [
        message(
          'E',
          Buffer.from('S'),
          cString('ERROR'),
          Buffer.from('C'),
          cString('22012'),
          Buffer.from('M'),
          cString('failed'),
          Buffer.from([0]),
        ),
      ];
    }
    if (statement.startsWith('begin')) {
      status = 'T';
      return [message('C', cString('BEGIN'))];
    }
    if (statement.startsWith('commit')) {
      const tag = status === 'E' ? 'ROLLBACK' : 'COMMIT';
      status = 'I';
      return [message('C', cString(tag))];
    }
    if (statement.startsWith('rollback to')) {
      status = 'T';
      return [message('C', cString('ROLLBACK'))];
    }
    if (statement.startsWith('rollback')) {
      status = 'I';
      return [message('C', cString('ROLLBACK'))];
    }
    if (statement.startsWith('savepoint') || statement.startsWith('release')) {
      return [message('C', cString(statement.split(' ')[0]?.toUpperCase() ?? 'SAVEPOINT'))];
    }
    return booleanResult(statement)
      ? [message('D', int16(1), int32(1), Buffer.from([1])), message('C', cString('SELECT 1'))]
      : [message('C', cString('SELECT 0'))];
  };

  const extendedQuery = new Map<string, (body: Buffer) => Buffer[]>([
    [
      'B',
      (body) => {
        const portal = readCString(body, 0);
        portals.set(portal.value, prepared.get(readCString(body, portal.next).value) ?? '');
        return [message('2')];
      },
    ],
    ['C', () => [message('3')]],
    [
      'D',
      (body) => {
        const name = readCString(body, 1).value;
        return body[0] === 'S'.codePointAt(0)
          ? [message('t', int16(0)), rowDescription(prepared.get(name) ?? '')]
          : [rowDescription(portals.get(name) ?? '')];
      },
    ],
    ['E', (body) => execute(portals.get(readCString(body, 0).value) ?? '')],
    [
      'P',
      (body) => {
        const name = readCString(body, 0);
        prepared.set(name.value, readCString(body, name.next).value);
        return [message('1')];
      },
    ],
    [
      'Q',
      (body) => {
        const sql = readCString(body, 0).value;
        return [
          ...(booleanResult(sql) ? [rowDescription(sql)] : []),
          ...execute(sql),
          message('Z', Buffer.from(status)),
        ];
      },
    ],
  ]);

  const handle = (type: string, body: Buffer): Buffer[] => {
    if (type === 'S') {
      skipping = false;
      session.roundTrips.push(batch);
      batch = [];
      return [message('Z', Buffer.from(status))];
    }
    if (type === 'X') {
      connection.terminated = true;
      return [];
    }
    if (skipping) {
      return [];
    }
    return extendedQuery.get(type)?.(body) ?? [];
  };

  /** The length of the frame at the head of the buffer, or infinity until its length prefix has arrived. */
  const frameLength = () => {
    if (!started) {
      return pending.length < 8 ? Number.POSITIVE_INFINITY : pending.readInt32BE(0);
    }
    return pending.length < 5 ? Number.POSITIVE_INFINITY : pending.readInt32BE(1) + 1;
  };

  const answer = (frame: Buffer): Buffer[] => {
    if (started) {
      return handle(String.fromCodePoint(frame[0] ?? 0), frame.subarray(5));
    }
    if (frame.readInt32BE(4) === 80_877_103) {
      return [Buffer.from('N')];
    }
    const fields = frame.subarray(8).toString('utf-8').split('\0');
    session.user = fields[fields.indexOf('user') + 1] ?? '';
    started = true;
    onStarted();
    return [message('R', int32(0)), message('K', int32(1), int32(1)), message('Z', Buffer.from('I'))];
  };

  // The startup frame comes first, then typed messages; a partial frame waits for the next chunk.
  const converse = Effect.gen(function* converse() {
    const pull = yield* Socket.readerBytes(socket);
    const writer = yield* socket.writer;
    while (!connection.terminated) {
      pending = Buffer.concat([pending, ...(yield* pull)]);
      const replies: Buffer[] = [];
      for (let length = frameLength(); !connection.terminated && pending.length >= length; length = frameLength()) {
        replies.push(...answer(pending.subarray(0, length)));
        pending = pending.subarray(length);
      }
      if (replies.length > 0) {
        yield* writer.write(Buffer.concat(replies));
      }
    }
    yield* writer.write(new Socket.CloseEvent());
  });
  // A client that disconnects ends its session; the backend observes that as a closed connection.
  yield* converse.pipe(
    Effect.scoped,
    Effect.ignore,
    Effect.ensuring(
      Effect.suspend(() => {
        session.closed = true;
        return session.ended.open;
      }),
    ),
  );
});

const startedSessionCount = (sessions: readonly FakeSession[]) => {
  let count = 0;
  for (const { user } of sessions) {
    count += user === '' ? 0 : 1;
  }
  return count;
};

const fakePostgres = Effect.gen(function* fakePostgres() {
  const sessions: FakeSession[] = [];
  // Each waiter opens once `count` sessions have started; every started session checks them all.
  const waiters: { readonly count: number; readonly latch: Latch.Latch }[] = [];
  const onStarted = () => {
    for (const { count, latch } of waiters) {
      if (startedSessionCount(sessions) >= count) {
        Latch.openUnsafe(latch);
      }
    }
  };
  const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 });
  const { address } = server;
  if (!NetAddress.isInetAddress(address)) {
    return yield* Effect.die('The fake PostgreSQL server did not bind a TCP listener');
  }
  yield* server.run((socket) => serveSession(socket, sessions, onStarted)).pipe(Effect.forkScoped);
  const fake: FakePostgres = {
    sessions,
    started: (count) =>
      Effect.suspend(() => {
        const latch = Latch.makeUnsafe(startedSessionCount(sessions) >= count);
        waiters.push({ count, latch });
        return latch.await;
      }),
    url: (role) => Redacted.make(`postgresql://${role}:secret@127.0.0.1:${address.port}/ontos`),
  };
  return fake;
});

const sharedPoolsWith =
  (environment: Readonly<Record<string, string>>) =>
  <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.gen(function* withSharedPools() {
      const context = yield* Layer.build(DatabasePoolRegistryLive.pipe(Layer.provide(Reactivity.layer)));
      return yield* program.pipe(Effect.provideContext(context));
    }).pipe(
      Effect.scoped,
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ...environment, ONTOS_DATABASE_POOL_SHARED: 'true' }),
      ),
    );
const sharedPools = sharedPoolsWith({});
const privatePools = Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({}));

/** One owner's client, open until its own scope closes. */
const ownerClient = (
  url: Redacted.Redacted,
  scope: Scope.Scope,
  settings?: { readonly maxConnections?: number; readonly statementTimeout?: number },
) =>
  Effect.gen(function* openOwnerClient() {
    const pool = {
      ...DATABASE_POOLS.ownerRequest,
      maxConnections: settings?.maxConnections ?? DATABASE_POOLS.ownerRequest.maxConnections,
    };
    // A pool states deadlines only when it asks for its own; the default-deadline pool is the one kept warm.
    const configuration = yield* configureDatabasePool(
      url,
      settings?.statementTimeout === undefined
        ? pool
        : { ...pool, deadlines: { statement_timeout: settings.statementTimeout } },
    );
    const reactivity = yield* Reactivity.make;
    return yield* openDatabaseClient(configuration).pipe(
      Effect.provideService(Reactivity.Reactivity, reactivity),
      Scope.provide(scope),
    );
  });

const query = (client: PgClient.PgClient, sql: string) => client.unsafe(sql).pipe(Effect.asVoid);

const sessionRunning = (fake: FakePostgres, sql: string) =>
  fake.sessions.filter((session) => session.statements.includes(sql));

/** Terminate is asynchronous: the backend sees the socket close shortly after the pool shuts down. */
const awaitClosed = (session: FakeSession | undefined) => (session === undefined ? Effect.void : session.ended.await);

it.live('gives two owners asking for the same role one native pool', () =>
  Effect.gen(function* sameRole() {
    const fake = yield* fakePostgres;
    const crm = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);
    const pricing = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);

    yield* query(crm, 'select 1 as crm');
    yield* query(pricing, 'select 1 as pricing');

    expect(crm.config).toBe(pricing.config);
    expect(fake.sessions.map(({ statements, user }) => ({ statements, user }))).toStrictEqual([
      { statements: ['select 1 as crm', 'select 1 as pricing'], user: 'ontos_runtime' },
    ]);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('two owners over one native pool share its bulk import places, and another pool has its own', () =>
  Effect.gen(function* placesOfOnePool() {
    const fake = yield* fakePostgres;
    /** One owner's Core database: its Action runtimes, however many it builds, read the places from here. */
    const placesFor = (role: string) =>
      makeCoreDatabase(
        { connectionString: Redacted.value(fake.url(role)), expectedRole: role },
        DATABASE_POOLS.ownerRequest,
      ).pipe(Effect.map(({ executor }) => bulkImportPlacesOf(executor.$client)));
    const pool = yield* Scope.make();
    const [crm, pricing] = yield* Effect.all([placesFor('ontos_runtime'), placesFor('ontos_runtime')], {
      concurrency: 1,
    }).pipe(Scope.provide(pool));
    const party = yield* placesFor('party_registry_runtime');
    /** Whether an import of this company finds a place at once. */
    const placed = Effect.fnUntraced(function* placedAtOnce(places: typeof crm, tenantId: string) {
      const run = yield* places.take(tenantId, true).pipe(Effect.scoped, Effect.forkChild({ startImmediately: true }));
      const answer = run.pollUnsafe() !== undefined;
      yield* Fiber.interrupt(run);
      return answer;
    });

    yield* Effect.scoped(
      Effect.gen(function* holdBothPlaces() {
        yield* crm.take('a', true);
        expect(yield* placed(pricing, 'a')).toBe(false);
        yield* pricing.take('b', true);
        expect(yield* placed(crm, 'c')).toBe(false);
        expect(yield* placed(party, 'a')).toBe(true);
      }),
    );
    expect(yield* placed(pricing, 'c')).toBe(true);

    // The places end with their pool: the next one starts with its own.
    yield* Scope.close(pool, Exit.void);
    expect(yield* placesFor('ontos_runtime')).not.toBe(crm);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('counts one native pool once for all its owners, with the imports that wait for its places', () =>
  Effect.gen(function* processOccupancy() {
    const fake = yield* fakePostgres;
    const registry = yield* DatabasePools;
    const pool = yield* Scope.make();
    const url = fake.url('ontos_runtime');
    const open = ownerClient(url, pool, { maxConnections: 1 });
    const [crm, pricing] = yield* Effect.all([open, open], { concurrency: 1 });
    expect(yield* registry.occupancy).toHaveLength(1);

    yield* Effect.scoped(
      Effect.gen(function* pressOnPool() {
        yield* crm.reserve;
        const checkout = yield* pricing.reserve.pipe(Effect.scoped, Effect.forkChild({ startImmediately: true }));
        const places = bulkImportPlacesOf(crm);
        yield* places.take('a', true);
        const queued = yield* places.take('a', true).pipe(Effect.scoped, Effect.forkChild({ startImmediately: true }));
        expect(yield* registry.occupancy).toStrictEqual([
          {
            bulkImportsRunning: 1,
            bulkImportsWaiting: 1,
            maxConnections: 1,
            poolId: 1,
            used: 1,
            waiting: 1,
          },
        ]);
        yield* Fiber.interrupt(queued);
        yield* Fiber.interrupt(checkout);
      }),
    );
    expect(yield* registry.occupancy).toMatchObject([{ bulkImportsRunning: 0, bulkImportsWaiting: 0, waiting: 0 }]);

    yield* Scope.close(pool, Exit.void);
    expect(yield* registry.occupancy).toStrictEqual([]);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('gives different roles different pools', () =>
  Effect.gen(function* differentRoles() {
    const fake = yield* fakePostgres;
    const runtime = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);
    const party = yield* ownerClient(fake.url('party_registry_runtime'), yield* Effect.scope);

    yield* query(runtime, 'select 1 as runtime');
    yield* query(party, 'select 1 as party');

    expect(runtime.config).not.toBe(party.config);
    expect(fake.sessions.map(({ user }) => user)).toStrictEqual(['ontos_runtime', 'party_registry_runtime']);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('serves twelve owners from the process budget and queues another checkout until a lease closes', () =>
  Effect.gen(function* processWideCapacity() {
    const fake = yield* fakePostgres;
    const parent = yield* Effect.scope;
    const url = fake.url('ontos_runtime');
    const leases = yield* Effect.forEach(Array.from({ length: 12 }), () =>
      Effect.gen(function* reserveForOwner() {
        const scope = yield* Scope.fork(parent);
        const client = yield* ownerClient(url, parent);
        yield* client.reserve.pipe(Scope.provide(scope));
        return scope;
      }),
    );
    expect(fake.sessions).toHaveLength(12);

    const next = yield* ownerClient(url, parent);
    const acquired = yield* Deferred.make<boolean>();
    const started = yield* Deferred.make<boolean>();
    yield* Deferred.succeed(started, true).pipe(
      Effect.andThen(Effect.andThen(next.reserve, Deferred.succeed(acquired, true))),
      Effect.scoped,
      Effect.forkScoped,
    );
    yield* Deferred.await(started);
    yield* Effect.yieldNow;
    expect(yield* Deferred.isDone(acquired)).toBe(false);
    const [first] = leases;
    if (first === undefined) {
      return yield* Effect.die('The pool capacity test opened no lease');
    }
    yield* Scope.close(first, Exit.void);
    yield* Deferred.await(acquired);
    expect(fake.sessions).toHaveLength(12);
    return yield* Effect.void;
  }).pipe(
    Effect.scoped,
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        ONTOS_DATABASE_POOL_MAX_CONNECTIONS: '12',
        ONTOS_DATABASE_POOL_SHARED: 'true',
      }),
    ),
    sharedPools,
  ),
);

it.live('keeps the shared pool open until its last owner closes', () =>
  Effect.gen(function* lastOwnerCloses() {
    const fake = yield* fakePostgres;
    const url = fake.url('ontos_runtime');
    const crmScope = yield* Scope.make();
    const pricingScope = yield* Scope.make();
    const crm = yield* ownerClient(url, crmScope);
    const pricing = yield* ownerClient(url, pricingScope);
    yield* query(crm, 'select 1 as before_close');

    yield* Scope.close(crmScope, Exit.void);
    yield* query(pricing, 'select 1 as after_close');
    expect(fake.sessions).toHaveLength(1);
    expect(fake.sessions[0]?.closed).toBe(false);

    yield* Scope.close(pricingScope, Exit.void);
    yield* awaitClosed(fake.sessions[0]);
    const later = yield* ownerClient(url, yield* Effect.scope);
    yield* query(later, 'select 1 as reopened');
    expect(later.config).not.toBe(pricing.config);
    expect(sessionRunning(fake, 'select 1 as reopened')).toStrictEqual([fake.sessions[1]]);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('keeps each owner client in its own transactions on the shared pool', () =>
  Effect.gen(function* ownTransactions() {
    const fake = yield* fakePostgres;
    const crm = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);
    const redemption = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);

    yield* crm.withTransaction(
      Effect.andThen(query(crm, 'select 1 as inside'), query(redemption, 'select 1 as autocommit')),
    );

    const [transaction] = sessionRunning(fake, 'select 1 as inside');
    const [autocommit] = sessionRunning(fake, 'select 1 as autocommit');
    expect(transaction?.statements).toStrictEqual(['BEGIN', 'select 1 as inside', 'COMMIT']);
    expect(autocommit).not.toBe(transaction);
    expect(autocommit?.statements).toStrictEqual(['select 1 as autocommit']);

    const aborted = yield* Effect.exit(crm.withTransaction(Effect.ignore(query(crm, 'select fail'))));
    expect(Exit.isFailure(aborted)).toBe(true);
    expect(Option.getOrThrow(Exit.findErrorOption(aborted))).toMatchObject({ reason: { operation: 'commit' } });
  }).pipe(Effect.scoped, sharedPools),
);

it.live('sends BEGIN in the round trip of the first statement and nothing for an empty transaction', () =>
  Effect.gen(function* openingRoundTrip() {
    const fake = yield* fakePostgres;
    const client = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);

    yield* client.withTransaction(Effect.void);
    expect(fake.sessions[0]?.statements).toEqual([]);

    yield* client.withTransaction(
      Effect.gen(function* scopedWork() {
        yield* client.unsafe('select 1 as scope').withoutTransform;
        yield* client.unsafe('select 1 as work').values;
      }),
    );
    expect(fake.sessions[0]?.roundTrips).toEqual([['BEGIN', 'select 1 as scope'], ['select 1 as work'], ['COMMIT']]);

    // Positional rows cannot share the batch, and a chosen isolation level opens the transaction itself.
    yield* client
      .withTransaction(client.unsafe('select 1 as positional').values)
      .pipe(Effect.provideService(SqlClient.BeginTransaction, 'BEGIN ISOLATION LEVEL REPEATABLE READ'));
    expect(fake.sessions[0]?.roundTrips.slice(3)).toEqual([
      ['BEGIN ISOLATION LEVEL REPEATABLE READ'],
      ['select 1 as positional'],
      ['COMMIT'],
    ]);
    expect(fake.sessions).toHaveLength(1);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('lets no concurrent statement reach the server ahead of BEGIN', () =>
  Effect.gen(function* concurrentOpening() {
    const fake = yield* fakePostgres;
    const client = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);
    yield* client.withTransaction(
      Effect.all(
        ['select 1 as a', 'select 1 as b', 'select 1 as c'].map((sql) => query(client, sql)),
        { concurrency: 'unbounded' },
      ),
    );
    expect(fake.sessions[0]?.roundTrips).toEqual([
      ['BEGIN', 'select 1 as a'],
      ['select 1 as b'],
      ['select 1 as c'],
      ['COMMIT'],
    ]);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('keeps a transaction aborted when its opening statement failed, and returns a clean session', () =>
  Effect.gen(function* failedOpening() {
    const fake = yield* fakePostgres;
    const client = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);

    const failed = yield* Effect.exit(client.withTransaction(query(client, 'select fail')));
    expect(Exit.isFailure(failed)).toBe(true);
    expect(fake.sessions[0]?.statements).toEqual(['BEGIN', 'select fail', 'ROLLBACK']);

    // Recovering from the failure must not let later work run or commit.
    const later = yield* Effect.exit(
      client.withTransaction(
        Effect.gen(function* recovered() {
          yield* Effect.ignore(query(client, 'select fail'));
          expect(Exit.isFailure(yield* Effect.exit(query(client, 'select 1 as after_failure')))).toBe(true);
        }),
      ),
    );
    expect(Option.getOrThrow(Exit.findErrorOption(later))).toMatchObject({ reason: { operation: 'commit' } });
    expect(sessionRunning(fake, 'select 1 as after_failure')).toEqual([]);

    yield* client.withTransaction(query(client, 'select 1 as clean'));
    expect(fake.sessions).toHaveLength(1);
    expect(fake.sessions[0]?.roundTrips.slice(-2)).toEqual([['BEGIN', 'select 1 as clean'], ['COMMIT']]);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('routes raw text queries through the owning transaction and guards other checkouts', () =>
  Effect.gen(function* rawTextTransaction() {
    const fake = yield* fakePostgres;
    const scope = yield* Effect.scope;
    const url = fake.url('ontos_runtime');
    const crm = guardPoolAcquisition(yield* ownerClient(url, scope));
    const redemption = guardPoolAcquisition(yield* ownerClient(url, scope));

    yield* crm.withTransaction(
      Effect.gen(function* rawTextQueries() {
        const own = yield* crm.queryTextValues('select 1 as own_text').pipe(insideDatabaseTransaction('test.raw-text'));
        expect(own).toMatchObject({ fields: [], values: [] });

        const outside = yield* redemption.queryTextValues('select 1 as other_text');
        expect(outside).toMatchObject({ fields: [], values: [] });

        const blocked = yield* redemption
          .queryTextValues('select 1 as blocked_text')
          .pipe(insideDatabaseTransaction('test.raw-text'), Effect.exit);
        const defect = Exit.isFailure(blocked) && Cause.squash(blocked.cause);
        expect(defect).toBeInstanceOf(IoInsideDatabaseTransaction);
        expect(defect).toMatchObject({
          io: 'pool-acquisition',
          operationKey: 'test.raw-text',
        });
      }),
    );

    const [transaction] = sessionRunning(fake, 'select 1 as own_text');
    const [autocommit] = sessionRunning(fake, 'select 1 as other_text');
    expect(transaction?.statements).toEqual(['BEGIN', 'select 1 as own_text', 'COMMIT']);
    expect(autocommit?.statements).toEqual(['select 1 as other_text']);
    expect(sessionRunning(fake, 'select 1 as blocked_text')).toEqual([]);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('keeps session advisory locks on a private session', () =>
  Effect.gen(function* privateLockSession() {
    const fake = yield* fakePostgres;
    const url = fake.url('ontos_runtime');
    const pooled = yield* ownerClient(url, yield* Effect.scope);

    yield* Effect.scoped(
      Effect.gen(function* acquirePrivateLock() {
        const configuration = yield* configureDatabasePool(url, { ...DATABASE_POOLS.ownerRequest, maxConnections: 1 });
        const reactivity = yield* Reactivity.make;
        const privateClient = yield* PgClient.make(configuration).pipe(
          Effect.provideService(Reactivity.Reactivity, reactivity),
        );
        yield* privateClient.unsafe("select pg_try_advisory_lock(hashtextextended('test-lock', 0))");
        yield* query(pooled, 'select 1 as while_locked');
      }),
    );

    const lock = fake.sessions.find((session) =>
      session.statements.some((statement) => statement.includes('pg_try_advisory_lock')),
    );
    const [work] = sessionRunning(fake, 'select 1 as while_locked');
    expect(lock).toBeDefined();
    expect(work).not.toBe(lock);
    expect(lock?.statements.filter((statement) => !statement.includes('advisory'))).toStrictEqual([]);
    yield* awaitClosed(lock);
    expect(work?.closed).toBe(false);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('gives every client its own pool without the process flag', () =>
  Effect.gen(function* privateByDefault() {
    const fake = yield* fakePostgres;
    const crm = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);
    const pricing = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);

    yield* query(crm, 'select 1 as crm');
    yield* query(pricing, 'select 1 as pricing');

    expect(crm.config).not.toBe(pricing.config);
    expect(fake.sessions).toHaveLength(2);
  }).pipe(Effect.scoped, privatePools),
);

it.live('coalesces concurrent first owners without sharing their transaction identities', () =>
  Effect.gen(function* concurrentOwners() {
    const fake = yield* fakePostgres;
    const scope = yield* Effect.scope;
    const [first, second] = yield* Effect.all(
      [ownerClient(fake.url('ontos_runtime'), scope), ownerClient(fake.url('ontos_runtime'), scope)],
      { concurrency: 'unbounded' },
    );
    expect(first.config).toBe(second.config);
    expect(first.transactionService).not.toBe(second.transactionService);
    yield* query(first, 'select 1 as first_owner');
    yield* query(second, 'select 1 as second_owner');
    expect(fake.sessions).toHaveLength(1);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('does not share pools with different explicit limits or server deadlines', () =>
  Effect.gen(function* distinctBudgets() {
    const fake = yield* fakePostgres;
    const scope = yield* Effect.scope;
    const url = fake.url('ontos_runtime');
    const first = yield* ownerClient(url, scope, { maxConnections: 1 });
    const second = yield* ownerClient(url, scope, { maxConnections: 2 });
    const deadline = yield* ownerClient(url, scope, { maxConnections: 1, statementTimeout: 1000 });
    yield* query(first, 'select 1 as first_budget');
    yield* query(second, 'select 1 as second_budget');
    yield* query(deadline, 'select 1 as custom_deadline');
    expect(first.config).not.toBe(second.config);
    expect(first.config).not.toBe(deadline.config);
    expect(fake.sessions).toHaveLength(3);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('opens the configured minimum for the shared runtime-role pool only, before any statement', () =>
  Effect.gen(function* warmMinimum() {
    const fake = yield* fakePostgres;
    const scope = yield* Effect.scope;
    const runtime = yield* ownerClient(fake.url('ontos_runtime'), scope);
    const party = yield* ownerClient(fake.url('party_registry_runtime'), scope);
    // The pool opens its minimum in the background; another role's pool opens nothing.
    yield* fake.started(2);
    expect(yield* party.poolStats).toMatchObject({ idle: 0, used: 0 });
    expect(fake.sessions.map(({ statements, user }) => ({ statements, user }))).toStrictEqual([
      { statements: [], user: 'ontos_runtime' },
      { statements: [], user: 'ontos_runtime' },
    ]);

    // A request reuses a warm session instead of opening another.
    yield* query(runtime, 'select 1 as warm');
    expect(fake.sessions).toHaveLength(2);

    // A private advisory-lock session on the same role opens only the one session it locks with.
    yield* Effect.scoped(
      Effect.gen(function* privateLockSession() {
        const services = yield* Layer.build(
          guardedPgClientLayer(fake.url('ontos_runtime'), {
            pool: { ...DATABASE_POOLS.ownerPrivate, maxConnections: 1 },
            pooling: 'private',
          }),
        );
        yield* Context.get(services, PgClient.PgClient).unsafe("select pg_try_advisory_lock(hashtextextended('k', 0))");
      }),
    );
    expect(fake.sessions).toHaveLength(3);
  }).pipe(
    Effect.scoped,
    sharedPoolsWith({ ONTOS_DATABASE_POOL_MAX_CONNECTIONS: '6', ONTOS_DATABASE_POOL_MIN_CONNECTIONS: '2' }),
  ),
);

it.live('does not share pools with different minimums', () =>
  Effect.gen(function* distinctMinimums() {
    const fake = yield* fakePostgres;
    const configuration = yield* configureDatabasePool(fake.url('ontos_runtime'), DATABASE_POOLS.ownerRequest);
    const reactivity = yield* Reactivity.make;
    const open = (minConnections: number) =>
      openDatabaseClient({ ...configuration, minConnections }).pipe(
        Effect.provideService(Reactivity.Reactivity, reactivity),
      );
    const cold = yield* open(0);
    const warm = yield* open(1);
    expect(cold.config).not.toBe(warm.config);
    yield* fake.started(1);
    expect(yield* cold.poolStats).toMatchObject({ idle: 0, used: 0 });
    yield* query(warm, 'select 1 as warm');
    expect(fake.sessions).toHaveLength(1);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('fails closed when sharing is enabled without a process host registry', () =>
  Effect.gen(function* missingHostRegistry() {
    const fake = yield* fakePostgres;
    const result = yield* Effect.exit(ownerClient(fake.url('ontos_runtime'), yield* Effect.scope));
    expect(Exit.isFailure(result)).toBe(true);
    expect(Option.getOrThrow(Exit.findErrorOption(result))).toMatchObject({ reason: { operation: 'acquire' } });
    expect(fake.sessions).toHaveLength(0);
  }).pipe(
    Effect.scoped,
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ ONTOS_DATABASE_POOL_SHARED: 'true' }),
    ),
  ),
);

it.live('keeps native driver metadata and after-commit callbacks on each owner client', () =>
  Effect.gen(function* nativeTransactionCallbacks() {
    const fake = yield* fakePostgres;
    const first = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);
    const second = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope);
    const committed: string[] = [];
    expect(first.driver).toBe('pg');
    expect(second.driver).toBe('pg');
    yield* first.withTransaction(
      Effect.gen(function* outerTransaction() {
        yield* first.afterCommit(
          Effect.sync(() => {
            committed.push('first');
          }),
        );
        yield* second.withTransaction(
          second.afterCommit(
            Effect.sync(() => {
              committed.push('second');
            }),
          ),
        );
        expect(committed).toEqual(['second']);
      }),
    );
    expect(committed).toEqual(['second', 'first']);
  }).pipe(Effect.scoped, sharedPools),
);

it.live('closes shared pools when the runtime registry shuts down with owner scopes still open', () =>
  Effect.gen(function* runtimeShutdown() {
    const fake = yield* fakePostgres;
    const ownerScope = yield* Effect.scope;
    yield* Effect.scoped(
      Effect.gen(function* runtimeScope() {
        const registry = Context.get(
          yield* Layer.build(DatabasePoolRegistryLive.pipe(Layer.provide(Reactivity.layer))),
          DatabasePools,
        );
        const client = yield* ownerClient(fake.url('ontos_runtime'), ownerScope).pipe(
          Effect.provideService(DatabasePools, registry),
        );
        yield* query(client, 'select 1 as before_shutdown');
        expect(fake.sessions[0]?.closed).toBe(false);
      }),
    );
    yield* awaitClosed(fake.sessions[0]);
    expect(fake.sessions[0]?.closed).toBe(true);
  }).pipe(
    Effect.scoped,
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ ONTOS_DATABASE_POOL_SHARED: 'true' }),
    ),
  ),
);

it.live('reports native pool occupancy and waiters, then returns to idle after a reservation', () =>
  Effect.gen(function* poolStatistics() {
    const fake = yield* fakePostgres;
    const client = yield* ownerClient(fake.url('ontos_runtime'), yield* Effect.scope, { maxConnections: 1 });
    const statistics = client.poolStats;
    expect(yield* statistics).toMatchObject({ idle: 0, pending: 0, used: 0 });
    const reservation = yield* Scope.make();
    yield* client.reserve.pipe(Scope.provide(reservation));
    expect(yield* statistics).toMatchObject({ idle: 0, pending: 0, used: 1 });
    const waiting = yield* client.reserve.pipe(Effect.scoped, Effect.forkScoped);
    yield* Effect.yieldNow;
    expect(yield* statistics).toMatchObject({ idle: 0, pending: 1, used: 1 });
    yield* Scope.close(reservation, Exit.void);
    yield* Fiber.join(waiting);
    expect(yield* statistics).toMatchObject({ idle: 1, pending: 0, used: 0 });
  }).pipe(Effect.scoped, sharedPools),
);
