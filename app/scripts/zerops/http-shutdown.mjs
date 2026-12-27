import { Data, Effect } from 'effect';

const DISPOSE = Symbol.for('ontos.node-server.dispose');
class HttpDisposalError extends Data.TaggedError('HttpDisposalError') {}

/**
 * Runs after Modern attaches its server base to the plugin context. Both the Node close listener
 * and the host await the same memoized server-base disposal.
 */
export const httpShutdownPlugin = {
  name: 'ontos-http-shutdown',
  /**
   * @param {{ onPrepare: (prepare: () => void) => void; getServerContext: () => {
   *   nodeServer: import('node:http').Server & { [DISPOSE]?: () => Promise<void> };
   *   serverBase: { dispose: () => Promise<void> };
   * } }} api Modern production server plugin API.
   */
  setup(api) {
    api.onPrepare(() => {
      const { nodeServer, serverBase } = api.getServerContext();
      nodeServer[DISPOSE] = serverBase.dispose.bind(serverBase);
    });
  },
};

/** @param {import('node:http').Server & { [DISPOSE]?: () => Promise<void> }} server Node HTTP server to retire. */
export const drainAndDisposeHttpServer = (server) =>
  Effect.callback((resume) => {
    const drain = setTimeout(() => {
      server.closeAllConnections();
      resume(Effect.void);
    }, 1000);
    server.close(() => {
      clearTimeout(drain);
      resume(Effect.void);
    });
    return Effect.sync(() => clearTimeout(drain));
  }).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        const dispose = server[DISPOSE];
        if (dispose === undefined) {
          return Effect.void;
        }
        return Effect.tryPromise({
          catch: () => new HttpDisposalError({}),
          try: async () => await dispose.call(server),
        }).pipe(Effect.timeoutOption('2 seconds'), Effect.asVoid);
      }),
    ),
  );

/** @param {import('node:http').Server} server Node HTTP server owned by the generated entry. */
export const waitForHttpShutdown = (server) =>
  Effect.callback((resume) => {
    const stop = () => {
      resume(
        drainAndDisposeHttpServer(server).pipe(
          Effect.tapError(() => Effect.logError('HTTP runtime disposal failed')),
          Effect.ignore,
        ),
      );
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    return Effect.sync(() => {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    });
  });
