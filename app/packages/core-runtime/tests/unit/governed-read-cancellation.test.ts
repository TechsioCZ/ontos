import { NodeSocketServer } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Cause, ConfigProvider, Deferred, Effect, Exit, Fiber, Layer, Logger, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { Headers, HttpEffect, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { Reactivity } from 'effect/reactivity';
import { Socket } from 'effect/socket';
import { isSqlError } from 'effect/sql/SqlError';
import { TestClock } from 'effect/testing';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { DatabasePoolRegistryLive, openDatabaseClient } from '../../src/db/database-client.ts';
import { DATABASE_POOLS, configureDatabasePool } from '../../src/db/pool-configuration.ts';
import { makeGovernedReadHttpHandler } from '../../src/http/governed-read.ts';
import { defineSystemModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineRead } from '../../src/reads/definition.ts';
import { ReadHandlerUnavailable } from '../../src/reads/read-handler-unavailable.ts';
import { ReadRuntime } from '../../src/reads/runtime.ts';
import type { ReadRuntimeService } from '../../src/reads/runtime.ts';
import { fixtureReadAccess } from '../support/access-declaration-fixtures.ts';

/*
 * A caller that leaves while its governed Read holds a database session, over the real HTTP handler, SQL client, pool
 * and PostgreSQL driver. Only the server is scripted: it holds one statement and decides what a cancellation meets.
 */

interface Session {
  readonly statements: string[];
}

interface ServerScript {
  /**
   * What the held statement meets when the driver asks to cancel it. `confirmed` answers `57014`. `late` lets the
   * statement complete first, as PostgreSQL does when it finished before the request arrived: the driver then
   * retires the session, because that request could still hit its next statement.
   */
  readonly cancel: 'confirmed' | 'late';
  /** The exact statement that is answered only once it is cancelled or released. */
  readonly held: string;
  readonly rollback: 'accepted' | 'refused';
}

const HELD = 'select 1 as held';
const NEXT = 'select 1 as next';
const CANCEL_REQUEST = 80_877_102;
const SSL_REQUEST = 80_877_103;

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
const errorResponse = (code: string) =>
  message('E', cString('SERROR'), cString(`C${code}`), cString('Mscripted failure'), Buffer.from([0]));

const scriptedPostgres = Effect.fnUntraced(function* scriptedPostgres(script: ServerScript) {
  const sessions: Session[] = [];
  const reached = yield* Deferred.make<null>();
  const settled = yield* Deferred.make<'canceled' | 'completed'>();

  const serve = Effect.fnUntraced(function* serveConnection(socket: Socket.Socket) {
    const session: Session = { statements: [] };
    const prepared = new Map<string, string>();
    const portals = new Map<string, string>();
    let pending = Buffer.alloc(0);
    let started = false;
    const connection = { ended: false };
    let skipping = false;
    let status = 'I';

    const execute = Effect.fnUntraced(function* execute(statement: string) {
      session.statements.push(statement);
      const word = statement.split(' ')[0]?.toUpperCase() ?? '';
      let failure: string | undefined;
      if (statement === script.held) {
        yield* Deferred.succeed(reached, null);
        failure = (yield* Deferred.await(settled)) === 'canceled' ? '57014' : undefined;
      } else if (word === 'ROLLBACK' && script.rollback === 'refused') {
        failure = 'XX000';
      }
      if (failure !== undefined) {
        status = 'E';
        skipping = true;
        return [errorResponse(failure)];
      }
      if (word === 'BEGIN') {
        status = 'T';
      } else if (word === 'COMMIT' || word === 'ROLLBACK') {
        status = 'I';
      }
      return [message('C', cString(word === 'SELECT' ? 'SELECT 0' : word))];
    });

    const handle = (type: string, body: Buffer): Effect.Effect<Buffer[]> => {
      if (type === 'S') {
        skipping = false;
        return Effect.succeed([message('Z', Buffer.from(status))]);
      }
      if (type === 'X') {
        connection.ended = true;
        return Effect.succeed([]);
      }
      if (skipping) {
        return Effect.succeed([]);
      }
      if (type === 'P') {
        const name = readCString(body, 0);
        prepared.set(name.value, readCString(body, name.next).value);
        return Effect.succeed([message('1')]);
      }
      if (type === 'B') {
        const portal = readCString(body, 0);
        portals.set(portal.value, prepared.get(readCString(body, portal.next).value) ?? '');
        return Effect.succeed([message('2')]);
      }
      if (type === 'D') {
        const describesStatement = body[0] === 'S'.codePointAt(0);
        return Effect.succeed(describesStatement ? [message('t', Buffer.alloc(2)), message('n')] : [message('n')]);
      }
      if (type === 'C') {
        return Effect.succeed([message('3')]);
      }
      return type === 'E' ? execute(portals.get(readCString(body, 0).value) ?? '') : Effect.succeed([]);
    };

    const start = Effect.fnUntraced(function* start(frame: Buffer) {
      const code = frame.readInt32BE(4);
      if (code === SSL_REQUEST) {
        return [Buffer.from('N')];
      }
      if (code === CANCEL_REQUEST) {
        // A cancellation travels on a connection of its own, which the server closes without an answer.
        connection.ended = true;
        yield* Deferred.succeed(settled, script.cancel === 'confirmed' ? 'canceled' : 'completed');
        return [];
      }
      started = true;
      sessions.push(session);
      return [message('R', int32(0)), message('K', int32(1), int32(1)), message('Z', Buffer.from('I'))];
    });

    const frameLength = () => {
      const prefix = started ? 1 : 0;
      return pending.length < prefix + 4 ? Number.POSITIVE_INFINITY : pending.readInt32BE(prefix) + prefix;
    };

    yield* Effect.gen(function* converse() {
      const pull = yield* Socket.readerBytes(socket);
      const writer = yield* socket.writer;
      while (!connection.ended) {
        pending = Buffer.concat([pending, ...(yield* pull)]);
        for (let length = frameLength(); !connection.ended && pending.length >= length; length = frameLength()) {
          const frame = pending.subarray(0, length);
          pending = pending.subarray(length);
          const replies = yield* started
            ? handle(String.fromCodePoint(frame[0] ?? 0), frame.subarray(5))
            : start(frame);
          if (replies.length > 0) {
            yield* writer.write(Buffer.concat(replies));
          }
        }
      }
      yield* writer.write(new Socket.CloseEvent());
    }).pipe(Effect.scoped, Effect.ignore);
  });

  const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 });
  const { address } = server;
  if (!NetAddress.isInetAddress(address)) {
    return yield* Effect.die('The scripted PostgreSQL server did not bind a TCP listener');
  }
  yield* server.run(serve).pipe(Effect.forkScoped);
  return {
    /** Completes once the server executes the held statement. */
    reached: Deferred.await(reached),
    /** Lets the held statement complete without a cancellation. */
    release: Deferred.succeed(settled, 'completed'),
    sessions,
    url: Redacted.make(`postgresql://party_registry_runtime:secret@127.0.0.1:${address.port}/ontos`),
  };
});

