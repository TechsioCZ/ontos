import { Effect } from 'effect';

interface Receiver {
  readonly exitCode: Effect.Effect<number, Error>;
  readonly isRunning: Effect.Effect<boolean, Error>;
  readonly kill: (options: { forceKillAfter: '3 seconds'; killSignal: 'SIGTERM' }) => Effect.Effect<void, Error>;
}

/** A successful stop owns a restart, even if the request fails or is interrupted. */
export const duringDiscoveryOutage = <A, E, R, StartupError, StartupServices>(
  child: Receiver,
  restart: Effect.Effect<Receiver, StartupError, StartupServices>,
  request: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.gen(function* stop() {
      if (!(yield* child.isRunning)) {
        return yield* Effect.fail(new Error('Discovery: owner was not healthy before outage'));
      }
      yield* child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
      // The Node adapter reports a signal exit as a failure. Confirm termination independently.
      yield* Effect.exit(child.exitCode);
      if (yield* child.isRunning) {
        return yield* Effect.fail(new Error('Discovery: owner still running during outage'));
      }
      return yield* Effect.void;
    }),
    () => request,
    () =>
      restart.pipe(
        Effect.flatMap((restored) => restored.isRunning),
        Effect.flatMap((running) =>
          running ? Effect.void : Effect.die(new Error('Discovery: restarted owner exited')),
        ),
        Effect.orDie,
      ),
  );
