#!/usr/bin/env node
import { Config, Console, Effect, FileSystem, Path, Schema, Stream } from 'effect';
import { Command, Flag } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { runQualityCli } from './quality-cli-lifecycle.mts';

export const SearchAcceptanceStatusSchema = Schema.Literals(['PASS', 'FAIL', 'BLOCKED', 'NOT RUN']);
export type SearchAcceptanceStatus = typeof SearchAcceptanceStatusSchema.Type;
export type SearchSuiteOutcome =
  | { readonly exitCode: 0; readonly status: 'PASS' }
  | { readonly exitCode: number; readonly reason: string; readonly status: 'FAIL' }
  | { readonly reason: string; readonly status: 'BLOCKED' | 'NOT RUN' };

export interface SearchSuite {
  readonly directory: string;
  readonly id: string;
  readonly packageName: string;
  readonly project: 'unit' | 'integration';
  readonly requiredFiles: readonly string[];
}

const commerceSearchPackage = '@app/commerce-search';

export const searchAcceptanceSuites: readonly SearchSuite[] = [
  {
    directory: 'packages/core-runtime',
    id: 'core-search-unit',
    packageName: '@app/core-runtime',
    project: 'unit',
    requiredFiles: [
      'search-generations.test.ts',
      'search-planning.test.ts',
      'search-retrieval.test.ts',
      'search-lexical.test.ts',
      'search-coverage.test.ts',
      'search-relations.test.ts',
      'search-representations.test.ts',
    ],
  },
  {
    directory: 'verticals/commerce-search',
    id: 'commerce-search-unit',
    packageName: commerceSearchPackage,
    project: 'unit',
    requiredFiles: [
      'foundation-contracts.test.ts',
      'facets.test.ts',
      'configuration-policy.test.ts',
      'configuration-lifecycle.test.ts',
      'projection-lifecycle.test.ts',
    ],
  },
  {
    directory: 'packages/core-runtime',
    id: 'core-search-integration',
    packageName: '@app/core-runtime',
    project: 'integration',
    requiredFiles: ['search-generations.test.ts', 'search-persistence.test.ts', 'search-worker-snapshot.test.ts'],
  },
  {
    directory: 'verticals/commerce-search',
    id: 'commerce-search-integration',
    packageName: commerceSearchPackage,
    project: 'integration',
    requiredFiles: [],
  },
];

/** Only explicit focused files go to Rstest; an empty discovery must never run the whole package. */
export const selectSearchSuiteFiles = (suite: SearchSuite, entries: readonly string[]): readonly string[] =>
  [...new Set(entries)]
    .filter((entry) => {
      if (!entry.endsWith('.test.ts')) {
        return false;
      }
      return suite.packageName === commerceSearchPackage || entry.startsWith('search-');
    })
    .toSorted()
    .map((entry) => `tests/${suite.project}/${entry}`);

export const searchSuiteCommand = (suite: SearchSuite, files: readonly string[]): readonly string[] => [
  'pnpm',
  '--filter',
  suite.packageName,
  'exec',
  'rstest',
  'run',
  '--project',
  suite.project,
  ...files,
  '--pool.maxWorkers',
  '1',
];

export const aggregateSearchStatuses = (statuses: readonly SearchAcceptanceStatus[]): SearchAcceptanceStatus => {
  if (statuses.includes('FAIL')) {
    return 'FAIL';
  }
  if (statuses.includes('BLOCKED')) {
    return 'BLOCKED';
  }
  if (statuses.length === 0 || statuses.includes('NOT RUN')) {
    return 'NOT RUN';
  }
  return 'PASS';
};

export const searchSuiteExitOutcome = (exitCode: number): SearchSuiteOutcome =>
  exitCode === 0
    ? { exitCode: 0, status: 'PASS' }
    : { exitCode, reason: 'Focused suite exited unsuccessfully; inspect its stderr diagnostics.', status: 'FAIL' };

