import { tmpdir } from 'node:os';

import { Effect, FileSystem, Path, Schema } from 'effect';

/*
 * The directory a run writes its evidence to is emptied before the run, so it must be one the harness owns. A value of
 * `.` or of a parent of the checkout, or the path of any directory of the developer's, must never be deleted: the
 * directory is accepted only when it is below the operating system's temporary directory, or already carries the marker
 * file this harness wrote into it, or does not exist yet. Everything else is refused before a single file is touched.
 */

export const REPORT_DIRECTORY_MARKER = '.storefront-acceptance-run';

export class ReportDirectoryRefused extends Schema.TaggedError<ReportDirectoryRefused>()('ReportDirectoryRefused', {
  directory: Schema.String,
  reason: Schema.String,
}) {}

/**
 * The directory of a run, emptied and marked as the harness's own. `directory` is absolute; `checkout` is the `app/`
 * directory, which the report directory must neither be nor contain.
 */
export const prepareReportDirectory = Effect.fn('StorefrontAcceptance.prepareReportDirectory')(
  function* prepareReportDirectory(directory: string, checkout: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const refuse = (reason: string) => new ReportDirectoryRefused({ directory, reason });
    const { root } = path.parse(directory);
    const insideCheckout = path.relative(directory, checkout);
    if (directory === root || (!insideCheckout.startsWith('..') && !path.isAbsolute(insideCheckout))) {
      return yield* refuse('it is the checkout, one of its parents or the root of the file system');
    }
    const temporary = path.relative(tmpdir(), directory);
    const underTemporary = !temporary.startsWith('..') && !path.isAbsolute(temporary) && temporary !== '';
    const exists = yield* fileSystem.exists(directory).pipe(Effect.orDie);
    const marked =
      exists && (yield* fileSystem.exists(path.join(directory, REPORT_DIRECTORY_MARKER)).pipe(Effect.orDie));
    if (exists && !marked && !underTemporary) {
      return yield* refuse(
        `it exists, is not below ${tmpdir()} and carries no ${REPORT_DIRECTORY_MARKER} file this harness wrote`,
      );
    }
    yield* fileSystem.remove(directory, { force: true, recursive: true }).pipe(Effect.orDie);
    yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie);
    yield* fileSystem
      .writeFileString(
        path.join(directory, REPORT_DIRECTORY_MARKER),
        'written by the D25 composed acceptance harness\n',
      )
      .pipe(Effect.orDie);
    return directory;
  },
);
