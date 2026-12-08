import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import { StackProcesses } from '../demo/local-stack-processes.mts';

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
      return yield* program.pipe(Effect.provide(StackProcesses.layer(app)));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const log = Effect.fn('Test.stackLog')(function* log(app: string, label: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(app, '.scratch/demo-logs', `${label}.log`));
});

const waitForLog = (app: string, label: string) =>
  log(app, label).pipe(
    Effect.orElseSucceed(() => ''),
    Effect.delay('20 millis'),
    Effect.repeat({ times: 100, until: (output) => output !== '' }),
  );

it.live('separates fd3 from logs and rejects a failed capture without exposing credentials', () =>
  withStack(
    Effect.fnUntraced(function* testCapture(app) {
      const stack = yield* StackProcesses;
      const args = [
        '-e',
        `
      require('node:fs').writeSync(3, 'private-record\\n');
      console.log(process.env.DEMO_TEST_MARKER);
      console.error(require('node:path').basename(process.cwd()));
      process.exitCode = Number(process.argv[1]);
    `,
      ];
      const options = { cwd: '.scratch', env: { DEMO_TEST_MARKER: 'ordinary stdout' } };
      expect(yield* stack.captureFd3('issue', process.execPath, [...args, '0'], options)).toBe('private-record\n');
      const privateRecord = 'private-record';
      const output = yield* log(app, 'issue');
      expect(output).toContain('ordinary stdout');
      expect(output).toContain('.scratch');
      expect(output).not.toContain(privateRecord);
      const failure = yield* Effect.flip(stack.captureFd3('fail', process.execPath, [...args, '7'], options));
      expect(failure.message).toMatch('fail failed; log:');
      expect(yield* log(app, 'fail')).not.toContain(privateRecord);
      yield* stack.run('step', process.execPath, ['-e', "console.log('completed')"]);
      expect(yield* log(app, 'step')).toBe('completed\n');
    }),
  ),
);

it.live('delivers both handovers privately and stops registered groups by name or together', () =>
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
        if (received === 'first-private\\nsecond-private\\n') console.log('both received');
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
      const leaf = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], {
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
      expect(failure.message).toMatch('no open private channel');
      expect(yield* waitForLog(app, 'caller')).toBe('both received\n');
      expect(yield* waitForLog(app, 'other')).toBe('ready\n');
      yield* stack.stop('caller');
      expect(() => process.kill(-Number(caller.pid), 0)).toThrow();
      expect(process.kill(-Number(other.pid), 0)).toBe(true);
      yield* stack.stopAll();
      expect(() => process.kill(-Number(other.pid), 0)).toThrow();
      const failedStart = yield* Effect.flip(stack.start('missing', path.join(app, 'missing-executable'), []));
      expect(failedStart.message).toMatch('could not start');
      expect(yield* fs.readDirectory(pidDir)).toEqual([]);
    }),
  ),
);

it.live('leaves a detached server running when the startup layer closes', () =>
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
        channel.on('end', () => console.log('channel closed'));
        setInterval(() => {}, 1000);
      `,
          ],
          { credentialChannel: true },
        );
      });
      const handle = yield* launch.pipe(Effect.provide(StackProcesses.layer(app)));
      expect(yield* waitForLog(app, 'detached')).toBe('channel closed\n');
      expect(process.kill(-Number(handle.pid), 0)).toBe(true);
      yield* shutdown.stop('detached');
      expect(() => process.kill(-Number(handle.pid), 0)).toThrow();
    }),
  ),
);