export const searchIntegrationPrerequisite = (environment: {
  readonly appEnvPath: string;
  readonly ci: boolean;
}): string | undefined =>
  environment.ci && environment.appEnvPath === '/dev/null'
    ? undefined
    : 'Integration requires --integration in provisioned CI with CI=true and APP_ENV_PATH=/dev/null; provide migrated owner databases, runtime roles, SpiceDB and the built composition. This runner provisions nothing.';

export const searchAcceptanceGaps = [
  {
    id: 'H1',
    prerequisite:
      'Real owner → D26 → D24 → storefront-local BFF/D25 → Current detail fixture, including Guest/Retail/B2B, URLs and post-search revocation.',
  },
  {
    id: 'H2',
    prerequisite:
      'Actual customer-boundary tenant/subject/fieldset isolation and hidden-input non-inference, including continuation and preview.',
  },
  {
    id: 'H3',
    prerequisite:
      'Owner-backed D24 correctness fixtures for exact targets, coherent variants, full counts, language and supported policy combinations; foundation units are not this acceptance.',
  },
  {
    id: 'H4',
    prerequisite:
      'Real owner/Core/provider failure injection, public typed outcomes, partial rebuild and Current recovery without resurrection.',
  },
  {
    id: 'H5',
    prerequisite:
      'Dedicated CI hardware/profile and D24 load harness with 100000 Products, 500000 Variants, 50 concurrent requests, full owner checks; p95 autocomplete ≤300ms and search/filter ≤800ms. No performance measurement is executed here.',
  },
  {
    id: 'H6',
    prerequisite:
      'Inspect actual persisted audit fields, HTTP/access/error logs, traces, exports and provider retention on success/invalid/failure paths using permitted synthetic fixtures, never customer query history.',
  },
  {
    id: 'J9',
    prerequisite:
      'Versioned permitted held-out corpus, real provider/model and per-cohort baseline/ablation quality/cost evaluation, approved operation budgets and separate consumer acceptance.',
  },
] as const;

export const summarizeSearchAcceptance = (
  results: readonly { readonly outcome: SearchSuiteOutcome; readonly project: SearchSuite['project'] }[],
  options: { readonly dryRun: boolean; readonly integration: boolean },
) => ({
  acceptance: aggregateSearchStatuses(searchAcceptanceGaps.map(() => 'BLOCKED')),
  exitCode:
    !options.dryRun &&
    (results.every(({ project }) => project !== 'unit') ||
      results.some(({ outcome, project }) => (project === 'unit' || options.integration) && outcome.status !== 'PASS'))
      ? 1
      : 0,
  foundation: aggregateSearchStatuses(
    results.flatMap(({ outcome, project }) => (project === 'unit' ? [outcome.status] : [])),
  ),
  integration: aggregateSearchStatuses(
    results.flatMap(({ outcome, project }) => (project === 'integration' ? [outcome.status] : [])),
  ),
});

type SearchAcceptanceRecord =
  | ({
      readonly command: readonly string[];
      readonly id: string;
      readonly kind: 'foundation-suite';
      readonly project: SearchSuite['project'];
    } & SearchSuiteOutcome)
  | {
      readonly id: string;
      readonly kind: 'business-acceptance';
      readonly prerequisite: string;
      readonly status: 'BLOCKED';
    }
  | (ReturnType<typeof summarizeSearchAcceptance> & { readonly kind: 'summary' });

const emit = (record: SearchAcceptanceRecord) =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(record).pipe(Effect.flatMap(Console.log));

const executeSuite = (root: string, suite: SearchSuite, files: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* executeFocusedSearchSuite() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make('env', ['-u', 'ONTOS_RSTEST_JSON_REPORT', ...searchSuiteCommand(suite, files)], {
          cwd: root,
          stderr: 'inherit',
          stdin: 'ignore',
          stdout: 'pipe',
        }),
      );
      // Child diagnostics go to stderr; stdout remains one JSON object per runner record.
      const [, code] = yield* Effect.all(
        [
          child.stdout.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) => Console.error(chunk)),
          ),
          child.exitCode,
        ],
        { concurrency: 2 },
      );
      return searchSuiteExitOutcome(code);
    }),
  ).pipe(
    Effect.catchTag('PlatformError', () =>
      Effect.succeed<SearchSuiteOutcome>({
        reason: 'Unable to start or observe the focused suite; check pnpm and the installed workspace.',
        status: 'BLOCKED',
      }),
    ),
  );

