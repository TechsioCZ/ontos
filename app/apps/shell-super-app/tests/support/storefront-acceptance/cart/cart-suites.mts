import { Schema } from 'effect';

import type { SuiteKey, SuiteNeed, SuiteSpec } from './cart-acceptance-model.mts';
import { parseE2eJson, parseRstestJson } from './rstest-output.mts';
import type { FileOutcomes } from './rstest-output.mts';

/*
 * What the harness knows of how a suite runs, derived from the suite's entry in the plan and nothing else, so that the
 * plan runner, the final proof and the unit tests build one and the same command:
 *
 *   nice -n 10 mise exec -- pnpm exec rstest run --project <project> --reporter json --pool.maxWorkers 1 <file>...
 *   nice -n 10 mise exec -- pnpm exec e2e run --target <project> --reporter json --workers 1 <file>...   (reference-browser)
 *
 * It runs in `app/<cwd>`, one process per suite, the files one at a time (`--pool.maxWorkers 1`). Environment: see the
 * needs of `SuiteSpecSchema`. A composed suite also wants the SpiceDB restarted before its process (the in-memory store
 * grows with every run), which is the caller's business, not the command's.
 */

/** The key of a test file in a map of results: the same file name can stand in two packages. */
export const outcomeKey = (suite: SuiteKey, file: string) => `${suite}:${file}`;

export interface Invocation {
  readonly args: readonly string[];
  readonly command: string;
  readonly cwd: string;
}

export const suiteInvocation = (spec: SuiteSpec, files: readonly string[]): Invocation => {
  const runner =
    spec.runner === 'rstest'
      ? ['rstest', 'run', '--project', spec.project, '--reporter', 'json', '--pool.maxWorkers', '1']
      : ['e2e', 'run', '--target', spec.project, '--reporter', 'json', '--workers', '1'];
  return {
    args: ['-n', '10', 'mise', 'exec', '--', 'pnpm', 'exec', ...runner, ...files],
    command: 'nice',
    cwd: spec.cwd,
  };
};

/** The outcomes of one finished run of a suite, by file relative to the suite's folder. */
export const parseSuiteRun = (spec: SuiteSpec, output: string): FileOutcomes =>
  spec.runner === 'rstest' ? parseRstestJson(output) : parseE2eJson(output);

const NEED_VARIABLES = new Map<SuiteNeed, string>([
  ['docker', 'ONTOS_TEST_DB_CONTAINER'],
  ['postgres', 'DATABASE_ADMIN_URL'],
  ['spicedb', 'SPICEDB_ENDPOINT'],
]);

/** The needs of a suite the environment does not meet, each with the variable that names it; `present` holds the variables that are set. */
export const unmetNeeds = (needs: readonly SuiteNeed[], present: ReadonlySet<string>): readonly string[] =>
  needs.flatMap((need) => {
    const name = NEED_VARIABLES.get(need);
    return name === undefined || present.has(name) ? [] : [`${need}: ${name} is not set`];
  });

/** The results of a run as the harness stores them, `<suite>:<file>` to title to PASS or FAIL, with the commit. */
export const TestResultsSchema = Schema.Struct({
  files: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Literals(['FAIL', 'PASS']))),
  sha: Schema.String,
});
export type TestResults = typeof TestResultsSchema.Type;

export const resultsToObserved = (results: TestResults): ReadonlyMap<string, ReadonlyMap<string, 'FAIL' | 'PASS'>> =>
  new Map(Object.entries(results.files).map(([key, titles]) => [key, new Map(Object.entries(titles))]));

export const resultsFromObserved = (
  sha: string,
  files: ReadonlyMap<string, ReadonlyMap<string, 'FAIL' | 'PASS'>>,
): TestResults => ({
  files: Object.fromEntries([...files].map(([key, titles]) => [key, Object.fromEntries(titles)])),
  sha,
});
