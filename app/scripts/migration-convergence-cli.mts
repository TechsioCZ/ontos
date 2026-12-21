import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Cause, Duration, Effect, Layer, Schema, Stream } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { Argument, Command, Flag } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { CORE_MIGRATION_MANIFEST } from '../packages/core-runtime/scripts/migration-equivalence.mts';
import { PARTY_MIGRATION_MANIFESTS } from '../verticals/party-registry/scripts/migration-equivalence.mts';
import { prepareContactsMigration } from '../verticals/party-registry/scripts/prepare-contacts-migration.mts';
import { preparePartyStructuredNames } from '../verticals/party-registry/scripts/prepare-party-structured-names.mts';
import {
  convergeMigrationHistories,
  loadConvergentMigrationSource,
  migrationDatabaseLayer,
} from './migration-convergence.mts';
import { MigrationEquivalenceError } from './migration-equivalence.mts';
import type { MigrationHistory } from './migration-equivalence.mts';

const OwnerSchema = Schema.Literals(['core', 'party']);

/** The deployed migrator uses the installed owner's CLI, not the build workspace's package discovery. */
export const ownerSnapshotCheckCommand = (owner: typeof OwnerSchema.Type, folder: string) => {
  const directory = fileURLToPath(
    new URL(owner === 'core' ? '../packages/core-runtime/' : '../verticals/party-registry/', import.meta.url),
  );
  return ChildProcess.make(
    path.join(directory, 'node_modules/.bin/drizzle-kit'),
    ['check', '--dialect', 'postgresql', '--out', folder],
    // Keep the checker in the migration group so fixture cancellation reaches both processes.
    { cwd: directory, detached: false, forceKillAfter: '2 seconds', stderr: 'ignore', stdout: 'ignore' },
  );
};

export const checkOwnerSnapshot = Effect.fn('MigrationConvergence.checkOwnerSnapshot')(function* check(
  owner: typeof OwnerSchema.Type,
  history: MigrationHistory,
  command: ChildProcess.StandardCommand,
  timeout: Duration.Input = '60 seconds',
  progress?: CoreProgress,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Mirror spawner.exitCode only for the fixture: observe exit before scoped release, never wait for EOF.
  const checkExit =
    progress === undefined
      ? spawner.exitCode(command)
      : Effect.scoped(
          Effect.gen(function* observeChecker() {
            const handle = yield* spawner.spawn(command);
            progress(3);
            return yield* Effect.raceFirst(
              Effect.tap(handle.exitCode, () => Effect.sync(() => progress(4))),
              Effect.andThen(Stream.runDrain(handle.all), Effect.never),
            );
          }),
        );
  const [elapsed, failure] = yield* checkExit.pipe(
    Effect.timeout(timeout),
    Effect.match({
      onFailure: (error) => (Cause.isTimeoutError(error) ? 'timed out' : 'platform failure'),
      onSuccess: (code) => (code === 0 ? undefined : `exited with code ${code}`),
    }),
    Effect.timed,
  );
  if (failure !== undefined) {
    yield* new MigrationEquivalenceError({
      history,
      reason: `Native snapshot check ${failure} (owner=${owner}, elapsed=${Math.round(Duration.toMillis(elapsed))}ms)`,
    });
  }
});

type CoreProgress = (stage: 1 | 2 | 3 | 4 | 5 | 6) => void;

export const runOwnerMigrationConvergence = Effect.fn('MigrationConvergence.owner')(function* run(
  owner: typeof OwnerSchema.Type,
  release: boolean,
  progress?: CoreProgress,
) {
  // source-validation
  progress?.(1);
  const manifests = owner === 'core' ? [CORE_MIGRATION_MANIFEST] : PARTY_MIGRATION_MANIFESTS;
  const sources = yield* Effect.forEach(manifests, (manifest) => loadConvergentMigrationSource(manifest), {
    concurrency: 1,
  });
  // snapshot-check
  progress?.(2);
  for (const { manifest } of sources) {
    yield* checkOwnerSnapshot(
      owner,
      manifest.history,
      ownerSnapshotCheckCommand(owner, manifest.folder),
      undefined,
      progress,
    );
  }
  // Both Party preparations run inside the same advisory-serialized convergence transaction, before any
  // plan is read or native migration applied.
  const preparePartyOwners = Effect.gen(function* preparePartyOwnersEffect() {
    const client = yield* PgClient.PgClient;
    yield* prepareContactsMigration(client).pipe(
      Effect.mapError(
        () => new MigrationEquivalenceError({ history: 'contacts', reason: 'Contacts journal preparation failed' }),
      ),
    );
    const structuredNames = yield* preparePartyStructuredNames(client).pipe(
      Effect.mapError(
        () =>
          new MigrationEquivalenceError({
            history: 'party',
            reason: 'Party structured names preparation failed',
          }),
      ),
    );
    // Fixed state only; it distinguishes a silent row-level no-op from a real preparation.
    yield* Effect.logInfo(`Party structured names preparation: ${structuredNames}`);
  });
  const prepare = owner === 'core' ? Effect.void : preparePartyOwners;
  // transaction
  progress?.(5);
  yield* convergeMigrationHistories(sources, prepare, release ? 'release' : 'independent');
  // teardown
  progress?.(6);
  return yield* Effect.logInfo('Owner migration histories converged through native Drizzle');
});

export const migrationConvergenceCommand = Command.make('migration-convergence', {
  owner: Argument.Literals('owner', ['core', 'party']),
  release: Flag.Boolean('release').pipe(Flag.withDefault(false)),
});

export const migrationCliProgram = (progress?: CoreProgress) => {
  const cli = migrationConvergenceCommand.pipe(
    Command.withHandler(({ owner, release }) => runOwnerMigrationConvergence(owner, release, progress)),
    Command.provide(({ owner }) => migrationDatabaseLayer(owner).pipe(Layer.provide(Reactivity.layer))),
  );
  return Effect.scoped(
    progress ? Command.runWith(cli, { version: '1.0.0' })(['core']) : Command.run({ version: '1.0.0' })(cli),
  );
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  NodeRuntime.runMain(migrationCliProgram().pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))));
}