export const runSearchAcceptance = (options: {
  readonly commerce?: boolean;
  readonly dryRun: boolean;
  readonly integration: boolean;
}) =>
  Effect.gen(function* runFocusedSearchAcceptance() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL('..', import.meta.url));
    const environment = {
      appEnvPath: yield* Config.String('APP_ENV_PATH').pipe(Config.withDefault('')),
      ci: yield* Config.Boolean('CI').pipe(Config.withDefault(false)),
    };
    const results: { outcome: SearchSuiteOutcome; project: SearchSuite['project'] }[] = [];
    for (const suite of searchAcceptanceSuites) {
      if (suite.packageName === commerceSearchPackage && options.commerce !== true) {
        yield* emit({
          command: [],
          id: suite.id,
          kind: 'foundation-suite',
          project: suite.project,
          reason:
            'Storefront consumer delivery is deferred; opt in explicitly with --commerce when its owner path is ready.',
          status: 'NOT RUN',
        });
        continue;
      }
      let outcome: SearchSuiteOutcome;
      let files: readonly string[] = [];
      if (suite.project === 'integration' && !options.integration) {
        outcome = { reason: 'Not requested; opt in with --integration in provisioned CI.', status: 'NOT RUN' };
      } else {
        const prerequisite = suite.project === 'integration' ? searchIntegrationPrerequisite(environment) : undefined;
        if (prerequisite === undefined) {
          const directory = path.join(root, suite.directory, 'tests', suite.project);
          const entries = (yield* fs.exists(directory)) ? yield* fs.readDirectory(directory, { recursive: true }) : [];
          files = selectSearchSuiteFiles(suite, entries);
          const missing = suite.requiredFiles.filter((file) => !files.includes(`tests/${suite.project}/${file}`));
          if (files.length === 0 || missing.length > 0) {
            outcome = {
              reason: `Missing focused test prerequisites: ${missing.length > 0 ? missing.join(', ') : directory}.`,
              status: 'BLOCKED',
            };
          } else if (options.dryRun) {
            outcome = { reason: 'Dry run selects commands without executing tests.', status: 'NOT RUN' };
          } else {
            outcome = yield* executeSuite(root, suite, files);
          }
        } else {
          outcome = { reason: prerequisite, status: 'BLOCKED' };
        }
      }
      results.push({ outcome, project: suite.project });
      yield* emit({
        command: files.length === 0 ? [] : searchSuiteCommand(suite, files),
        id: suite.id,
        kind: 'foundation-suite',
        project: suite.project,
        ...outcome,
      });
    }
    for (const gap of searchAcceptanceGaps) {
      yield* emit({ ...gap, kind: 'business-acceptance', status: 'BLOCKED' });
    }
    const summary = summarizeSearchAcceptance(results, options);
    yield* emit({ ...summary, kind: 'summary' });
    return summary;
  });

class SearchFoundationFailed extends Schema.TaggedError<SearchFoundationFailed>()('SearchFoundationFailed', {
  message: Schema.String,
}) {}

const cli = Command.make(
  'search-acceptance',
  {
    commerce: Flag.Boolean('commerce').pipe(Flag.withDefault(false)),
    dryRun: Flag.Boolean('dry-run').pipe(Flag.withDefault(false)),
    integration: Flag.Boolean('integration').pipe(Flag.withDefault(false)),
  },
  (options) =>
    runSearchAcceptance(options).pipe(
      Effect.flatMap((summary) =>
        summary.exitCode === 0
          ? Effect.void
          : Effect.fail(
              new SearchFoundationFailed({
                message: 'A required focused suite failed or is blocked. Business acceptance remains separate.',
              }),
            ),
      ),
    ),
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  runQualityCli(Command.run(cli, { version: '1.0.0' }));
}
