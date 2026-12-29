import { Effect } from 'effect';

/*
 * CONTROLLED FAULT INJECTION. A TCP relay in front of one process's PostgreSQL connection (plaintext, as the local test
 * server speaks it). It changes nothing until armed. Armed, it watches the connection that sends the marker until
 * PostgreSQL reports that connection's next completed `COMMIT`, and drops both sockets instead of delivering the
 * report: the database has committed and the client cannot know. Test support only; no production barrel exports it.
 */

const net = process.getBuiltinModule('node:net');
type Socket = ReturnType<typeof net.connect>;

/** The command tag of a completed commit, as the server's `CommandComplete` message carries it. */
const commitCompleted = 'COMMIT\u0000';

export interface CommitLossRelay {
  /**
   * Loses the next commit acknowledgement of a transaction that sends `marker`, once. The marker is an ASCII value the
   * transaction binds, because a reused connection need not send its statement text again.
   */
  readonly arm: (marker: string) => void;
  /** Connections relayed so far: none means the process never used the relay. */
  readonly connections: () => number;
  /** Commit acknowledgements lost so far. */
  readonly lost: () => number;
}

const listen = (listenPort: number, target: { readonly host: string; readonly port: number }) =>
  Effect.callback<{ readonly close: () => void; readonly relay: CommitLossRelay }>((resume) => {
    const sockets = new Set<Socket>();
    let marker: string | null = null;
    let lost = 0;
    let connections = 0;
    const server = net.createServer((client) => {
      const upstream = net.connect(target.port, target.host === 'localhost' ? '127.0.0.1' : target.host);
      connections += 1;
      sockets.add(client);
      sockets.add(upstream);
      const end = () => {
        client.destroy();
        upstream.destroy();
        sockets.delete(client);
        sockets.delete(upstream);
      };
      let marked = false;
      client.on('error', end);
      upstream.on('error', end);
      client.on('close', end);
      upstream.on('close', end);
      client.on('data', (chunk: Buffer) => {
        marked ||= marker !== null && chunk.toString('latin1').includes(marker);
        upstream.write(chunk);
      });
      upstream.on('data', (chunk: Buffer) => {
        if (marked && marker !== null && chunk.toString('latin1').includes(commitCompleted)) {
          marker = null;
          lost += 1;
          end();
          return;
        }
        client.write(chunk);
      });
    });
    const close = () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    };
    server.listen(listenPort, '127.0.0.1', () => {
      resume(
        Effect.succeed({
          close,
          relay: {
            arm: (value) => {
              marker = value;
            },
            connections: () => connections,
            lost: () => lost,
          },
        }),
      );
    });
  });

/** Starts the relay on a fixed loopback port for the lifetime of the surrounding scope. */
export const startCommitLossRelay = (listenPort: number, target: { readonly host: string; readonly port: number }) =>
  Effect.acquireRelease(listen(listenPort, target), ({ close }) => Effect.sync(close)).pipe(
    Effect.map(({ relay }) => relay),
  );
