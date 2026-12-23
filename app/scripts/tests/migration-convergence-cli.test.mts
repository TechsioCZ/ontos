import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';

import { CORE_MIGRATION_MANIFEST } from '../../packages/core-runtime/scripts/migration-equivalence.mts';
import { PARTY_MIGRATION_MANIFESTS } from '../../verticals/party-registry/scripts/migration-equivalence.mts';
import { checkOwnerSnapshot } from '../migration-convergence-cli.mts';

// These are independent CLI controls, not the migration implementation. Wait for the OS exit
// status and both output streams together; success text alone must never pass a stalled check.
const runControl = (command: string, args: readonly string[], cwd: string) => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf-8',
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  const detail = `${command}: ${result.error?.message ?? result.signal ?? 'exited'}\n${result.stdout}\n${result.stderr}`;
  expect(result.error, detail).toBeUndefined();
  expect(result.signal, detail).toBeNull();
  expect(result.status, detail).not.toBeNull();
  return { detail, status: result.status };
};

const runSnapshotCheck = (owner: 'core' | 'party', folder: string, cwd?: string) => {
  const directory = fileURLToPath(
    new URL(owner === 'core' ? '../../packages/core-runtime/' : '../../verticals/party-registry/', import.meta.url),
  );
  return runControl(
    path.join(directory, 'node_modules/.bin/drizzle-kit'),
    ['check', '--dialect', 'postgresql', '--out', folder],
    cwd ?? directory,
  );
};

const sources = [
  { manifest: CORE_MIGRATION_MANIFEST, owner: 'core' },
  ...PARTY_MIGRATION_MANIFESTS.map((manifest) => ({ manifest, owner: 'party' as const })),
] as const;

for (const { manifest, owner } of sources) {
  it.live(
    `checks ${manifest.history} in process and through the installed Drizzle CLI without a database`,
    Effect.fn(
      function* nativeOwnerCheck() {
        yield* checkOwnerSnapshot(owner, manifest);
        const result = runSnapshotCheck(owner, manifest.folder);
        expect(result.status, result.detail).toBe(0);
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
      const refused = yield* Effect.flip(checkOwnerSnapshot('core', { ...CORE_MIGRATION_MANIFEST, folder }));
      expect(refused.history).toBe('core');
      expect(refused.reason).toContain('drizzle-kit check');
      const result = runSnapshotCheck('core', folder);
      expect(result.status, result.detail).not.toBe(0);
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
      // pnpm exec disables nested checks. Restore them in this separate, offline workspace.
      const invokePnpm = (args: readonly string[], cwd = workspace) =>
        runControl('env', ['pnpm_config_verify_deps_before_run=error', 'pnpm', ...args], cwd);
      const installed = invokePnpm(['install', '--offline', '--no-frozen-lockfile', '--ignore-scripts']);
      expect(installed.status, installed.detail).toBe(0);
      const complete = invokePnpm(['--filter', 'shipped', 'exec', 'node', '--version']);
      expect(complete.status, complete.detail).toBe(0);
      yield* fs.rename(workspace, artifact);
      yield* fs.remove(path.join(artifact, 'packages/unshipped'), { recursive: true });
      const reduced = invokePnpm(['--filter', 'shipped', 'exec', 'node', '--version'], artifact);
      expect(reduced.status, reduced.detail).not.toBe(0);

      const result = runSnapshotCheck('core', CORE_MIGRATION_MANIFEST.folder, artifact);
      expect(result.status, result.detail).toBe(0);
    },
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);
