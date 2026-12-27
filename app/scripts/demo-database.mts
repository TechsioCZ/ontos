import { NodeServices } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Effect, Layer, Path } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { Reactivity } from 'effect/reactivity';

import { CoreDatabase } from '../packages/core-runtime/src/db/client.ts';
import { applicationCompositionAuthority } from '../packages/core-runtime/src/db/schema.ts';
import type { ActiveApplicationCompositionSnapshot } from '../packages/core-runtime/src/modules/active-application-composition.ts';
import {
  ApplicationCompositionAuthorityAdminDatabaseLive,
  publishApplicationCompositionAuthoritySnapshot,
  runApplicationCompositionMigration,
} from './application-composition-authority-publication.mts';
import { ApplicationCompositionLegacyOwnersLive } from './application-composition-legacy-owners.mts';
import { applicationMigrationPublicationMode } from './application-migration-publication.mts';
import {
  ApplicationMigrationRuntimeError,
  prepareApplicationMigrationPlan,
  readApplicationMigrationRequirements,
} from './application-migration-runtime.mts';
import { withoutDemoMarketSettings } from './demo-market-environment.mts';
import { withoutTelemetryEnvironment } from './zerops/telemetry-environment.mts';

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
  const path = yield* Path.Path;
  const command = ChildProcess.make('pnpm', [script], {
    cwd: yield* path.fromFileUrl(new URL('../', import.meta.url)),
    env: { ...withoutDemoMarketSettings, ...withoutTelemetryEnvironment },
    extendEnv: true,
    stderr: 'inherit',
    stdin: 'ignore',
    stdout: 'inherit',
  });
  const code = yield* spawner
    .exitCode(command)
    .pipe(Effect.mapError(() => new ApplicationMigrationRuntimeError({ reason: `${script} could not run` })));
  if (code !== ChildProcessSpawner.ExitCode(0)) {
    yield* new ApplicationMigrationRuntimeError({ reason: `${script} exited with code ${String(code)}` });
  }
});

// The single host owns cutover: stop old writers before DDL. Keep main's native locks and owner checks.
export const runDemoMigration = Effect.fn('Demo.runMigration')(function* runDemoMigration(
  mode: ReturnType<typeof applicationMigrationPublicationMode>,
) {
  const verify = run('db:verify');
  if (mode === 'migrate') {
    yield* run('db:bootstrap-spicedb');
    return yield* runApplicationCompositionMigration(run('db:migrate').pipe(Effect.andThen(verify)), Effect.void);
  }
  if (mode === 'none') {
    return yield* verify;
  }
  // SQL may have committed before verification or the completion transaction failed.
  // Only resume a seal: starting a drain here would close an unchanged release on renewal.
  const database = yield* CoreDatabase;
  const [current] = yield* database.executor
    .select({ phase: applicationCompositionAuthority.phase })
    .from(applicationCompositionAuthority)
    .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
  if (current?.phase === 'sealed') {
    return yield* runApplicationCompositionMigration(verify, Effect.void, undefined, mode);
  }
  return yield* verify;
});

export const migrateDemo = Effect.fn('Demo.migrate')(function* migrateDemo() {
  const { plan } = yield* prepareApplicationMigrationPlan(yield* readApplicationMigrationRequirements());
  return yield* runDemoMigration(applicationMigrationPublicationMode(plan));
}, oneShot);

// The host serves the observed snapshot itself, and must expose it only after this succeeds.
export const publishDemo = (snapshot: ActiveApplicationCompositionSnapshot) =>
  oneShot(publishApplicationCompositionAuthoritySnapshot(snapshot, Effect.void, Effect.void));
