import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { StackProcesses, makeStackProcesses } from '../demo/local-stack-processes.mts';

const withStack = <A, E, R>(test: (app: string) => Effect.Effect<A, E, R | StackProcesses>) =>
  Effect.scoped(
    Effect.gen(function* withTempStack() {
      const fs = yield* FileSystem.FileSystem;
      const app = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-processes-' });
      const program = Effect.gen(function* testStack() {
        const stack = yield* StackProcesses;
        yield* Effect.addFinalizer(() => Effect.ignore(stack.stopAll()));
        return yield* test(app);
      });
      return yield* program.pipe(Effect.provideServiceEffect(StackProcesses, makeStackProcesses(app)));
    }),
  );

const waitForReady = Effect.fnUntraced(function* waitForReady(app: string, label: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ready = yield* fs
    .exists(path.join(app, label))
    .pipe(Effect.delay('20 millis'), Effect.repeat({ times: 100, until: Boolean }));
  expect(ready).toBe(true);
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect('captures fd3 only on success and runs a separate step', () =>
    withStack(
      Effect.fnUntraced(function* testCapture() {
        const stack = yield* StackProcesses;
        const args = [
          '-e',
          `
      require('node:fs').writeSync(3, 'private-record\\n');
      if (process.env.DEMO_TEST_MARKER !== 'ordinary stdout' || require('node:path').basename(process.cwd()) !== '.scratch') process.exit(2);
      process.exitCode = Number(process.argv[1]);
    `,
        ];
        const options = { cwd: '.scratch', env: { DEMO_TEST_MARKER: 'ordinary stdout' } };
        expect(yield* stack.captureFd3('issue', process.execPath, [...args, '0'], options)).toBe('private-record\n');
        const failure = yield* Effect.flip(stack.captureFd3('fail', process.execPath, [...args, '7'], options));
        expect(Predicate.isTagged(failure, 'StackProcessError')).toBe(true);
        yield* stack.run('step', process.execPath, ['-e', 'process.exitCode = 0']);
      }),
    ),
  );

  suite.effect('delivers both handovers privately and stops registered groups by name or together', () =>
    withStack(
      Effect.fnUntraced(function* testGroups(app) {
        const stack = yield* StackProcesses;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const caller = yield* stack.start(
          'caller',
          process.execPath,
          [
            '-e',
            `
      const { Socket } = require('node:net');
      const channel = new Socket({ fd: 3, readable: true, writable: false });
      channel.setEncoding('utf-8');
      let received = '';
      channel.on('data', (chunk) => { received += chunk; });
      channel.on('end', () => {
        if (received === 'first-private\\nsecond-private\\n') require('node:fs').writeFileSync('caller', '');
      });
      setInterval(() => {}, 1000);
    `,
          ],
          { credentialChannel: true },
        );
        const other = yield* stack.start('other', process.execPath, [
          '-e',
          `
      const { spawn } = require('node:child_process');
      const leaf = spawn(process.execPath, ['-e', "require('node:fs').writeFileSync('other', ''); setInterval(() => {}, 1000)"], {
        stdio: 'inherit',
      });
      process.on('SIGTERM', () => {});
      leaf.once('exit', () => process.exit());
    `,
        ]);
        const pidDir = path.join(app, '.scratch/demo-pids');
        expect(yield* fs.readFileString(path.join(pidDir, 'caller.pid'))).toBe(`${caller.pid}\n`);
        yield* caller.writeHandover(Buffer.from('first-private'));
        yield* caller.writeHandover(Buffer.from('second-private\n'));
        caller.closeHandover();
        const failure = yield* Effect.flip(caller.writeHandover(Buffer.from('late')));
        expect(Predicate.isTagged(failure, 'StackProcessError')).toBe(true);
        yield* waitForReady(app, 'caller');
        yield* waitForReady(app, 'other');
        yield* stack.stop('caller');
        expect(() => process.kill(-Number(caller.pid), 0)).toThrow();
        expect(process.kill(-Number(other.pid), 0)).toBe(true);
        yield* stack.stopAll();
        expect(() => process.kill(-Number(other.pid), 0)).toThrow();
        const failedStart = yield* Effect.flip(stack.start('missing', path.join(app, 'missing-executable'), []));
        expect(Predicate.isTagged(failedStart, 'StackProcessError')).toBe(true);
        expect(yield* fs.readDirectory(pidDir)).toEqual([]);
      }),
    ),
  );

  suite.effect('leaves a detached server running when the startup layer closes', () =>
    withStack(
      Effect.fnUntraced(function* testLayerClose(app) {
        const shutdown = yield* StackProcesses;
        const launch = Effect.gen(function* launch() {
          const startup = yield* StackProcesses;
          return yield* startup.start(
            'detached',
            process.execPath,
            [
              '-e',
              `
        const { Socket } = require('node:net');
        const channel = new Socket({ fd: 3, readable: true, writable: false });
        channel.resume();
        channel.on('end', () => require('node:fs').writeFileSync('detached', ''));
        setInterval(() => {}, 1000);
      `,
            ],
            { credentialChannel: true },
          );
        });
        const handle = yield* launch.pipe(
          Effect.provideServiceEffect(StackProcesses, makeStackProcesses(app)),
          Effect.scoped,
        );
        yield* waitForReady(app, 'detached');
        expect(process.kill(-Number(handle.pid), 0)).toBe(true);
        yield* shutdown.stop('detached');
        expect(() => process.kill(-Number(handle.pid), 0)).toThrow();
      }),
    ),
  );
});
