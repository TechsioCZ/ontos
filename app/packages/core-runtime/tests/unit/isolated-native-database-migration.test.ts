import { NodeServices } from '@effect/platform-node';
import { Effect, Fiber, FileSystem, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';

import { runIsolatedCoreMigration } from '../../src/testing/isolated-native-database.ts';

const child = (script: string) => ChildProcess.make(process.execPath, ['-e', script]);

it.layer(NodeServices.layer, { excludeTestServices: true })('isolated Core migration', (suite) => {
  suite.effect(
    'waits for Core migration exit without output backpressure and reports only bounded failure metadata',
    Effect.fn(function* migrationOutcomes() {
      yield* runIsolatedCoreMigration(
        child(`for (const stream of [process.stdout, process.stderr]) stream.write('x'.repeat(1024 * 1024))`),
        '5 seconds',
      );
      for (const [command, timeout, expected, phase] of [
        [child('console.error("private"); process.exitCode = 7'), '5 seconds', 'exited with code 7', 'exit'],
        [ChildProcess.make(`${process.execPath}.missing-migrator`), '5 seconds', 'platform failure', 'spawn'],
        [child('setInterval(() => {}, 1000)'), '200 millis', 'timed out', 'exit'],
      ] as const) {
        const error = yield* Effect.flip(runIsolatedCoreMigration(command, timeout));
        expect(error.reason).toMatch(
          new RegExp(
            `^The isolated Core migration ${expected} \\(phase=${phase}, stage=${phase === 'spawn' ? 'unknown' : 'startup-connect'}, elapsed=\\d+ms\\)$`,
            'u',
          ),
        );
      }
    }),
  );

  suite.effect(
    'reports only the bounded stage at timeout',
    Effect.fn(function* timeoutStage() {
      const stages = [
        'source-validation',
        'snapshot-check-entry',
        'checker-spawned',
        'checker-exited-before-release',
        'transaction',
        'teardown',
      ];
      for (const count of [2, 3, 4, 6]) {
        const command = child(`
          require('node:fs').writeSync(3, Uint8Array.of(1, 2, 3, 4, 5, 6).slice(0, ${count}));
          console.error('private');
          setInterval(() => {}, 1000);
        `);
        const error = yield* Effect.flip(runIsolatedCoreMigration(command, '500 millis'));
        const offsets = stages
          .slice(0, count)
          .map((stage) => `${stage}:\\d{1,6}ms`)
          .join(', ');
        expect(error.reason).toMatch(
          new RegExp(
            `^The isolated Core migration timed out \\(phase=exit, stage=${stages[count - 1]}, best-effort receipt offsets from launch=\\[${offsets}\\], elapsed=\\d+ms\\)$`,
            'u',
          ),
        );
      }
    }),
  );

  suite.effect(
    'progress never overrides the exit verdict',
    Effect.fn(function* badMarkers() {
      for (const write of [
        '',
        'fs.closeSync(3)',
        "fs.writeSync(3, 'private')",
        'fs.writeSync(3, Uint8Array.of(2))',
        'fs.writeSync(3, Uint8Array.of(1, 2, 3, 4))',
      ]) {
        const script = `const fs = require('node:fs'); ${write};`;
        yield* runIsolatedCoreMigration(child(script));
        const error = yield* Effect.flip(runIsolatedCoreMigration(child(`${script} process.exitCode = 7`)));
        expect(error.reason).toContain('exited with code 7 (phase=exit, stage=');
        expect(error.reason).not.toContain('private');
      }
    }),
  );

  suite.effect(
    'interrupting the migration also stops its in-flight native snapshot checker',
    Effect.fn(function* interruptMigration() {
      if (process.platform === 'win32') {
        return;
      }
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const ready = `${directory}/checker.pid`;
      const checker = `
      const fs = require('node:fs');
      const ready = process.argv[1];
      fs.writeFileSync(ready + '.tmp', String(process.pid));
      fs.renameSync(ready + '.tmp', ready);
      setTimeout(() => {}, 15000);
    `;
      const leader = `
      import { NodeServices } from '@effect/platform-node';
      import { Effect } from 'effect';
      import { ChildProcess } from 'effect/process';
      import { ownerSnapshotCheckCommand, checkOwnerSnapshot } from '../../scripts/migration-convergence-cli.mts';
      // Let the leader reap the checker before exiting, even under a container PID 1.
      process.on('SIGTERM', () => {});
      const options = ownerSnapshotCheckCommand('core', 'unused').options;
      const command = ChildProcess.make(process.execPath, ['-e', process.argv[1], process.argv[2]], options);
      await Effect.runPromise(checkOwnerSnapshot('core', 'core', command).pipe(Effect.provide(NodeServices.layer)));
    `;
      const migration = yield* runIsolatedCoreMigration(
        ChildProcess.make(process.execPath, ['--input-type=module', '-e', leader, checker, ready], {
          cwd: new URL('../../', import.meta.url).pathname,
        }),
      ).pipe(Effect.forkScoped);
      yield* fs.watch(directory).pipe(
        Stream.filterEffect(() => fs.exists(ready)),
        Stream.runHead,
      );
      const pid = Number(yield* fs.readFileString(ready));
      expect(pid).toBeGreaterThan(1);
      yield* Fiber.interrupt(migration);
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
    }, Effect.scoped),
  );
});
