import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Effect, Exit, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  matchesCoreSnapshotReceipt,
  requireOwnedLocalCoreFixture,
  writeCoreSnapshotReceipt,
} from '../core-fixture-snapshot-proof.mts';

const fixtureInput = 'fixture input';
const makeInputs = Effect.fn('Test.makeSnapshotInputs')(function* makeSnapshotInputsEffect() {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const temp = yield* fs.makeTempDirectoryScoped();
  const receiptDir = yield* fs.makeTempDirectoryScoped({ directory: temp, prefix: 'ontos-core-snapshot.' });
  const receipt = path.join(receiptDir, 'receipt.json');
  const files = [
    '.mise.toml',
    'pnpm-lock.yaml',
    'scripts/core-fixture-snapshot-proof.mts',
    'scripts/migration-convergence-cli.mts',
    'packages/core-runtime/drizzle/20260101/snapshot.json',
    'scripts/application-migration-pending.mts',
    'packages/core-runtime/node_modules/drizzle-kit/cli.js',
  ];
  for (const file of files) {
    yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
    yield* fs.writeFileString(path.join(root, file), fixtureInput);
  }
  const settings = {
    GITHUB_JOB: 'owner-integration',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_RUN_ID: '123',
    GITHUB_SHA: 'a'.repeat(40),
    ONTOS_NATIVE_CORE_SNAPSHOT_RECEIPT: receipt,
    RUNNER_TEMP: temp,
  };
  return { receipt, root, settings };
});

const covered = (root: string, settings: Readonly<Record<string, string>>) =>
  matchesCoreSnapshotReceipt(root).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings)),
    Effect.orElseSucceed(() => false),
  );

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'uses a successful check only for identical checkout, job, attempt and revision',
    Effect.fn(function* proofIdentity() {
      const { receipt, root, settings } = yield* makeInputs();
      const fs = yield* FileSystem.FileSystem;
      expect(yield* covered(root, settings)).toBe(false);
      let nativeChecks = 0;
      yield* writeCoreSnapshotReceipt(
        root,
        Effect.sync(() => {
          nativeChecks += 1;
        }),
      ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings)));
      expect(nativeChecks).toBe(1);
      expect(yield* covered(root, settings)).toBe(true);
      for (const changed of [
        { GITHUB_JOB: 'another-lane' },
        { GITHUB_RUN_ATTEMPT: '2' },
        { GITHUB_RUN_ID: '456' },
        { GITHUB_SHA: 'b'.repeat(40) },
        { ONTOS_NATIVE_CORE_SNAPSHOT_RECEIPT: path.join(root, 'outside-runner.json') },
      ]) {
        expect(yield* covered(root, { ...settings, ...changed })).toBe(false);
      }
      const original = yield* fs.readFileString(receipt);
      const anotherJobDir = yield* fs.makeTempDirectoryScoped({
        directory: settings.RUNNER_TEMP,
        prefix: 'ontos-core-snapshot.',
      });
      const copiedReceipt = path.join(anotherJobDir, 'receipt.json');
      yield* fs.writeFileString(copiedReceipt, original, { mode: 0o600 });
      expect(yield* covered(root, { ...settings, ONTOS_NATIVE_CORE_SNAPSHOT_RECEIPT: copiedReceipt })).toBe(false);
      yield* fs.writeFileString(receipt, original.replace(/"fingerprint":"[a-f0-9]+"/u, '"fingerprint":"bad"'));
      expect(yield* covered(root, settings)).toBe(false);
      yield* fs.writeFileString(receipt, original);
      const snapshot = path.join(root, 'packages/core-runtime/drizzle/20260101/snapshot.json');
      yield* fs.writeFileString(snapshot, 'changed snapshot');
      expect(yield* covered(root, settings)).toBe(false);
      yield* fs.writeFileString(snapshot, fixtureInput);
      const sdkCheck = path.join(root, 'scripts/application-migration-pending.mts');
      yield* fs.writeFileString(sdkCheck, 'changed SDK call');
      expect(yield* covered(root, settings)).toBe(false);
      yield* fs.writeFileString(sdkCheck, fixtureInput);
      const kit = path.join(root, 'packages/core-runtime/node_modules/drizzle-kit/cli.js');
      yield* fs.writeFileString(kit, 'changed checker');
      expect(yield* covered(root, settings)).toBe(false);
      expect(nativeChecks).toBe(1);
    }),
  );

  suite.effect(
    'failed validation and checkout mutation during validation produce no success receipt',
    Effect.fn(function* failedProof() {
      const { receipt, root, settings } = yield* makeInputs();
      const fs = yield* FileSystem.FileSystem;
      const failed = yield* writeCoreSnapshotReceipt(root, Effect.fail('native validation failed')).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings)),
        Effect.exit,
      );
      expect(Exit.isFailure(failed)).toBe(true);
      expect(yield* fs.exists(receipt)).toBe(false);
      const mutating = yield* writeCoreSnapshotReceipt(
        root,
        fs.writeFileString(path.join(root, 'pnpm-lock.yaml'), 'changed during native validation'),
      ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings)), Effect.exit);
      expect(Exit.isFailure(mutating)).toBe(true);
      expect(yield* fs.exists(receipt)).toBe(false);
      expect(yield* covered(root, settings)).toBe(false);
    }),
  );
});

const check = (admin: string, runtime: string) =>
  requireOwnedLocalCoreFixture.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ DATABASE_ADMIN_URL: admin, DATABASE_URL: runtime }),
    ),
    Effect.exit,
  );

it.live(
  'permits only the same owned empty database on loopback on the fixture CLI',
  Effect.fn(function* fixtureLimit() {
    const owner = `ontos_test_party_gateway_${'a'.repeat(32)}`;
    const local = `postgresql://runtime@127.0.0.1:5433/${owner}`;
    expect(Exit.isSuccess(yield* check(local, local))).toBe(true);
    expect(Exit.isFailure(yield* check(local, local.replace(':5433', ':5434')))).toBe(true);
    expect(Exit.isFailure(yield* check(local, 'postgres://runtime@127.0.0.1:5433/ontos'))).toBe(true);
    expect(Exit.isFailure(yield* check(local.replace('127.0.0.1', 'shared.example.invalid'), local))).toBe(true);
    expect(Exit.isFailure(yield* check('not-a-url', local))).toBe(true);
  }),
);
