import { NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { Reactivity } from 'effect/reactivity';

import type { ActiveApplicationCompositionSnapshot } from '../packages/core-runtime/src/modules/active-application-composition.ts';
import {
  ApplicationCompositionAuthorityAdminDatabaseLive,
  publishApplicationCompositionAuthoritySnapshot,
  runApplicationCompositionMigration,
} from './application-composition-authority-publication.mts';
import { ApplicationCompositionLegacyOwnersLive } from './application-composition-legacy-owners.mts';
import { applicationMigrationPublicationMode } from './application-migration-publication.mts';
import {
  prepareApplicationMigrationPlan,
  readApplicationMigrationRequirements,
} from './application-migration-runtime.mts';

const operator = Layer.merge(
  ApplicationCompositionAuthorityAdminDatabaseLive,
  ApplicationCompositionLegacyOwnersLive,
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, Reactivity.layer)));

// Own the operator pool for exactly one invocation, including a failed migration or renewal.
const oneShot = <E,>(operation: Effect.Effect<void, E, Layer.Success<typeof operator>>) =>
  Layer.effectDiscard(operation).pipe(Layer.provide(operator), Layer.build, Effect.scoped, Effect.asVoid);

const run = Effect.fn('Demo.databaseScript')(function* run(
  script: 'db:bootstrap-spicedb' | 'db:migrate' | 'db:verify',
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make('pnpm', [script], {
      cwd: new URL('../', import.meta.url).pathname,
      extendEnv: true,
      stderr: 'inherit',
      stdin: 'ignore',
      stdout: 'inherit',
    }),
  );
  return yield* code === 0 ? Effect.void : Effect.fail(new Error(`${script} exited with code ${String(code)}`));
});

// The single host owns cutover: stop old writers before DDL. Keep main's native locks and owner checks.
export const migrateDemo = Effect.fn('Demo.migrate')(function* migrateDemo() {
  const { plan } = yield* prepareApplicationMigrationPlan(yield* readApplicationMigrationRequirements());
  // Sealing an unchanged release would leave it closed even after a same-revision renewal.
  if (applicationMigrationPublicationMode(plan) !== 'migrate') {
    return yield* run('db:verify');
  }
  yield* run('db:bootstrap-spicedb');
  return yield* runApplicationCompositionMigration(
    run('db:migrate').pipe(Effect.andThen(run('db:verify'))),
    Effect.void,
  );
}, oneShot);

// The host serves the observed snapshot itself, and must expose it only after this succeeds.
export const publishDemo = (snapshot: ActiveApplicationCompositionSnapshot) =>
  oneShot(publishApplicationCompositionAuthoritySnapshot(snapshot, Effect.void, Effect.void));
