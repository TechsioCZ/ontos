import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Predicate } from 'effect';
import { readMigrationFiles } from 'drizzle-orm/migrator';

export const readMigrations = (directory: URL | string) => {
  const migrationsFolder = Predicate.isString(directory) ? directory : fileURLToPath(directory);
  return readMigrationFiles({ migrationsFolder }).map(({ hash, name, sql }) => ({
    hash,
    name,
    statements: sql.filter((statement) => statement.trim().length > 0),
  }));
};

export const readMigrationStatements = (directory: URL | string, name?: string) => {
  const migrations = readMigrations(directory);
  if (name === undefined) {
    return migrations.flatMap((migration) => migration.statements);
  }
  const selected = migrations.find((migration) => migration.name === name);
  assert.ok(selected, `Missing migration: ${directory}/${name}`);
  return selected.statements;
};
