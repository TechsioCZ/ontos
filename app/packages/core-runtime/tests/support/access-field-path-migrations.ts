import { readMigrationStatements } from '../../../../scripts/migration-reader.mts';
import { Effect } from 'effect';

const migrations = [
  '20261215232809_access-catalog-field-paths',
  '20261215232810_access-catalog-field-paths-append-only',
];

/**
 * The statements that add the recorded field paths, which every reader of a release joins. A suite that
 * builds the access schema from chosen migrations runs them after the base one.
 */
export const readAccessFieldPathStatements = Effect.sync(() =>
  migrations.flatMap((name) => readMigrationStatements(new URL('../../drizzle/', import.meta.url), name)),
);
