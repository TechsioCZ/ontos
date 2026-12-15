import { NodeFileSystem } from '@effect/platform-node';
import { ConfigProvider, DateTime, Effect, FileSystem, Path, Predicate } from 'effect';
import { systemError } from 'effect/PlatformError';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { expect, it } from 'effect-rstest';

import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { makeApplicationCompositionSnapshotFixture } from '../../packages/core-runtime/src/testing/module-contract.ts';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { migrateDemo, publishDemo, runDemoMigration } from '../demo-database.mts';
import { legacyCompletionPublicationFixture } from './support/legacy-completion-publication.mts';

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

const OWNER_VERIFY = 'OWNER VERIFY';
const VERIFY_ONLY = 'verify-only';
const BOOTSTRAP = 'db:bootstrap-spicedb';
const MIGRATE = 'db:migrate';
const VERIFY = 'db:verify';

const simulate = (
  phase: 'active' | 'sealed' | 'migrated' | undefined,
  mode: Parameters<typeof runDemoMigration>[0],
  fail?: string,
) => {
  const events: string[] = [];
  const legacy = legacyCompletionPublicationFixture(events);
  const revision = '1'.repeat(64);
  const database = makeTestDatabase((sql, params) =>
    Effect.sync(() => {
      const ownerRows = legacy.sqlResponse(sql, params);
      if (ownerRows !== null) {
        return ownerRows;
      }
      if (sql.includes('pg_advisory_lock(')) {
        events.push('lock');
      }
      if (sql.includes('pg_advisory_unlock(')) {
        events.push('unlock');
        return [{ unlocked: true }];
      }
      if (sql.includes('as initialized')) {
        return [{ initialized: true }];
      }
      if (sql.includes('as isolation')) {
        return [{ isolation: 'read committed' }];
      }
      if (sql.includes('as blocked')) {
        return [{ blocked: false }];
      }
      if (sql.includes('from "core"."application_composition_authority"')) {
        const row = sql.startsWith('select "revision" from')
          ? { revision }
          : { phase, revision, validUntil: new Date(0) };
        return phase === undefined ? [] : [row];
      }
      if (sql.startsWith('update "core"."application_composition_authority"')) {
        expect(params).toEqual(['migrated', 'active', revision, 'sealed']);
        events.push('migrated');
        return [{ revision }];
      }
      return [];
    }),
  );
  return Effect.gen(function* executeMigration() {
    const executor = yield* database;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const migration = runDemoMigration(mode).pipe(
      Effect.provideService(CoreDatabase, { executor }),
      Effect.provideService(Path.Path, {
        ...path,
        fromFileUrl: (url) => path.fromFileUrl(new URL('demo%20%231/', url)),
      }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
        ...spawner,
        exitCode: (command) => {
          if (!ChildProcess.isStandardCommand(command) || !Predicate.isString(command.args[0])) {
            return Effect.die('Expected a database script');
          }
          expect(command.command).toBe('pnpm');
          expect(command.options.cwd).toBe(`${process.cwd()}/demo #1/`);
          events.push(command.args[0]);
          if (fail === 'spawn') {
            return Effect.fail(systemError({ _tag: 'NotFound', method: 'spawn', module: 'ChildProcessSpawner' }));
          }
          return Effect.succeed(ChildProcessSpawner.ExitCode(command.args[0] === fail ? 17 : 0));
        },
      }),
    );
    if (fail === undefined) {
      yield* migration;
    } else {
      const reason = fail === 'spawn' ? `${BOOTSTRAP} could not run` : `${fail} exited with code 17`;
      expect(yield* Effect.flip(migration)).toMatchObject({ reason });
    }
    return events.filter((event) => !event.startsWith('OWNER ') || event === OWNER_VERIFY);
  }).pipe(Effect.provide(legacy.layer));
};

it.effect('verifies without sealing an unchanged, unpublished or already migrated release', () =>
  Effect.gen(function* verifyWithoutDrain() {
    for (const phase of ['active', undefined, 'migrated'] as const) {
      expect(yield* simulate(phase, VERIFY_ONLY)).toEqual([VERIFY]);
    }
    expect(yield* simulate('sealed', 'none')).toEqual([VERIFY]);
  }),
);

it.effect('rechecks owners and verifies committed SQL under the lock before completing a sealed retry', () =>
  Effect.gen(function* recoverSeal() {
    expect(yield* simulate('sealed', VERIFY_ONLY)).toEqual(['lock', OWNER_VERIFY, VERIFY, 'migrated', 'unlock']);
  }),
);

it.effect('a command failure stops the sequence and never completes the seal', () =>
  Effect.gen(function* failMigration() {
    for (const [mode, script, expected] of [
      ['migrate', BOOTSTRAP, [BOOTSTRAP]],
      ['migrate', MIGRATE, [BOOTSTRAP, 'lock', OWNER_VERIFY, MIGRATE, 'unlock']],
      ['migrate', VERIFY, [BOOTSTRAP, 'lock', OWNER_VERIFY, MIGRATE, VERIFY, 'unlock']],
      [VERIFY_ONLY, VERIFY, ['lock', OWNER_VERIFY, VERIFY, 'unlock']],
    ] as const) {
      expect(yield* simulate('sealed', mode, script)).toEqual(expected);
    }
    expect(yield* simulate('active', 'migrate', 'spawn')).toEqual([BOOTSTRAP]);
  }),
);