const problem = <const Kind extends string, const Status extends number>(kind: Kind, status: Status) => ({
  kind,
  status,
});
const problems = {
  authentication: () => problem('authentication', 401),
  forbidden: () => problem('forbidden', 403),
  internal: () => problem('internal', 500),
  invalid: () => problem('invalid', 400),
  notFound: () => problem('not-found', 404),
  policyConflict: () => problem('policy-conflict', 409),
  policyIneligible: () => problem('policy-ineligible', 422),
  unavailable: () => problem('unavailable', 503),
};

const readKey = 'core.shell.governed-cancellation-test';
const registration = defineRead(
  {
    accessDeclaration: fixtureReadAccess('core.shell'),
    accessKind: 'detail',
    entrypoint: defineSystemModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'context_permission', permission: 'module.access' },
      entrypointKey: readKey,
      moduleKey: 'core.shell',
      role: 'api',
    }),
    evidencePolicy: { captureMode: 'metadata_only', policyKey: `${readKey}.v1` },
    inputSchema: Schema.Struct({}),
    legalEntityScope: 'forbidden',
    owningModuleKey: 'core.shell',
    permissionTarget: 'module',
    policies: [],
    readKey,
    resultSchema: Schema.Struct({ ok: Schema.Literal(true) }),
    schemaVersion: '1',
  },
  () => Effect.succeed({ evidence: { resultCount: 1 }, result: { ok: true as const } }),
  () => Effect.succeed({}),
  () => ({ kind: 'module', moduleId: 'core.shell' }),
);
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000002',
  authContextRef: 'better-auth-session:governed-cancellation-test',
  authMethod: 'session',
  principalId: '00000000-0000-4000-8000-000000000003',
  tenantId: '00000000-0000-4000-8000-000000000001',
});
const handler = makeGovernedReadHttpHandler({
  authenticatePrincipal: () => Effect.succeed(principal),
  problems,
  registration,
});

