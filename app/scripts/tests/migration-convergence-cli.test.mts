import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { Command } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { CORE_MIGRATION_MANIFEST } from '../../packages/core-runtime/scripts/migration-equivalence.mts';
import { PARTY_MIGRATION_MANIFESTS } from '../../verticals/party-registry/scripts/migration-equivalence.mts';
import {
  checkOwnerSnapshot,
  migrationConvergenceCommand,
  ownerSnapshotCheckCommand,
} from '../migration-convergence-cli.mts';
import { collectToolingProcess } from './tooling-process-fixture.mts';

it.live(
  'rejects the former progress argument even for a matching symlink basename',
  Effect.fn(
    function* progressMarkers() {
      const fs = yield* FileSystem.FileSystem;
      const target = yield* fs.makeTempDirectoryScoped();
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-core-' });
      yield* fs.remove(directory, { recursive: true });
      yield* fs.symlink(target, directory);
      const command = migrationConvergenceCommand.pipe(Command.withHandler(() => Effect.void));
      const run = Command.runWith(command, { renderErrors: false, version: '1.0.0' });
      yield* Effect.flip(run(['core', '--isolated-core-progress', path.basename(directory)]));
      expect(yield* fs.readDirectory(target)).toEqual([]);
    },
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);

it.live(
  'defaults ordinary migrations to independent mode and preserves explicit release mode',
  Effect.fn(function* migrationModes() {
    const calls: { owner: string; release: boolean }[] = [];
    const command = migrationConvergenceCommand.pipe(
      Command.withHandler((input) =>
        Effect.sync(() => {
          calls.push(input);
        }),
      ),
    );
    const run = Command.runWith(command, { renderErrors: false, version: '1.0.0' });
    for (const owner of ['core', 'party']) {
      yield* run([owner]);
      yield* run([owner, '--release']);
    }
    expect(calls).toEqual([
      { owner: 'core', release: false },
      { owner: 'core', release: true },
      { owner: 'party', release: false },
      { owner: 'party', release: true },
    ]);
  }, Effect.provide(NodeServices.layer)),
);

it.live(
  'classifies native snapshot check exits, platform failures and timeouts without exposing child arguments',
  Effect.fn(function* snapshotOutcomes() {
    const { options } = ownerSnapshotCheckCommand('party', 'contacts');
    const { stderr, stdout } = options;
    expect({ stderr, stdout }).toEqual({ stderr: 'ignore', stdout: 'ignore' });
    const child = (script: string) => ChildProcess.make(process.execPath, ['-e', script], options);
    yield* checkOwnerSnapshot('party', 'contacts', child('process.exit(0)'));
    const completed: number[] = [];
    yield* checkOwnerSnapshot('core', 'core', child('process.exit(0)'), '5 seconds', (stage) => {
      completed.push(stage);
    });
    expect(completed).toEqual([3, 4]);
    for (const [command, timeout, expected, markers] of [
      [child('process.exit(7)'), '5 seconds', 'exited with code 7', [3, 4]],
      [ChildProcess.make(`${process.execPath}.missing-native-snapshot-check`), '5 seconds', 'platform failure', []],
      [child('setInterval(() => {}, 1000)'), '100 millis', 'timed out', [3]],
    ] as const) {
      const observed: number[] = [];
      const error = yield* Effect.flip(
        checkOwnerSnapshot('party', 'contacts', command, timeout, (stage) => {
          observed.push(stage);
        }),
      );
      expect(observed).toEqual(markers);
      expect(error.history).toBe('contacts');
      expect(error.reason).toMatch(
        new RegExp(`^Native snapshot check ${expected} \\(owner=party, elapsed=\\d+ms\\)$`, 'u'),
      );
    }
  }, Effect.provide(NodeServices.layer)),
);

const CHECK_TIMEOUT = '60 seconds';

// Drizzle printed success before a CI timeout. Distinguish a live CLI from a stalled exit wait,
// and keep partial output even when interruption prevents the streams from reaching EOF.
const runSnapshotCheck = Effect.fn(function* runSnapshotCheck(command: ReturnType<typeof ownerSnapshotCheckCommand>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make(command.command, command.args, {
      ...command.options,
      forceKillAfter: '2 seconds',
      stderr: 'pipe',
      stdout: 'pipe',
    }),
  );
  const output = { stderr: '', stdout: '' };
  const capture = (channel: keyof typeof output) =>
    handle[channel].pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          output[channel] += chunk;
        }),
      ),
    );
  const [code] = yield* Effect.all([handle.exitCode, capture('stdout'), capture('stderr')], {
    concurrency: 'unbounded',
  }).pipe(
    Effect.timeoutOrElse({
      duration: CHECK_TIMEOUT,
      orElse: () =>
        Effect.gen(function* timeout() {
          const running = yield* handle.isRunning;
          // Closing this scope terminates the child, escalating to SIGKILL after the grace period.
          return yield* Effect.fail(
            new Error(
              `Drizzle check timed out after ${CHECK_TIMEOUT} (pid=${handle.pid}, running=${running})\nstdout: ${output.stdout}\nstderr: ${output.stderr}`,
            ),
          );
        }),
    }),
  );
  return { code: Number(code), ...output };
}, Effect.scoped);

