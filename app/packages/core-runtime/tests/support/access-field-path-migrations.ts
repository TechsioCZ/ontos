import { Effect, FileSystem } from 'effect';

const migrations = [
  '20261215232809_access-catalog-field-paths',
  '20261215232810_access-catalog-field-paths-append-only',
].map((name) => new URL(`../../drizzle/${name}/migration.sql`, import.meta.url).pathname);

/**
 * The statements that add the recorded field paths, which every reader of a release joins. A suite that
 * builds the access schema from chosen migrations runs them after the base one.
 */
export const readAccessFieldPathStatements = Effect.gen(function* accessFieldPathStatements() {
  const fileSystem = yield* FileSystem.FileSystem;
  const sources = yield* Effect.forEach(migrations, (migration) => fileSystem.readFileString(migration), {
    concurrency: 1,
  });
  return sources.flatMap((source) => source.split('--> statement-breakpoint'));
});
