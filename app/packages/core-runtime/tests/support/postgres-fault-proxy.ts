import { Effect, Predicate } from 'effect';

/*
 * CONTROLLED FAULT INJECTION. A loopback TCP proxy between a PostgreSQL client and the integration server. It
 * relays every byte unless a test arms a fault: an outage (every open session is cut and new ones are refused)
 * or a commit whose reply never arrives (PostgreSQL commits, then the session is cut before the client learns
 * of it). It reads the plain wire protocol, so it serves only the local server, which speaks no TLS.
 */

const net = process.getBuiltinModule('node:net');
type Socket = InstanceType<typeof net.Socket>;

export interface PostgresFaultProxy {
  /** How many commits lost their reply. */
  readonly dropped: () => number;
  /** Cut the session whose commit follows `statement`, after PostgreSQL committed and before the client hears of it. */
  readonly dropReplyToCommitAfter: (statement: string) => void;
  readonly setOutage: (outage: boolean) => void;
  /** The same database reached through the proxy. */
  readonly url: string;
}

/**
 * The server's command tag of a commit that took effect. A prepared `commit` is sent by name alone, so the
 * reply is the one place the protocol always spells it, and seeing it proves PostgreSQL committed.
 */
const COMMITTED = 'COMMIT\u0000';

class Faults {
  dropped = 0;
  outage = false;
  statement: string | null = null;
  readonly sockets = new Set<Socket>();

  relay(client: Socket, upstream: Socket): void {
    let marked: string | null = null;
    client.on('data', (chunk: Buffer) => {
      if (this.statement !== null && chunk.includes(this.statement)) {
        marked = this.statement;
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (marked !== null && marked === this.statement && chunk.includes(COMMITTED)) {
        this.statement = null;
        this.dropped += 1;
        client.destroy();
        upstream.destroy();
        return;
      }
      client.write(chunk);
    });
  }

  track(socket: Socket, peer: Socket): void {
    this.sockets.add(socket);
    socket.on('error', () => {
      peer.destroy();
    });
    socket.on('close', () => {
      this.sockets.delete(socket);
      peer.destroy();
    });
  }
}

const listen = (database: URL) =>
  Effect.callback<{
    readonly faults: Faults;
    readonly server: ReturnType<typeof net.createServer>;
    readonly url: string;
  }>((resume) => {
    const faults = new Faults();
    const server = net.createServer((client) => {
      if (faults.outage) {
        client.destroy();
        return;
      }
      const upstream = net.connect(Number(database.port), database.hostname);
      faults.track(client, upstream);
      faults.track(upstream, client);
      faults.relay(client, upstream);
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const url = new URL(database.href);
      url.hostname = '127.0.0.1';
      url.port = String(Predicate.hasProperty(address, 'port') ? address.port : 0);
      resume(Effect.succeed({ faults, server, url: url.href }));
    });
  });

/** Starts the proxy in front of one connection string for the lifetime of the surrounding scope. */
export const startPostgresFaultProxy = (connectionString: string) =>
  Effect.acquireRelease(listen(new URL(connectionString)), ({ faults, server }) =>
    Effect.sync(() => {
      for (const socket of faults.sockets) {
        socket.destroy();
      }
      server.close();
    }),
  ).pipe(
    Effect.map(({ faults, url }): PostgresFaultProxy => ({
      dropped: () => faults.dropped,
      dropReplyToCommitAfter: (statement) => {
        faults.statement = statement;
      },
      setOutage: (outage) => {
        faults.outage = outage;
        if (outage) {
          for (const socket of faults.sockets) {
            socket.destroy();
          }
        }
      },
      url,
    })),
  );
