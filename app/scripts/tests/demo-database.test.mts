import { NodeFileSystem } from '@effect/platform-node';
import { ConfigProvider, DateTime, Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeApplicationCompositionSnapshotFixture } from '../../packages/core-runtime/src/testing/module-contract.ts';
import { migrateDemo, publishDemo } from '../demo-database.mts';

const runtime = 'postgresql://ontos_runtime:runtime-test@127.0.0.1:5432/demo';
const operatorConfig = (directory: string, admin: string) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      DATABASE_ADMIN_URL: admin,
      DATABASE_URL: runtime,
      ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY: directory,
    }),
  );

it.effect('refuses the runtime identity as administrator before launching any migration scripts', () =>
  Effect.gen(function* rejectRuntimeAdmin() {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const failure = yield* migrateDemo().pipe(Effect.provide(operatorConfig(directory, runtime)), Effect.flip);
    expect(failure).toMatchObject({ reason: 'Administrative and runtime database identities are invalid' });
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect('an expired renewal is rejected before acquiring a publication lock or retaining evidence', () =>
  Effect.gen(function* rejectExpiredRenewal() {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const snapshot = yield* makeApplicationCompositionSnapshotFixture();
    const failure = yield* publishDemo({ ...snapshot, validUntil: yield* DateTime.now }).pipe(
      Effect.provide(operatorConfig(directory, 'postgresql://ontos_admin:admin-test@127.0.0.1:5432/demo')),
      Effect.flip,
    );
    expect(failure).toMatchObject({ reason: 'The complete Application Composition snapshot is invalid or expired' });
    expect(yield* fs.readDirectory(directory)).toEqual([]);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);
