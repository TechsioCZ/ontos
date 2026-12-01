import { NodeSocket, NodeSocketServer } from '@effect/platform-node';
import { Deferred, Effect, Option } from 'effect';
import { NetAddress } from 'effect/net';
import type { Socket } from 'effect/socket';

/*
 * CONTROLLED FAULT INJECTION. A byte-for-byte relay in front of one service of this environment, TLS included. While it
 * is up it changes nothing; `cut` drops every open connection and every later one, as a network partition does, until
 * `restore`.
 */

const pump = (from: Socket.Reader, to: Socket.Writer) => from.pull.pipe(Effect.flatMap(to.writeAll), Effect.forever);

/** `listenPort` fixes the relay's own port, for a service whose address is given before the relay starts. */
export const cuttableRelay = Effect.fnUntraced(function* cuttableRelay(port: number, listenPort = 0) {
  const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: listenPort });
  let partition = yield* Deferred.make<boolean>();
  let relayed = 0;
  const relay = Effect.fnUntraced(function* relay(client: Socket.Socket) {
    if (yield* Deferred.isDone(partition)) {
      return;
    }
    relayed += 1;
    const upstream = yield* NodeSocket.makeNet({ host: '127.0.0.1', port });
    const outbound = pump(yield* client.reader, yield* upstream.writer);
    const inbound = pump(yield* upstream.reader, yield* client.writer);
    yield* outbound.pipe(Effect.raceFirst(inbound), Effect.raceFirst(Deferred.await(partition)));
  });
  /** An accepted connection that was never read stays open unless it is destroyed here. */
  const dropped = Effect.serviceOption(NodeSocket.NetSocket).pipe(
    Effect.flatMap((accepted) => Effect.sync(() => Option.getOrUndefined(accepted)?.destroy())),
  );
  yield* server
    .run((client) => relay(client).pipe(Effect.scoped, Effect.ignore, Effect.ensuring(dropped)))
    .pipe(Effect.forkScoped);
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('The relay must bind one loopback TCP server');
  }
  return {
    cut: Effect.suspend(() => Deferred.succeed(partition, true)).pipe(Effect.asVoid),
    port: server.address.port,
    /** How many connections went through it, to show the service under test really used it. */
    relayed: () => relayed,
    restore: Effect.gen(function* restore() {
      partition = yield* Deferred.make<boolean>();
    }),
  };
});
