import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Config, Console, Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { Argument, Command } from 'effect/cli';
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
import type { MigrationTransactionPhase } from './migration-convergence.mts';
import { MigrationEquivalenceError } from './migration-equivalence.mts';

const OwnerSchema = Schema.Literals(['core', 'party']);
const nativeFixturePhases = Config.Boolean('ONTOS_TEST_CORE_MIGRATION_PHASES').pipe(Config.withDefault(false));

const nativeFixturePhase = (
  enabled: boolean,
  phase: MigrationTransactionPhase | 'connect-postgres' | 'read-history' | 'check-snapshots' | 'converge' | 'drain',
) => (enabled ? Console.log(`[ontos-native-core-phase] ${phase}`) : Effect.void);

/** The deployed migrator uses the installed owner's CLI, not the build workspace's package discovery. */
export const ownerSnapshotCheckCommand = (owner: typeof OwnerSchema.Type, folder: string) => {
  const directory = fileURLToPath(
    new URL(owner === 'core' ? '../packages/core-runtime/' : '../verticals/party-registry/', import.meta.url),
  );
  return ChildProcess.make(
    path.join(directory, 'node_modules/.bin/drizzle-kit'),
    ['check', '--dialect', 'postgresql', '--out', folder],
    { cwd: directory, stderr: 'inherit', stdout: 'inherit' },
  );
};

export const runOwnerMigrationConvergence = Effect.fn('MigrationConvergence.owner')(function* run(
  owner: typeof OwnerSchema.Type,
) {
  const trace = owner === 'core' && (yield* nativeFixturePhases);
  yield* nativeFixturePhase(trace, 'read-history');
  const manifests = owner === 'core' ? [CORE_MIGRATION_MANIFEST] : PARTY_MIGRATION_MANIFESTS;
  const sources = yield* Effect.forEach(manifests, (manifest) => loadConvergentMigrationSource(manifest), {
    concurrency: 1,
  });
  yield* nativeFixturePhase(trace, 'check-snapshots');
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  for (const { manifest } of sources) {
    const code = yield* spawner.exitCode(ownerSnapshotCheckCommand(owner, manifest.folder)).pipe(
      Effect.timeout('60 seconds'),
      Effect.mapError(
        () =>
          new MigrationEquivalenceError({
            history: manifest.history,
            reason: 'Native snapshot check failed or timed out',
          }),
      ),
    );
    if (code !== 0) {
      return yield* new MigrationEquivalenceError({
        history: manifest.history,
        reason: 'Native snapshot history is not converged',
      });
    }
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
  yield* nativeFixturePhase(trace, 'converge');
  yield* convergeMigrationHistories(sources, prepare, trace ? (phase) => nativeFixturePhase(trace, phase) : undefined);
  yield* nativeFixturePhase(trace, 'drain');
  return yield* Effect.logInfo('Owner migration histories converged through native Drizzle');
});

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cli = Command.make(
    'migration-convergence',
    { owner: Argument.Literals('owner', ['core', 'party']) },
    ({ owner }) => runOwnerMigrationConvergence(owner),
  ).pipe(
    Command.provide(({ owner }) => {
      const database = migrationDatabaseLayer(owner).pipe(Layer.provide(Reactivity.layer));
      return owner === 'party'
        ? database
        : Layer.unwrap(
            nativeFixturePhases.pipe(
              Effect.tap((trace) => nativeFixturePhase(trace, 'connect-postgres')),
              Effect.as(database),
            ),
          );
    }),
  );
  NodeRuntime.runMain(
    Effect.scoped(Command.run({ version: '1.0.0' })(cli)).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
}