const sources = [
  { manifest: CORE_MIGRATION_MANIFEST, owner: 'core' },
  ...PARTY_MIGRATION_MANIFESTS.map((manifest) => ({ manifest, owner: 'party' as const })),
] as const;

for (const { manifest, owner } of sources) {
  it.live(
    `checks ${manifest.history} with its installed native Drizzle before any database operation`,
    Effect.fn(
      function* nativeOwnerCheck() {
        const directory = fileURLToPath(
          new URL(
            owner === 'core' ? '../../packages/core-runtime/' : '../../verticals/party-registry/',
            import.meta.url,
          ),
        );
        const command = ownerSnapshotCheckCommand(owner, manifest.folder);
        expect(command.command).toBe(path.join(directory, 'node_modules/.bin/drizzle-kit'));
        expect(command.options.cwd).toBe(directory);
        expect(command.args).toEqual(['check', '--dialect', 'postgresql', '--out', manifest.folder]);
        const result = yield* runSnapshotCheck(command);
        expect(result.code, result.stdout + result.stderr).toBe(0);
      },
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );
}

it.live(
  'still rejects an invalid snapshot through the native owner CLI',
  Effect.fn(
    function* invalidSnapshotControl() {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-invalid-migration-snapshot-' });
      const snapshot = path.join(folder, '20261027000000_invalid');
      yield* fs.makeDirectory(snapshot);
      yield* fs.writeFileString(path.join(snapshot, 'snapshot.json'), 'not valid JSON');
      const result = yield* runSnapshotCheck(ownerSnapshotCheckCommand('core', folder));
      expect(result.code, result.stdout + result.stderr).not.toBe(0);
    },
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);

it.live(
  'runs the native owner check in a reduced artifact without disabling pnpm workspace verification',
  Effect.fn(
    function* reducedWorkspaceControl() {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-migrator-workspace-' });
      const workspace = path.join(folder, 'source');
      const artifact = path.join(folder, 'artifact');
      yield* fs.makeDirectory(workspace);
      yield* fs.writeFileString(path.join(workspace, 'package.json'), '{"name":"migrator-fixture","private":true}');
      yield* fs.writeFileString(
        path.join(workspace, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\nverifyDepsBeforeRun: error\nenableGlobalVirtualStore: false\n',
      );
      // Workspace links only: an offline install of a registry package would depend on ambient metadata caches.
      const packages = {
        runtime: '{"name":"runtime","private":true}',
        shipped: '{"name":"shipped","private":true,"dependencies":{"runtime":"workspace:*"}}',
        unshipped: '{"name":"unshipped","private":true,"dependencies":{"runtime":"workspace:*"}}',
      };
      for (const [name, manifest] of Object.entries(packages)) {
        const directory = path.join(workspace, 'packages', name);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, 'package.json'), manifest);
      }
      const invokePnpm = (args: readonly string[], cwd = workspace) =>
        collectToolingProcess(
          ChildProcess.make('pnpm', args, {
            cwd,
            // pnpm exec disables repeated checks in children; this control starts a new workspace.
            env: { pnpm_config_verify_deps_before_run: 'error' },
            extendEnv: true,
            stderr: 'pipe',
            stdout: 'pipe',
          }),
        ).pipe(Effect.timeout(CHECK_TIMEOUT));
      const installed = yield* invokePnpm(['install', '--offline', '--no-frozen-lockfile', '--ignore-scripts']);
      expect(installed.status, installed.stderr).toBe(0);
      const complete = yield* invokePnpm(['--filter', 'shipped', 'exec', 'node', '--version']);
      expect(complete.status, complete.stderr).toBe(0);
      yield* fs.rename(workspace, artifact);
      yield* fs.remove(path.join(artifact, 'packages/unshipped'), { recursive: true });
      const reduced = yield* invokePnpm(['--filter', 'shipped', 'exec', 'node', '--version'], artifact);
      expect(reduced.status).not.toBe(0);

      const native = ownerSnapshotCheckCommand('core', CORE_MIGRATION_MANIFEST.folder);
      const result = yield* collectToolingProcess(
        ChildProcess.make(native.command, native.args, { cwd: artifact, stderr: 'pipe', stdout: 'pipe' }),
      ).pipe(Effect.timeout(CHECK_TIMEOUT));
      expect(result.status, result.stderr).toBe(0);
    },
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);
