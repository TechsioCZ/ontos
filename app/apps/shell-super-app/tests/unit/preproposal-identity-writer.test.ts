import { NodeServices } from '@effect/platform-node';
import { Effect, Option, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { expect, it } from 'effect-rstest';

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  for (const brokenDescriptor of [false, true]) {
    suite.effect(
      `the actual fixture writer flushes STOPPED and propagates output errors (broken fd=${brokenDescriptor})`,
      () =>
        Effect.gen(function* actualFixtureWriter() {
          const source = String.raw`
        import { createReadStream, closeSync } from 'node:fs';
        import { fixtureOutput } from './tests/support/preproposal-output.mts';
        import { NodeRuntime, NodeServices, NodeStream, NodeSink } from '@effect/platform-node';
        import { Effect, Stream } from 'effect';
        let output;
        NodeRuntime.runMain(Effect.scoped(Effect.gen(function* writerProtocol() {
          output = yield* fixtureOutput;
          ${brokenDescriptor ? 'closeSync(5);' : ''}
          const send = frame => Stream.make(JSON.stringify(frame) + '\n').pipe(
            Stream.run(NodeSink.fromWritable({ endOnDone: false, evaluate: () => output, onError: error => error })),
          );
          yield* send({ operation: 'STARTED', pid: process.pid });
          ${brokenDescriptor ? 'return;' : ''}
          yield* NodeStream.fromReadable({
            evaluate: () => createReadStream('', { autoClose: false, fd: 4 }), onError: error => error,
          }).pipe(
            Stream.decodeText(), Stream.splitLines, Stream.map(line => JSON.parse(line)),
            Stream.takeUntil(command => command.operation === 'STOP'),
            Stream.runForEach(() => send({ operation: 'STOPPED' })),
          );
        })).pipe(
          Effect.provide(NodeServices.layer),
          Effect.tapCause(() => Effect.sync(() => {
            process.stdout.write(JSON.stringify({ writeFailed: output?.errored instanceof Error }) + '\n');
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
              const [exitCode, frames, stderr, stdout] = yield* Effect.all(
                [
                  child.exitCode,
                  child.getOutputFd(5).pipe(Stream.decodeText(), Stream.splitLines, Stream.runCollect),
                  child.stderr.pipe(Stream.decodeText(), Stream.mkString),
                  child.stdout.pipe(Stream.decodeText(), Stream.mkString),
                ],
                { concurrency: 'unbounded' },
              );
              return { exitCode, frames, stderr, stdout };
            }),
          );
          const stillRunning = yield* Effect.try(() => process.kill(pid, 0)).pipe(Effect.option);
          expect(Option.isNone(stillRunning)).toBe(true);
          expect(result.stderr).toHaveLength(0);
          if (brokenDescriptor) {
            expect(result.exitCode).not.toBe(0);
            expect(result.frames).toHaveLength(0);
            expect(JSON.parse(result.stdout)).toEqual({ writeFailed: true });
          } else {
            expect(Array.from(result.frames, (line) => JSON.parse(line))).toEqual([
              { operation: 'STARTED', pid },
              { operation: 'STOPPED' },
            ]);
            expect(result.exitCode).toBe(0);
            expect(result.stdout).toHaveLength(0);
          }
        }),
      // A real Node child cold-loads Effect and the platform package, which exceeds the unit default on a loaded runner.
      30_000,
    );
  }
});
