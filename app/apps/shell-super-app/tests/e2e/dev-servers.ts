import { NodeServices } from '@effect/platform-node';
import { defineService } from 'e2e';
import { Effect, Exit, Schedule, Schema, Scope } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

interface DevServer {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly executable: string;
  /** The status from which an answer still means "not ready"; 404 unless the ready address is answered so by design. */
  readonly notReadyFrom?: number;
  /** The address that answers once the server is ready. Nothing may answer there before it starts. */
  readonly readyUrl: string;
}

class DevServerFailure extends Schema.TaggedError<DevServerFailure>()('DevServerFailure', { message: Schema.String }) {}

const isReady = ({ notReadyFrom = 404, readyUrl }: DevServer) =>
  HttpClient.get(readyUrl).pipe(
    Effect.map(({ status }) => status < notReadyFrom),
    Effect.timeout('5 seconds'),
    Effect.orElseSucceed(() => false),
  );

const startServer = Effect.fn('DevServers.start')(function* startServer(server: DevServer) {
  const { args, cwd, env, executable, readyUrl } = server;
  if (yield* isReady(server)) {
    return yield* new DevServerFailure({
      message: `${readyUrl} already answers; the browser tests start their own server there.`,
    });
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // The output reaches the job log, so a failed browser test is traced to the server's logged cause.
  const child = yield* spawner.spawn(
    ChildProcess.make(executable, [...args], {
      cwd,
      env,
      extendEnv: true,
      stderr: 'inherit',
      stdin: 'ignore',
      stdout: 'inherit',
    }),
  );
  const ready = isReady(server).pipe(
    Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: (answered) => answered }),
  );
  const ended = child.exitCode.pipe(
    Effect.flatMap((code) =>
      Effect.fail(
        new DevServerFailure({ message: `${executable} ${args.join(' ')} exited with ${code} before it was ready.` }),
      ),
    ),
  );
  return yield* Effect.raceFirst(ready, ended);
});

/** Servers the browser tests need, started together and stopped together; the service holds their ready addresses. */
export const devServers = (
  servers: readonly DevServer[],
  timeouts: { readonly shutdownTimeout: number; readonly startupTimeout: number },
) =>
  defineService({
    ...timeouts,
    async *start({ signal }) {
      const scope = Effect.runSync(Scope.make());
      try {
        await Effect.runPromise(
          Effect.forEach(servers, startServer, { concurrency: 'unbounded', discard: true }).pipe(
            Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
            Scope.provide(scope),
          ),
          { signal },
        );
        yield { urls: servers.map(({ readyUrl }) => readyUrl) };
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    },
  });
