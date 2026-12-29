import { createHash } from 'node:crypto';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { ChildProcess } from 'effect/process';
import { expect, it } from 'effect-rstest';

import { readInstallation } from '../bench/search-foundation/deployment.mts';
import { CapacityTargetError } from '../bench/search-foundation/targets.mts';
import { collectToolingProcess } from './tooling-process-fixture.mts';

const privateToken = 'private-token';
const script = path.resolve(import.meta.dirname, '../bench/search-foundation/app-deployment.sh');
const deploymentSha = 'a'.repeat(40);
const reused = 'b'.repeat(40);
const buildMarker = 'c'.repeat(64);
const pack = `${'a'.repeat(64)}\n${'b'.repeat(64)}\n`;
const releaseDigest = createHash('sha256').update(pack).digest('hex');
const artifact = (sourceRevision: string, marker = buildMarker) => {
  const deliveryUnit = {
    appId: 'commerce-storefront-api',
    build: marker,
    buildMarker: marker,
    packageName: '@app/commerce-storefront-api',
    private: privateToken,
    sourceRevision,
    unitId: 'app/commerce-storefront-api',
  };
  return { deliveryUnit, surfaces: { api: { ...deliveryUnit, surface: 'api' } } };
};

const fixture = Effect.fn(function* fixture() {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const dist = path.join(root, 'verticals/commerce-storefront-api/dist');
  const stamp = path.join(root, '.zerops/state/deployment-sha');
  const release = path.join(root, '.zerops-release-digest');
  const metadata = path.join(dist, 'ultramodern-build.json');
  const entry = path.join(dist, 'zerops-entry.mjs');
  yield* fs.makeDirectory(dist, { recursive: true });
  yield* fs.makeDirectory(path.dirname(stamp), { recursive: true });
  yield* fs.writeFileString(entry, privateToken);
  yield* fs.writeFileString(release, pack);
  yield* fs.writeFileString(metadata, JSON.stringify(artifact(reused)));
  const run = () => collectToolingProcess(ChildProcess.make('sh', [script, root])).pipe(Effect.scoped);
  const reject = Effect.fn(function* expectNoOutput() {
    const { status, stderr, stdout } = yield* run();
    expect(status).not.toBe(0);
    expect(stdout).toBe('');
    expect(stderr).toBe('');
  });
  return { entry, fs, metadata, reject, release, run, stamp };
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('emits only deployment and storefront identity for fresh and reused builds', () =>
    Effect.gen(function* validIdentity() {
      const { fs, metadata, run, stamp } = yield* fixture();
      for (const sourceRevision of [deploymentSha, reused]) {
        yield* fs.writeFileString(stamp, sourceRevision === reused ? `${deploymentSha}\n` : deploymentSha);
        yield* fs.writeFileString(metadata, JSON.stringify(artifact(sourceRevision)));
        const { status, stderr, stdout } = yield* run();
        expect(status).toBe(0);
        expect(stderr).toBe('');
        expect(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(stdout)).toEqual({
          buildMarker,
          deploymentSha,
          releaseDigest,
          sourceRevision,
        });
      }
    }),
  );

  suite.effect('rejects missing, dirty or linked deployment files silently', () =>
    Effect.gen(function* rejectInvalidFiles() {
      const { entry, fs, metadata, reject, release, stamp } = yield* fixture();
      yield* reject();
      for (const value of [
        deploymentSha.toUpperCase(),
        `${deploymentSha}\n\n`,
        `${deploymentSha}\r\n`,
        ` ${deploymentSha}`,
        `${deploymentSha}private-token`,
      ]) {
        yield* fs.writeFileString(stamp, value);
        yield* reject();
      }
      yield* fs.writeFileString(stamp, deploymentSha);
      for (const value of [pack.toUpperCase(), pack.slice(0, 65), pack.trim(), `${pack}extra`, `${pack}\n`]) {
        yield* fs.writeFileString(release, value);
        yield* reject();
      }
      yield* fs.writeFileString(release, pack);
      for (const file of [stamp, metadata, entry, release]) {
        const target = `${file}.private`;
        yield* fs.rename(file, target);
        yield* reject();
        yield* fs.symlink(target, file);
        yield* reject();
        yield* fs.remove(file);
        yield* fs.rename(target, file);
      }
    }),
  );

  suite.effect('rejects malformed or contradictory storefront metadata silently', () =>
    Effect.gen(function* rejectInvalidMetadata() {
      const { fs, metadata, reject, stamp } = yield* fixture();
      yield* fs.writeFileString(stamp, deploymentSha);
      const {
        deliveryUnit,
        surfaces: { api },
      } = artifact(reused);
      const invalid = [
        artifact('workspace'),
        artifact(reused.toUpperCase()),
        artifact(reused, 'private/token'),
        artifact(reused, 'a'.repeat(16)),
        artifact(reused, 'x'.repeat(129)),
        { deliveryUnit },
        { surfaces: { api } },
        { deliveryUnit, surfaces: { api: { ...api, surface: 'web' } } },
      ];
      for (const mismatch of [
        { appId: 'other' },
        { unitId: 'app/other' },
        { packageName: '@app/other' },
        { sourceRevision: deploymentSha },
        { build: 'other', buildMarker: 'other' },
        { build: 'other' },
      ]) {
        invalid.push(
          { deliveryUnit: { ...deliveryUnit, ...mismatch }, surfaces: { api } },
          { deliveryUnit, surfaces: { api: { ...api, ...mismatch } } },
        );
      }
      for (const text of ['{private-token', ...invalid.map((value) => JSON.stringify(value))]) {
        yield* fs.writeFileString(metadata, text);
        yield* reject();
      }
    }),
  );
});

