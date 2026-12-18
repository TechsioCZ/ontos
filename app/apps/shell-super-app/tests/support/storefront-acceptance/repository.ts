import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { fileURLToPath } from 'node:url';

/**
 * What the harness may ask of the checkout it runs in: whether a file exists, its text, and the files under a
 * directory. Paths are relative to `app/`. A missing file or directory reads as absent, never as an error: detection
 * answers "is this feature in the tree", and a feature that is not there is the ordinary case.
 */
export interface Repository {
  readonly exists: (path: string) => Effect.Effect<boolean>;
  readonly read: (path: string) => Effect.Effect<string>;
  /** Every file below a directory, as paths relative to `app/`, in a stable order; empty when the directory is absent. */
  readonly sources: (directory: string) => Effect.Effect<readonly string[]>;
}

/** The `app/` directory of this checkout, found from this file. */
export const appDirectory = fileURLToPath(new URL('../../../../../', import.meta.url)).replace(/\/$/u, '');

export const checkoutRepository = Effect.gen(function* checkoutRepository() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolute = (relative: string) => path.join(appDirectory, relative);
  return {
    exists: (relative) => fileSystem.exists(absolute(relative)).pipe(Effect.orElseSucceed(() => false)),
    read: (relative) => fileSystem.readFileString(absolute(relative)).pipe(Effect.orElseSucceed(() => '')),
    sources: (directory) =>
      fileSystem.readDirectory(absolute(directory), { recursive: true }).pipe(
        Effect.map((entries) => entries.toSorted().map((entry) => `${directory}/${entry}`)),
        Effect.orElseSucceed((): readonly string[] => []),
      ),
  } satisfies Repository;
});

/** An in-memory checkout for tests: the given files, nothing else. */
export const memoryRepository = (files: Readonly<Record<string, string>>): Repository => ({
  exists: (path) => Effect.succeed(path in files),
  read: (path) => Effect.succeed(files[path] ?? ''),
  sources: (directory) =>
    Effect.succeed(
      Object.keys(files)
        .filter((path) => path.startsWith(`${directory}/`))
        .toSorted(),
    ),
});

export class RevisionUnavailable extends Schema.TaggedError<RevisionUnavailable>()('RevisionUnavailable', {
  reason: Schema.String,
}) {}

const COMMIT = /^[0-9a-f]{40}$/u;

const git = Effect.fn('StorefrontAcceptance.git')(function* git(...args: readonly string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(ChildProcess.make('git', [...args], { cwd: appDirectory })).pipe(
    Effect.map((text) => Option.some(text.trim())),
    Effect.orElseSucceed(() => Option.none<string>()),
  );
});

/** The directories of `app/` that build into what a run observes: a change there that no commit holds names no commit. */
const BUILT_FROM = ['apps', 'packages', 'scripts', 'tools', 'verticals', 'package.json', 'pnpm-lock.yaml'];

/** The `main` the branch is compared with: the authoritative commit of the remote, as the checkout last fetched it. */
export const checkoutMainRevision = git('rev-parse', 'origin/main').pipe(
  Effect.map(Option.filter((revision) => COMMIT.test(revision))),
  Effect.map(Option.getOrElse(() => 'unknown')),
);

/**
 * The commit this run is of: `ULTRAMODERN_SOURCE_REVISION` when it is a commit, otherwise `git rev-parse HEAD` of the
 * checkout. A checkout that holds uncommitted source is of no commit, whatever it states. `unknown` outside CI only,
 * because a report that cannot name its commit is no evidence there.
 */
export const checkoutRevision = Effect.gen(function* checkoutRevision() {
  const stated = yield* Config.String('ULTRAMODERN_SOURCE_REVISION').pipe(Config.withDefault(''));
  const changed = yield* git('status', '--porcelain', '--', ...BUILT_FROM);
  const clean = Option.exists(changed, (lines) => lines === '');
  const head = COMMIT.test(stated) ? stated : Option.getOrElse(yield* git('rev-parse', 'HEAD'), () => '');
  if (clean && COMMIT.test(head)) {
    return head;
  }
  const inCi = yield* Config.String('CI').pipe(Config.option);
  return Option.isSome(inCi)
    ? yield* new RevisionUnavailable({
        reason: clean
          ? 'The run is in CI and neither ULTRAMODERN_SOURCE_REVISION nor git names its commit'
          : 'The run is in CI and its checkout holds source that no commit does',
      })
    : 'unknown';
});
