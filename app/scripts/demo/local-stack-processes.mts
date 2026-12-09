import {
  Clock,
  Context,
  Data,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Result,
  Schema,
  Scope,
  Stream,
} from 'effect';
import type { Cause } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

interface CommandOptions {
  readonly cwd?: string;
  readonly env?: ChildProcess.CommandOptions['env'];
}

type StackProcessError = Data.TaggedEnum<{ readonly StackProcessError: { readonly message: string } }>;
const ProcessFailure = Data.taggedEnum<StackProcessError>();
const processError = (message: string) => ProcessFailure.StackProcessError({ message });
const isNotFound = Schema.is(Schema.Struct({ _tag: Schema.Literal('NotFound') }));
const Errno = Schema.Struct({ code: Schema.String });
const signalGroup = (pid: number, signal: NodeJS.Signals | 0) =>
  Effect.try({ catch: Schema.decodeUnknownOption(Errno), try: () => process.kill(-pid, signal) }).pipe(
    Effect.matchEffect({
      onFailure: (error) => {
        const code = Option.getOrUndefined(error)?.code;
        if (code === 'ESRCH') {
          return Effect.succeed(false);
        }
        if (signal === 0 && code === 'EPERM') {
          return Effect.succeed(true);
        }
        return Effect.fail(processError(`Could not signal local process group ${pid}`));
      },
      onSuccess: Effect.succeed,
    }),
  );

const safeLabel = (label: string) =>
  /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(label)
    ? Effect.succeed(label)
    : Effect.fail(processError('Invalid local process name'));

const fd3Frame = (label: string, bytes: Uint8Array): Effect.Effect<Uint8Array, StackProcessError> => {
  const line = bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes;
  if (line.includes(10) || line.includes(13)) {
    return Effect.fail(processError(`Invalid handover for ${label}`));
  }
  const frame = Buffer.alloc(line.byteLength + 1);
  frame.set(line);
  frame[line.byteLength] = 10;
  return Effect.succeed(frame);
};