const unavailable = () => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'unavailable' });

/** A Read that runs one statement in a transaction of `client` and notes what that transaction ended in. */
const transactionRuntime = (
  client: PgClient.PgClient,
  statement: string,
  settlements: Exit.Exit<unknown, unknown>[],
) => {
  const settled = (exit: Exit.Exit<unknown, unknown>) =>
    Effect.sync(() => {
      settlements.push(exit);
    });
  const runRead = () =>
    client
      .withTransaction(client.unsafe(statement))
      .pipe(Effect.onExit(settled), Effect.mapError(unavailable), Effect.as({ ok: true as const }));
  // SAFETY: This double exercises only the handler's runRead call, whose result is the registration's own.
  return { runRead } as ReadRuntimeService;
};

/** The handler over one pool: each Read runs its statement in the transaction the client owns. */
const governedReads = Effect.fnUntraced(function* governedReads(url: Redacted.Redacted, maxConnections: number) {
  const configuration = yield* configureDatabasePool(url, { ...DATABASE_POOLS.ownerRequest, maxConnections });
  const client: PgClient.PgClient = yield* openDatabaseClient(configuration).pipe(
    Effect.provideService(Reactivity.Reactivity, yield* Reactivity.make),
  );
  /** What each transaction itself ended in, before the HTTP boundary answers for it. */
  const settlements: Exit.Exit<unknown, unknown>[] = [];
  const serve = (statement: string, request: Pick<HttpServerRequest.HttpServerRequest, 'headers'>) =>
    handler({ payload: {}, request }).pipe(
      Effect.provideService(ReadRuntime, transactionRuntime(client, statement, settlements)),
    );
  const read = (statement: string, headers: Readonly<Record<string, string>> = {}) =>
    serve(statement, { headers: Headers.fromInput({ 'x-correlation-id': 'cancellation', ...headers }) }).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request('https://ontos.test/reads/fixture')),
      ),
    );
  /** The status the platform gives the Read of a caller that may abort its request. */
  const status = (statement: string, signal: AbortSignal) =>
    Effect.promise(() =>
      HttpEffect.toWebHandler(
        HttpServerRequest.HttpServerRequest.use((request) => serve(statement, request)).pipe(
          Effect.match({
            onFailure: (failure) => HttpServerResponse.empty({ status: failure.status }),
            onSuccess: (result) => HttpServerResponse.jsonUnsafe(result),
          }),
          Effect.interruptible,
        ),
      )(new Request('https://ontos.test/reads/fixture', { headers: { 'x-correlation-id': 'cancellation' }, signal })),
    ).pipe(Effect.map((response) => response.status));
  return { client, read, settlements, status };
});

const withPooling =
  (pooling: 'private' | 'shared') =>
  <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.gen(function* withPools() {
      const context = yield* Layer.build(DatabasePoolRegistryLive.pipe(Layer.provide(Reactivity.layer)));
      return yield* program.pipe(Effect.provideContext(context));
    }).pipe(
      Effect.scoped,
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_DATABASE_POOL_SHARED: String(pooling === 'shared') }),
      ),
    );

