import { NodeServices } from '@effect/platform-node';
import { Effect, Option, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { expect, it } from 'effect-rstest';

for (const brokenDescriptor of [false, true]) {
  it.live(
    `the actual fixture writer flushes STOPPED and propagates output errors (broken fd=${brokenDescriptor})`,
    () =>
      Effect.gen(function* actualFixtureWriter() {
        const source = String.raw`
        import { createReadStream, closeSync } from 'node:fs';
        import { fixtureOutput } from './tests/support/preproposal-output.mts';
        import { NodeRuntime, NodeServices, NodeStream, NodeSink } from '@effect/platform-node';
        import { Cause, Effect, Stream } from 'effect';
        NodeRuntime.runMain(Effect.scoped(Effect.gen(function* writerProtocol() {
          const output = yield* fixtureOutput;
          ${brokenDescriptor ? 'closeSync(5);' : ''}
          const send = frame => Stream.make(JSON.stringify(frame) + '\n').pipe(
            Stream.run(NodeSink.fromWritable({ endOnDone: false, evaluate: () => output, onError: error => error })),
          );
          yield* send({ operation: 'STARTED', pid: process.pid });
          yield* NodeStream.fromReadable({
            evaluate: () => createReadStream('', { autoClose: false, fd: 4 }), onError: error => error,
          }).pipe(
            Stream.decodeText(), Stream.splitLines, Stream.map(line => JSON.parse(line)),
            Stream.takeUntil(command => command.operation === 'STOP'),
            Stream.runForEach(() => send({ operation: 'STOPPED' })),
          );
        })).pipe(
          Effect.provide(NodeServices.layer),
          Effect.tapCause(cause => Effect.sync(() => {
            const error = Cause.squash(cause);
            process.stderr.write(JSON.stringify({ code: error?.code }) + '\n');
          })),
        ), { disableErrorReporting: true });
      `;
        let pid = 0;
        const result = yield* Effect.scoped(
          Effect.gen(function* ownedWriterChild() {
            const child = yield* ChildProcess.make(process.execPath, ['--input-type=module', '-e', source], {
              additionalFds: {
                fd4: { stream: Stream.make(new TextEncoder().encode('{"operation":"STOP"}\n')), type: 'input' },
                fd5: { type: 'output' },
              },
              cwd: new URL('../../', import.meta.url).pathname,
              stderr: 'pipe',
              stdout: 'pipe',
            });
            ({ pid } = child);
            const [exitCode, frames, stderr] = yield* Effect.all(
              [
                child.exitCode,
                child.getOutputFd(5).pipe(Stream.decodeText(), Stream.splitLines, Stream.runCollect),
                child.stderr.pipe(Stream.decodeText(), Stream.mkString),
                Stream.runDrain(child.stdout),
              ],
              { concurrency: 'unbounded' },
            );
            return { exitCode, frames, stderr };
          }),
        );
        const stillRunning = yield* Effect.try(() => process.kill(pid, 0)).pipe(Effect.option);
        expect(Option.isNone(stillRunning)).toBe(true);
        if (brokenDescriptor) {
          expect(result.exitCode).not.toBe(0);
          expect(JSON.parse(result.stderr)).toEqual({ code: 'EBADF' });
        } else {
          expect(Array.from(result.frames, (line) => JSON.parse(line))).toEqual([
            { operation: 'STARTED', pid },
            { operation: 'STOPPED' },
          ]);
          expect(result.exitCode).toBe(0);
          expect(result.stderr).toHaveLength(0);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    // A real Node child cold-loads Effect and the platform package, which exceeds the unit default on a loaded runner.
    30_000,
  );
}
