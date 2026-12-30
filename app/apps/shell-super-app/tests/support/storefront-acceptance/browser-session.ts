import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect';

import { BROWSER_INPUT_VARIABLE, BrowserInputJson } from './browser-input.ts';
import type { BrowserInput } from './browser-input.ts';
import { DeploymentStartupFailure, runCommand } from './deployments.ts';
import { browserTestsOf } from './browser-result.ts';
import { appDirectory } from './repository.ts';

/*
 * One run of the composed browser project over the deployments the harness has up. What it leaves is rewritten before it
 * becomes evidence: a trace may name files of the machine that recorded it, and the repository is public.
 */

const SHELL_DIRECTORY = 'apps/shell-super-app';
const CONFIG = 'e2e-storefront-composed.config.mts';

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

/** Which target reads which files: the first server HTML with page scripts off, everything else with them on. */
const RUNS = [
  { files: 'tests/storefront-composed/*-js-on.spec.ts', target: 'composed-javascript' },
  { files: 'tests/storefront-composed/*-js-off.spec.ts', target: 'composed-no-javascript' },
] as const;

/**
 * Runs every test of the composed browser project and returns them as the runner ended them, each with the trace page it
 * kept. A test that failed is a result like any other: the row that cites it reads its verdict.
 */
export const runBrowserProject = Effect.fn('StorefrontAcceptance.browserProject')(function* browse(
  input: BrowserInput,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The directory lasts as long as the run: the ingest that follows copies the traces out of it.
  const scratch = yield* fileSystem.makeTempDirectoryScoped().pipe(Effect.orDie);
  const inputFile = path.join(scratch, 'input.json');
  yield* fileSystem
    .writeFileString(inputFile, yield* Schema.encodeEffect(BrowserInputJson)(input).pipe(Effect.orDie))
    .pipe(Effect.orDie);
  const [host = 'localhost'] = input.deployments.flatMap(({ hosts }) => hosts);
  const runTarget = Effect.fnUntraced(function* runTarget({ files, target }: (typeof RUNS)[number]) {
    const resultFile = path.join(scratch, `${target}.json`);
    const { code, output } = yield* runCommand({
      args: ['run', files, '--config', CONFIG, '--target', target],
      directory: path.join(appDirectory, SHELL_DIRECTORY),
      environment: {
        [BROWSER_INPUT_VARIABLE]: inputFile,
        ONTOS_STOREFRONT_APP_URL: `http://${host}`,
        ONTOS_STOREFRONT_BROWSER_OUTPUT: path.join(scratch, target),
        ONTOS_STOREFRONT_BROWSER_RESULT: resultFile,
        ONTOS_STOREFRONT_HOST_RULES: input.deployments
          .flatMap(({ hosts, port }) => hosts.map((name) => `MAP ${name}:80 127.0.0.1:${port}`))
          .join(','),
      },
      executable: './node_modules/.bin/e2e',
      what: `The composed browser project on ${target}`,
    });
    const text = yield* fileSystem.readFileString(resultFile).pipe(Effect.option);
    return yield* Effect.fromOption(text.pipe(Option.flatMap(browserTestsOf))).pipe(
      Effect.mapError(
        () =>
          new DeploymentStartupFailure({
            reason: `The browser project exited with ${code} on ${target} and wrote no result: ${output.tail()}`,
          }),
      ),
    );
  });
  const tests = yield* Effect.forEach(RUNS, runTarget, { concurrency: 1 });
  return tests.flat();
});
