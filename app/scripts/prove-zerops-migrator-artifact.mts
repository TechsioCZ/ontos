import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { ChildProcess } from 'effect/process';
import { CoreDatabase } from '../packages/core-runtime/src/db/client.ts';
import {
  ApplicationCompositionAuthorityAdminDatabaseLive,
  runPublicationMigrator,
  withApplicationCompositionRelease,
} from './application-composition-authority-publication.mts';

export const proveMigratorArtifact = <E, R>(run: (attempt: string) => Effect.Effect<void, E, R>) =>
  withApplicationCompositionRelease('ci-artifact-bootstrap')((session) =>
    Effect.gen(function* proveFreshBootstrap() {
      const database = yield* CoreDatabase;
      const [target] = yield* database.executor.execute<{ fresh: boolean }>(
        sql`select current_database() = 'ontos_ci' and to_regclass('core.application_composition_authority') is null as fresh`,
        'objects',
      );
      if (target?.fresh !== true) {
        return yield* Effect.fail(new Error('Artifact proof requires the fresh ontos_ci database'));
      }
      return yield* runPublicationMigrator(session, run);
    }),
  );

if (import.meta.main) {
  NodeRuntime.runMain(
    proveMigratorArtifact((attempt) =>
      Effect.scoped(
        Effect.gen(function* serveArtifact() {
          const child = yield* ChildProcess.make(process.execPath, ['scripts/run-zerops-migrator.mjs'], {
            env: { ONTOS_MIGRATION_ATTEMPT: attempt },
            extendEnv: true,
            stderr: 'inherit',
            stdout: 'inherit',
          });
          const code = yield* child.exitCode;
          return yield* Effect.fail(new Error(`Artifact migrator exited before shutdown (${String(code)})`));
        }),
      ),
    ).pipe(Effect.provide(ApplicationCompositionAuthorityAdminDatabaseLive), Effect.provide(NodeServices.layer)),
  );
}