const installation = { buildMarker, deploymentSha, releaseDigest, sourceRevision: reused };
const validOutput = JSON.stringify(installation);
const installationCommand = (stdout: string, status = 0) =>
  ChildProcess.make('sh', [
    '-c',
    `printf '%s\\n' "$1"; echo private-stderr >&2; exit "$2"`,
    'installation',
    stdout,
    String(status),
  ]);

it.layer(NodeServices.layer)((suite) => {
  suite.effect('accepts a pinned deployment that reused an older storefront build', () =>
    Effect.gen(function* readReusedBuild() {
      expect(yield* readInstallation(installationCommand(validOutput), deploymentSha)).toEqual(installation);
    }),
  );

  for (const [label, stdout, expectedSha, status] of [
    ['source revision instead of deployment SHA', validOutput, reused, 0],
    ['failed command with valid output', validOutput, deploymentSha, 1],
    ['invalid JSON', '{private-token', deploymentSha, 0],
    [
      'missing deployment SHA',
      JSON.stringify({ buildMarker, releaseDigest, sourceRevision: reused }),
      deploymentSha,
      0,
    ],
    ['missing source revision', JSON.stringify({ buildMarker, deploymentSha, releaseDigest }), deploymentSha, 0],
    [
      'missing build marker',
      JSON.stringify({ deploymentSha, releaseDigest, sourceRevision: reused }),
      deploymentSha,
      0,
    ],
    [
      'missing release digest',
      JSON.stringify({ buildMarker, deploymentSha, sourceRevision: reused }),
      deploymentSha,
      0,
    ],
    ['invalid digest', JSON.stringify({ ...installation, releaseDigest: 'x'.repeat(64) }), deploymentSha, 0],
    ['unsafe marker', JSON.stringify({ ...installation, buildMarker: 'private/token' }), deploymentSha, 0],
    ['extra private field', JSON.stringify({ ...installation, token: privateToken }), deploymentSha, 0],
  ] as const) {
    suite.effect(`rejects installation with ${label} without exposing command data`, () =>
      Effect.gen(function* rejectInvalidResponse() {
        const error = yield* Effect.flip(readInstallation(installationCommand(stdout, status), expectedSha));
        expect(error).toBeInstanceOf(CapacityTargetError);
        expect(error.reason).not.toContain('private');
      }),
    );
  }
});