export const makeStackProcesses = Effect.fn('Demo.makeStackProcesses')(function* makeStackProcesses(app: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lifetime = yield* Scope.Scope;
  const pidDir = path.resolve(app, '.scratch/demo-pids');
  const logDir = path.resolve(app, '.scratch/demo-logs');
  const channels = new Map<string, () => void>();
  const directories = Effect.all(
    [
      fs.makeDirectory(logDir, { mode: 0o700, recursive: true }),
      fs.makeDirectory(pidDir, { mode: 0o700, recursive: true }),
    ],
    { discard: true },
  );
  const pidPath = (label: string) => path.join(pidDir, `${label}.pid`);
  const logPath = (label: string) => path.join(logDir, `${label}.log`);
  const commandOptions = (options: CommandOptions): ChildProcess.CommandOptions => ({
    cwd: path.resolve(app, options.cwd ?? '.'),
    env: options.env,
    extendEnv: true,
    stdin: 'ignore',
  });

  const foreground = Effect.fn('Demo.foreground')(
    function* foreground(
      label: string,
      command: string,
      args: readonly string[],
      options: CommandOptions,
      capture: boolean,
    ) {
      yield* safeLabel(label);
      yield* directories;
      const log = yield* fs.open(logPath(label), { flag: 'w', mode: 0o600 });
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          ...commandOptions(options),
          additionalFds: capture ? { fd3: { type: 'output' } } : undefined,
        }),
      );
      const [code, , chunks] = yield* Effect.all(
        [
          handle.exitCode,
          Stream.runForEach(handle.all, (chunk) => log.writeAll(chunk)),
          Stream.runCollect(handle.getOutputFd(3)),
        ],
        { concurrency: 'unbounded' },
      );
      if (code !== 0) {
        return yield* Effect.fail(processError(`${label} exited with ${code}`));
      }
      return Buffer.concat(chunks).toString('utf-8');
    },
    (effect, label) =>
      effect.pipe(
        Effect.scoped,
        Effect.mapError(() => processError(`${label} failed; log: ${logPath(label)}`)),
      ),
  );

  const run = (label: string, command: string, args: readonly string[], options: CommandOptions = {}) =>
    Effect.asVoid(foreground(label, command, args, options, false));
  const captureFd3 = (label: string, command: string, args: readonly string[], options: CommandOptions = {}) =>
    foreground(label, command, args, options, true);

  const start = Effect.fn('Demo.startProcess')(
    function* start(
      label: string,
      command: string,
      args: readonly string[],
      options: CommandOptions & { readonly credentialChannel?: boolean } = {},
    ) {
      yield* safeLabel(label);
      yield* directories;
      const registration = yield* fs.open(pidPath(label), { flag: 'wx', mode: 0o600 });
      const channel = yield* Queue.bounded<Uint8Array, Cause.Done>(1);
      const credentialChannel = options.credentialChannel === true;
      const childScope = yield* Scope.fork(lifetime);
      const launch = Effect.gen(function* launchDetached() {
        // Effect cannot pass file handles as stdio. This static shell only opens the log then execs the argv verbatim.
        const child = yield* spawner.spawn(
          ChildProcess.make(
            '/bin/sh',
            [
              '-c',
              'log=$1; shift; umask 077; exec 4>&1 >"$log" 2>&1; command -v "$1" >/dev/null || exit 127; printf ready >&4; exec 4>&-; exec "$@"',
              'ontos-demo',
              logPath(label),
              command,
              ...args,
            ],
            {
              ...commandOptions(options),
              additionalFds: credentialChannel ? { fd3: { type: 'input' } } : undefined,
              detached: true,
              stderr: 'ignore',
              stdout: 'pipe',
            },
          ),
        );
        const ready = yield* Stream.runHead(child.stdout).pipe(Effect.timeoutOption('3 seconds'));
        if (Option.isNone(Option.flatten(ready))) {
          return yield* Effect.fail(processError(`${label} did not launch`));
        }
        yield* registration.writeAll(Buffer.from(`${child.pid}\n`));
        if (credentialChannel) {
          const relay = yield* Stream.run(Stream.fromQueue(channel), child.getInputFd(3)).pipe(
            Effect.ensuring(Effect.asVoid(Queue.shutdown(channel))),
            Effect.forkScoped,
          );
          yield* Effect.addFinalizer(() =>
            Queue.end(channel).pipe(
              Effect.andThen(Fiber.await(relay)),
              Effect.timeoutOption('3 seconds'),
              Effect.asVoid,
            ),
          );
          yield* Effect.forkScoped(
            child.exitCode.pipe(Effect.ensuring(Effect.asVoid(Queue.shutdown(channel))), Effect.ignore),
          );
        }
        return child;
      });
      const child = yield* launch.pipe(
        Scope.provide(childScope),
        Effect.onExit((exit) =>
          Exit.isFailure(exit)
            ? Scope.close(childScope, exit).pipe(
                Effect.andThen(fs.remove(pidPath(label), { force: true })),
                Effect.ignore,
              )
            : Effect.void,
        ),
      );
      yield* child.unref;
      const closeHandover = () => {
        Queue.endUnsafe(channel);
      };
      if (credentialChannel) {
        channels.set(label, closeHandover);
      }
      return {
        closeHandover,
        pid: child.pid,
        writeHandover: (bytes: Uint8Array) =>
          credentialChannel
            ? fd3Frame(label, bytes).pipe(
                Effect.flatMap((frame) => Queue.offer(channel, frame)),
                Effect.filterOrFail(
                  (accepted) => accepted,
                  () => processError(`${label} has no open private channel`),
                ),
                Effect.timeoutOrElse({
                  duration: '3 seconds',
                  orElse: () => Effect.fail(processError(`${label} handover timed out`)),
                }),
                Effect.asVoid,
              )
            : Effect.fail(processError(`${label} has no open private channel`)),
      };
    },
    (effect, label) =>
      effect.pipe(
        Effect.scoped,
        Effect.mapError(() => processError(`${label} could not start; log: ${logPath(label)}`)),
      ),
  );

  const waitForExit = Effect.fn('Demo.waitForGroupExit')(function* waitForExit(
    pid: number,
    deadline: number,
  ): Effect.fn.Return<void, StackProcessError> {
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (remaining > 0 && (yield* signalGroup(pid, 0))) {
      yield* Effect.sleep(Math.min(50, remaining));
      yield* waitForExit(pid, deadline);
    }
  });

  const stop = Effect.fn('Demo.stopProcess')(function* stop(label: string) {
    yield* safeLabel(label);
    channels.get(label)?.();
    channels.delete(label);
    const entry = yield* fs.readFileString(pidPath(label)).pipe(
      Effect.asSome,
      Effect.catch((error) => (isNotFound(error.reason) ? Effect.succeedNone : Effect.fail(error))),
    );
    if (Option.isNone(entry)) {
      return yield* Effect.void;
    }
    const text = entry.value.trim();
    const pid = Number(text);
    if (!/^[1-9]\d*$/u.test(text) || !Number.isSafeInteger(pid) || pid <= 1 || pid > 2_147_483_647) {
      return yield* Effect.fail(processError(`Invalid PID file for ${label}`));
    }
    if (yield* signalGroup(pid, 'SIGTERM')) {
      yield* waitForExit(pid, (yield* Clock.currentTimeMillis) + 10_000);
      yield* signalGroup(pid, 'SIGKILL');
    }
    return yield* fs.remove(pidPath(label), { force: true });
  });

  const stopAll = Effect.fn('Demo.stopAllProcesses')(function* stopAll() {
    const entries = yield* fs
      .readDirectory(pidDir)
      .pipe(Effect.catch((error) => (isNotFound(error.reason) ? Effect.succeed([]) : Effect.fail(error))));
    const results = yield* Effect.forEach(
      entries.filter((entry) => entry.endsWith('.pid')),
      (entry) => Effect.result(stop(entry.slice(0, -4))),
      { concurrency: 'unbounded' },
    );
    return yield* results.some(Result.isFailure)
      ? Effect.fail(processError('Some local demo processes could not be stopped'))
      : Effect.void;
  });

  return { captureFd3, run, start, stop, stopAll };
});

export class StackProcesses extends Context.Service<
  StackProcesses,
  Effect.Success<ReturnType<typeof makeStackProcesses>>
>()('Demo.StackProcesses') {
  static readonly layer = (app: string) => Layer.effect(StackProcesses, makeStackProcesses(app));
}
