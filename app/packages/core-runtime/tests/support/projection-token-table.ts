import { Effect, FileSystem } from 'effect';

/** The migration that creates `core.access_projection_tokens` beside the access intent generation. */
const migrationPath = new URL('../../drizzle/20261212170000_staff-fast-access/migration.sql', import.meta.url).pathname;

/**
 * The shipped statements of `core.access_projection_tokens` alone (table, row security, tenant key, runtime policies),
 * for suites that build their schema from the access intent migration: every scope read selects the tenant's token
 * beside its scope rows. The gateway roles' policy is left out with the rest of that migration, which those suites
 * do not have.
 */
export const projectionTokenTableStatements = Effect.gen(function* projectionTokenTableStatementsEffect() {
  const migration = yield* (yield* FileSystem.FileSystem).readFileString(migrationPath);
  return migration
    .split('--> statement-breakpoint')
    .filter(
      (statement) => statement.includes('"access_projection_tokens"') && !statement.includes('gateway_request_select'),
    );
});