const causeOf = (exit: Exit.Exit<unknown, unknown> | undefined): Cause.Cause<unknown> => {
  if (exit === undefined || Exit.isSuccess(exit)) {
    return expect.unreachable('The abandoned Read must not succeed');
  }
  return exit.cause;
};

/** A cancellation and nothing else: a failing test names the defect that came with it. */
const expectOnlyInterruption = (cause: Cause.Cause<unknown>) => {
  expect(cause.reasons.filter((reason) => !Cause.isInterruptReason(reason))).toEqual([]);
  expect(Cause.hasInterruptsOnly(cause)).toBe(true);
};

const expectSettlementDefect = (cause: Cause.Cause<unknown>) => {
  expect(Cause.hasInterrupts(cause)).toBe(true);
  expect(cause.reasons.filter((reason) => Cause.isDieReason(reason) && isSqlError(reason.defect))).toHaveLength(1);
};

const capturedLoggers = (entries: string[]) =>
  new Set([
    Logger.make((options) => {
      entries.push(JSON.stringify(Logger.formatStructured.log(options)));
    }),
  ]);

/** The boundary reported this many defects, each under its request and none with what failed or where. */
const expectReportedDefects = (entries: readonly string[], count: number) => {
  const defects = entries.filter((entry) => entry.includes('Unexpected governed-read HTTP defect'));
  expect(defects).toHaveLength(count);
  for (const defect of defects) {
    expect(defect).toContain('"correlationId":"cancellation"');
  }
  expect(entries.join('\n')).not.toMatch(/scripted failure|private defect detail|XX000|secret|party_registry_runtime/u);
};

const runRead = () => Effect.die(new Error('private defect detail'));

it.effect('reports a defect once when the stated deadline has not passed', () =>
  Effect.gen(function* defectBeforeDeadline() {
    const logEntries: string[] = [];
    const exit = yield* handler({
      payload: {},
      request: { headers: Headers.fromInput({ 'x-correlation-id': 'cancellation', 'x-ontos-deadline-ms': '250' }) },
    }).pipe(
      Effect.exit,
      // SAFETY: This double exercises only the handler's runRead call, which never returns a result.
      Effect.provideService(ReadRuntime, { runRead } as ReadRuntimeService),
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request('https://ontos.test/reads/fixture')),
      ),
      Effect.provideService(Logger.CurrentLoggers, capturedLoggers(logEntries)),
    );
    expect(Cause.squash(causeOf(exit))).toStrictEqual(problems.internal());
    expectReportedDefects(logEntries, 1);
  }),
);

