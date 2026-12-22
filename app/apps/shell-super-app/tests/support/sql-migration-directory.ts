import { ChildProcess } from 'effect/process';
import { Effect, FileSystem, Path, Schema } from 'effect';

/*
 * Runs a vertical's committed migration files in one psql session instead of one process per file. Each file keeps its
 * own transaction and the original order; a failing file stops the session before its COMMIT.
 */

export class SqlMigrationDirectoryError extends Schema.TaggedError<SqlMigrationDirectoryError>()(
  'SqlMigrationDirectoryError',
  {
    fileCount: Schema.Number,
    reason: Schema.String,
  },
) {}

const migrationFilesOf = Effect.fn('SqlMigrationDirectory.files')(function* migrationFiles(
  directory: string,
  retired: ReadonlySet<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = (yield* fileSystem.readDirectory(directory).pipe(Effect.orDie))
    .filter((name) => !retired.has(name))
    .toSorted();
  const files: string[] = [];
  for (const name of names) {
    const file = path.join(directory, name, 'migration.sql');
    if (yield* fileSystem.exists(file).pipe(Effect.orDie)) {
      files.push(file);
    }
  }
  return files;
});

export const applyMigrationDirectory = Effect.fn('SqlMigrationDirectory.apply')(function* apply(
  connectionString: string,
  directory: string,
  retired: ReadonlySet<string> = new Set(),
) {
  const files = yield* migrationFilesOf(directory, retired);
  if (files.length === 0) {
    return;
  }
  const exit = yield* ChildProcess.make(
    'psql',
    [
      '-X',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '-d',
      connectionString,
      // Each file behaves as it did in its own psql process: session settings do not leak between files.
      ...files.flatMap((file) => ['-c', 'RESET ALL', '-c', 'BEGIN', '-f', file, '-c', 'COMMIT']),
    ],
    {
      stderr: 'inherit',
      stdout: 'ignore',
    },
  ).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.scoped,
    Effect.mapError(
      (cause) =>
        new SqlMigrationDirectoryError({
          fileCount: files.length,
          reason: `The migration batch could not run: ${String(cause)}`,
        }),
    ),
  );
  if (Number(exit) !== 0) {
    yield* new SqlMigrationDirectoryError({
      fileCount: files.length,
      reason: `The migration batch of ${files.length} files failed`,
    });
  }
});
