import { Config, Effect, FileSystem, Path, Schema } from 'effect';

import { BROWSER_INPUT_VARIABLE, BrowserInputJson } from './browser-input.ts';
import type { BrowserInput } from './browser-input.ts';
import { DeploymentStartupFailure, runCommand } from './deployments.ts';
import { browserTestsOf } from './playwright.ts';
import { appDirectory } from './repository.ts';

/*
 * One run of the composed browser project over the deployments the harness has up. The traces it leaves are rewritten
 * before they become evidence: a trace names files of the machine that recorded it, and the repository is public.
 */

const SHELL_DIRECTORY = 'apps/shell-super-app';
const CONFIG = 'playwright-storefront-composed.config.mts';

/** Directories of the machine that no retained file names, the longest first so a nested one is replaced whole. */
export const machinePaths = Effect.gen(function* paths() {
  const home = yield* Config.String('HOME').pipe(Config.withDefault(''));
  // The browser records into the temporary directory, which a system may also name by its real path under `/private`.
  const configured = yield* Config.String('TMPDIR').pipe(Config.withDefault('/tmp'));
  const path = yield* Path.Path;
  const temporary = path.resolve(configured);
  const repository = path.resolve(appDirectory, '..');
  return [
    [repository, '<repository>'] as const,
    [home, '<home>'] as const,
    [`/private${temporary}`, '<tmp>'] as const,
    [temporary, '<tmp>'] as const,
  ].filter(([directory]) => directory.length > 1);
});

export const withoutMachinePaths = (text: string, replacements: readonly (readonly [string, string])[]): string => {
  let rewritten = text;
  for (const [directory, name] of replacements) {
    rewritten = rewritten.replaceAll(directory, name);
  }
  return rewritten;
};

const succeeding = Effect.fn('StorefrontAcceptance.archiveTool')(function* tool(
  executable: 'unzip' | 'zip',
  args: readonly string[],
  directory: string,
) {
  const { code, output } = yield* runCommand({ args, directory, environment: {}, executable, what: executable });
  if (code !== 0) {
    return yield* new DeploymentStartupFailure({ reason: `${executable} exited with ${code}: ${output.tail()}` });
  }
  return output;
});

/** Rewrites one trace archive in place, naming no directory of this machine in any of its files. */
const scrubTrace = Effect.fn('StorefrontAcceptance.scrubTrace')(function* scrub(
  trace: string,
  scratch: string,
  replacements: readonly (readonly [string, string])[],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(scratch, { recursive: true }).pipe(Effect.orDie);
  yield* succeeding('unzip', ['-q', trace, '-d', scratch], scratch);
  const entries = yield* fileSystem.readDirectory(scratch, { recursive: true }).pipe(Effect.orDie);
  for (const entry of entries) {
    const file = path.join(scratch, entry);
    const { type } = yield* fileSystem.stat(file).pipe(Effect.orDie);
    // Traces, network logs and stacks are text; a resource that is not text holds no path of this machine.
    if (type === 'File' && /\.(?:trace|network|stacks|json|html|txt)$/u.test(entry)) {
      const text = yield* fileSystem.readFileString(file).pipe(Effect.orDie);
      const scrubbed = withoutMachinePaths(text, replacements);
      if (scrubbed !== text) {
        yield* fileSystem.writeFileString(file, scrubbed).pipe(Effect.orDie);
      }
    }
  }
  yield* fileSystem.remove(trace).pipe(Effect.orDie);
  yield* succeeding('zip', ['-q', '-r', trace, '.'], scratch);
});

/**
 * Runs every test of the composed browser project and returns the text of its JSON result, its traces rewritten. A test
 * that failed is a result like any other: the row that cites it reads its verdict.
 */
export const runBrowserProject = Effect.fn('StorefrontAcceptance.browserProject')(function* browse(
  input: BrowserInput,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The directory lasts as long as the run: the ingest that follows copies the traces out of it.
  const scratch = yield* fileSystem.makeTempDirectoryScoped().pipe(Effect.orDie);
  const inputFile = path.join(scratch, 'input.json');
  const resultFile = path.join(scratch, 'results.json');
  yield* fileSystem
    .writeFileString(inputFile, yield* Schema.encodeEffect(BrowserInputJson)(input).pipe(Effect.orDie))
    .pipe(Effect.orDie);
  const { code, output } = yield* runCommand({
    args: ['test', '--config', CONFIG],
    directory: path.join(appDirectory, SHELL_DIRECTORY),
    environment: {
      [BROWSER_INPUT_VARIABLE]: inputFile,
      ONTOS_STOREFRONT_HOST_RULES: input.deployments
        .flatMap(({ hosts, port }) => hosts.map((host) => `MAP ${host}:80 127.0.0.1:${port}`))
        .join(','),
      ONTOS_STOREFRONT_PLAYWRIGHT_JSON: resultFile,
      ONTOS_STOREFRONT_PLAYWRIGHT_OUTPUT: path.join(scratch, 'output'),
    },
    executable: './node_modules/.bin/playwright',
    what: 'The composed browser project',
  });
  const text = yield* fileSystem.readFileString(resultFile).pipe(
    Effect.mapError(
      () =>
        new DeploymentStartupFailure({
          reason: `The browser project exited with ${code} and wrote no result: ${output.tail()}`,
        }),
    ),
  );
  const tests = yield* Effect.fromOption(browserTestsOf(text)).pipe(Effect.orDie);
  const replacements = yield* machinePaths;
  const traces = tests.flatMap(({ traces: files }) => files);
  for (const [index, trace] of traces.entries()) {
    yield* scrubTrace(trace, path.join(scratch, 'traces', String(index)), replacements);
  }
  return text;
});
