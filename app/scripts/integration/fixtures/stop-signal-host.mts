/** The real host, public port shutdown and stop signal, with a loopback unit for the stop-signal tests. */
import { createServer } from 'node:http';

import { NodeHttpServer } from '@effect/platform-node';
import {
  Clock,
  Config,
  Console,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Ref,
  Scope,
  Stream,
} from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';

import {
  PUBLIC_PORT_GRACEFUL_CLOSE_CAP,
  hostApplication,
  publicPortClosing,
  stopAccepting,
  stopSignal,
} from '../../zerops/app-host.mts';
import { withKeepAlive } from '../../zerops/http-keep-alive.mts';
import { HostRefusals, HostRefusalsLive } from '../../zerops/host-refusal-log.mts';
import { SupersedeDrains, SupersedeDrainsLive } from '../../zerops/supersede-drain.mts';
import { PROCESS_PORT_STRIDE, balanceProcesses } from '../../zerops/http-processes.mts';

/** The unit port whose first process listens on `port`: the host relays to that process (`processPort`). */
const unitServedOn = (port: number): number => port - PROCESS_PORT_STRIDE;
/** One process in each set, as on a host with one core. */
const oneProcessEach = () => ({
  copiedPorts: new Set<number>(),
  search: balanceProcesses(1),
  searchPorts: new Set<number>(),
  shell: balanceProcesses(1),
});

const unit = Effect.gen(function* unitAnswer() {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.url.startsWith('/slow')) {
    const drain = yield* SupersedeDrains;
    yield* Console.log('[fixture] slow read in flight');
    // Stay in flight until shutdown starts, then answer within the finite-request budget.
    yield* Deferred.await(drain.closing);
    yield* Effect.sleep('1 second');
    return HttpServerResponse.text('slow');
  }
  if (request.url.startsWith('/events')) {
    return HttpServerResponse.stream(
      Stream.tick('50 millis').pipe(Stream.map((): Uint8Array => new TextEncoder().encode('data: tick\n\n'))),
      { contentType: 'text/event-stream' },
    );
  }
  if (request.url.startsWith('/upload')) {
    const bytes = yield* request.stream.pipe(
      Stream.runFoldEffect(
        () => 0,
        (size, chunk) =>
          (size === 0 ? Console.log('[fixture] upload body in flight') : Effect.void).pipe(
            Effect.as(size + chunk.byteLength),
          ),
      ),
      Effect.orDie,
    );
    return HttpServerResponse.text(String(bytes));
  }
  const body = yield* request.arrayBuffer.pipe(Effect.orDie);
  return HttpServerResponse.text(String(body.byteLength));
});

const serveOn = <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>, scope: Scope.Scope) =>
  Effect.gen(function* serve() {
    const server = Context.get(yield* Layer.buildWithScope(NodeHttpServer.layerTest, scope), HttpServer.HttpServer);
    yield* server.serve(app).pipe(Scope.provide(scope));
    return NetAddress.isUnixPathAddress(server.address) ? 0 : server.address.port;
  });

const program = Effect.gen(function* stopSignalHost() {
  const scope = yield* Effect.scope;
  const publicScope = yield* Scope.fork(scope, 'sequential');
  const unitPort = yield* serveOn(unit, scope);
  const published = yield* Ref.make(true);
  const drain = yield* SupersedeDrains;
  const app = hostApplication(
    new Map([['crm', unitServedOn(unitPort)]]),
    published,
    Effect.succeed(Option.none<string>()),
    yield* HostRefusals,
    drain,
    oneProcessEach(),
  );
  // The public server exactly as the host makes it: kept-alive connections and its stop bounds included.
  const publicServer = withKeepAlive(createServer)();
  publicServer.once('connection', (socket) => {
    socket.once('data', () => {
      process.stdout.write('[fixture] first public socket received bytes\n');
    });
  });
  const server = yield* NodeHttpServer.make(() => publicServer, {
    gracefulShutdownTimeout: PUBLIC_PORT_GRACEFUL_CLOSE_CAP,
    host: '127.0.0.1',
    port: 0,
  }).pipe(Scope.provide(publicScope));
  yield* server.serve(app).pipe(Scope.provide(publicScope));
  const port = NetAddress.isUnixPathAddress(server.address) ? 0 : server.address.port;
  const closePublicPort = yield* publicPortClosing(publicScope, drain, publicServer);
  yield* Effect.addFinalizer(() =>
    Console.log('[fixture] closing the public port').pipe(
      Effect.andThen(closePublicPort),
      Effect.andThen(Console.log('[fixture] public port closed')),
    ),
  );
  const clock = yield* Clock.Clock;
  // Start at native SIGTERM delivery; report once no active handles remain, independently of the parent runner.
  process.prependOnceListener('SIGTERM', () => {
    const started = clock.monotonicTimeNanosUnsafe();
    process.once('beforeExit', () => {
      const elapsed = Duration.nanos(clock.monotonicTimeNanosUnsafe() - started);
      process.stdout.write(`STOPPED ${Duration.toMillis(elapsed)}\n`);
    });
  });
  yield* Console.log(`PORT ${String(port)}`);
  // FIXTURE_DRAIN_DEADLINE_AFTER_MS: the drain's deadline passes then, and closes the listener only, as the host's does.
  const deadlineAfter = yield* Config.Int('FIXTURE_DRAIN_DEADLINE_AFTER_MS').pipe(Config.option);
  if (Option.isSome(deadlineAfter)) {
    yield* Effect.sleep(deadlineAfter.value);
    yield* stopAccepting(publicServer);
    yield* Console.log('[fixture] drain deadline: listener closed');
  }
  return yield* Effect.never;
});

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    program.pipe(
      Effect.scoped,
      Effect.raceFirst(stopSignal),
      Effect.provide(Layer.merge(HostRefusalsLive, SupersedeDrainsLive)),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