for (const pooling of ['private', 'shared'] as const) {
  for (const cancel of ['confirmed', 'late'] as const) {
    const title = `${cancel} cancellation on a ${pooling} pool`;

    it.live(`ends an abandoned Read as an interruption only, and frees its place: ${title}`, () =>
      Effect.gen(function* abandonedRead() {
        const server = yield* scriptedPostgres({ cancel, held: HELD, rollback: 'accepted' });
        // One place: a leaked session or permit would leave the next Read waiting for ever.
        const reads = yield* governedReads(server.url, 1);
        const abandoned = yield* reads.read(HELD).pipe(Effect.forkChild);
        yield* server.reached;
        yield* Fiber.interrupt(abandoned);

        expect(reads.settlements).toHaveLength(1);
        expectOnlyInterruption(causeOf(reads.settlements[0]));
        expectOnlyInterruption(yield* Fiber.await(abandoned).pipe(Effect.map(causeOf)));

        expect(yield* reads.read(NEXT)).toEqual({ ok: true });
        // A confirmed cancellation leaves a session to roll back and use again; a retired one is replaced.
        expect(server.sessions.map(({ statements }) => statements)).toEqual(
          cancel === 'confirmed'
            ? [['BEGIN', HELD, 'ROLLBACK', 'BEGIN', NEXT, 'COMMIT']]
            : [
                ['BEGIN', HELD],
                ['BEGIN', NEXT, 'COMMIT'],
              ],
        );
      }).pipe(withPooling(pooling)),
    );

    it.live(`answers a disconnected caller 499, never 500: ${title}`, () =>
      Effect.gen(function* disconnectedCaller() {
        const server = yield* scriptedPostgres({ cancel, held: HELD, rollback: 'accepted' });
        const reads = yield* governedReads(server.url, 1);
        const caller = new AbortController();
        const answer = yield* reads.status(HELD, caller.signal).pipe(Effect.forkChild);
        yield* server.reached;
        caller.abort();
        expect(yield* Fiber.join(answer)).toBe(499);
      }).pipe(withPooling(pooling)),
    );
  }

  it.live(`keeps a refused ROLLBACK a defect although the caller left: ${pooling} pool`, () =>
    Effect.gen(function* refusedRollback() {
      const server = yield* scriptedPostgres({ cancel: 'confirmed', held: HELD, rollback: 'refused' });
      const reads = yield* governedReads(server.url, 1);
      const caller = new AbortController();
      const answer = yield* reads.status(HELD, caller.signal).pipe(Effect.forkChild);
      yield* server.reached;
      caller.abort();
      expect(yield* Fiber.join(answer)).toBe(500);
      expect(reads.settlements).toHaveLength(1);
      expectSettlementDefect(causeOf(reads.settlements[0]));

      // The session is still inside that transaction, so no later Read may meet it.
      expect(yield* reads.read(NEXT)).toEqual({ ok: true });
      expect(server.sessions.map(({ statements }) => statements)).toEqual([
        ['BEGIN', HELD, 'ROLLBACK'],
        ['BEGIN', NEXT, 'COMMIT'],
      ]);
    }).pipe(withPooling(pooling)),
  );

  for (const rollback of ['accepted', 'refused'] as const) {
    it.effect(`answers its own deadline 503 after a ${rollback} ROLLBACK: ${pooling} pool`, () =>
      Effect.gen(function* ownDeadline() {
        const server = yield* scriptedPostgres({ cancel: 'confirmed', held: HELD, rollback });
        const reads = yield* governedReads(server.url, 1);
        const logEntries: string[] = [];
        const late = yield* reads
          .read(HELD, { 'x-ontos-deadline-ms': '250' })
          .pipe(Effect.provideService(Logger.CurrentLoggers, capturedLoggers(logEntries)), Effect.forkChild);
        yield* server.reached;
        yield* TestClock.adjust('250 millis');
        const exit = yield* Fiber.await(late);
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toStrictEqual(problems.unavailable());

        // The answer waited for the settlement, and the settlement still says what became of the transaction.
        expect(reads.settlements).toHaveLength(1);
        const settlement = causeOf(reads.settlements[0]);
        if (rollback === 'accepted') {
          expectOnlyInterruption(settlement);
        } else {
          expectSettlementDefect(settlement);
        }
        // The 503 cannot carry that defect, so the log must.
        expectReportedDefects(logEntries, rollback === 'refused' ? 1 : 0);
        expect(yield* reads.read(NEXT)).toEqual({ ok: true });
      }).pipe(withPooling(pooling)),
    );

    it.live(`logs a defect of a Read left before its deadline: ${rollback} ROLLBACK, ${pooling} pool`, () =>
      Effect.gen(function* abandonedBeforeDeadline() {
        const server = yield* scriptedPostgres({ cancel: 'confirmed', held: HELD, rollback });
        const reads = yield* governedReads(server.url, 1);
        const logEntries: string[] = [];
        const abandoned = yield* reads
          .read(HELD, { 'x-ontos-deadline-ms': '60000' })
          .pipe(Effect.provideService(Logger.CurrentLoggers, capturedLoggers(logEntries)), Effect.forkChild);
        yield* server.reached;
        yield* Fiber.interrupt(abandoned);

        expect(reads.settlements).toHaveLength(1);
        const settlement = causeOf(reads.settlements[0]);
        if (rollback === 'accepted') {
          expectOnlyInterruption(settlement);
        } else {
          expectSettlementDefect(settlement);
        }
        expectReportedDefects(logEntries, rollback === 'refused' ? 1 : 0);
      }).pipe(withPooling(pooling)),
    );
  }

  it.live(`sends nothing for a Read abandoned while it waits for a session: ${pooling} pool`, () =>
    Effect.gen(function* abandonedBeforeDispatch() {
      const server = yield* scriptedPostgres({ cancel: 'confirmed', held: HELD, rollback: 'accepted' });
      const reads = yield* governedReads(server.url, 1);
      const holder = yield* reads.read(HELD).pipe(Effect.forkChild);
      yield* server.reached;
      const queued = yield* reads.read('select 1 as queued').pipe(Effect.forkChild);
      yield* Effect.yieldNow.pipe(
        Effect.andThen(reads.client.poolStats),
        Effect.repeat({ until: ({ pending }) => pending === 1 }),
      );
      yield* Fiber.interrupt(queued);
      expectOnlyInterruption(yield* Fiber.await(queued).pipe(Effect.map(causeOf)));

      // The Read that holds the session is another caller's and completes.
      yield* server.release;
      expect(yield* Fiber.join(holder)).toEqual({ ok: true });
      expect(yield* reads.read(NEXT)).toEqual({ ok: true });
      expect(server.sessions.map(({ statements }) => statements)).toEqual([
        ['BEGIN', HELD, 'COMMIT', 'BEGIN', NEXT, 'COMMIT'],
      ]);
    }).pipe(withPooling(pooling)),
  );

  it.live(`waits for a COMMIT already sent when its caller leaves: ${pooling} pool`, () =>
    Effect.gen(function* abandonedDuringCommit() {
      const server = yield* scriptedPostgres({ cancel: 'confirmed', held: 'COMMIT', rollback: 'accepted' });
      const reads = yield* governedReads(server.url, 1);
      const committing = yield* reads.read(NEXT).pipe(Effect.forkChild);
      yield* server.reached;
      const interruption = yield* Fiber.interrupt(committing).pipe(Effect.forkChild({ startImmediately: true }));
      expect(committing.pollUnsafe()).toBeUndefined();
      yield* server.release;
      yield* Fiber.join(interruption);
      expectOnlyInterruption(yield* Fiber.await(committing).pipe(Effect.map(causeOf)));

      expect(yield* reads.read(NEXT)).toEqual({ ok: true });
      expect(server.sessions.map(({ statements }) => statements)).toEqual([
        ['BEGIN', NEXT, 'COMMIT', 'BEGIN', NEXT, 'COMMIT'],
      ]);
    }).pipe(withPooling(pooling)),
  );

  it.live(`leaves a concurrent Read of the same pool untouched: ${pooling} pool`, () =>
    Effect.gen(function* concurrentReader() {
      const server = yield* scriptedPostgres({ cancel: 'confirmed', held: HELD, rollback: 'accepted' });
      const reads = yield* governedReads(server.url, 2);
      const abandoned = yield* reads.read(HELD).pipe(Effect.forkChild);
      yield* server.reached;
      expect(yield* reads.read(NEXT)).toEqual({ ok: true });
      yield* Fiber.interrupt(abandoned);
      expect(yield* reads.read(NEXT)).toEqual({ ok: true });
      const abandonedSession = server.sessions.find(({ statements }) => statements.includes(HELD));
      const readerSession = server.sessions.find((session) => session !== abandonedSession);
      expect(abandonedSession?.statements.slice(0, 3)).toEqual(['BEGIN', HELD, 'ROLLBACK']);
      expect(readerSession?.statements.slice(0, 3)).toEqual(['BEGIN', NEXT, 'COMMIT']);
      expect(server.sessions).toHaveLength(2);
    }).pipe(withPooling(pooling)),
  );
}
