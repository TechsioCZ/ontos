import { DateTime, Effect, FileSystem, Option, Path, Schema } from 'effect';

import { sha256OfBytes } from './digest.ts';
import type { Artifact } from './scenario.ts';

/*
 * The bridge from Playwright to the report. A browser row never passes on a statement of its runner: the JSON result of
 * the Playwright run is copied into the run directory, every test in it becomes a name the report can cite, and the
 * report verifier reads that same copy again before it accepts a PASS that cites a trace. A test that is missing from
 * the result, or did not pass, cannot support a PASS.
 */

export const PLAYWRIGHT_RESULT_FILE = 'playwright/results.json';

const AttachmentSchema = Schema.Struct({ name: Schema.String, path: Schema.optionalKey(Schema.String) });
const TestResultSchema = Schema.Struct({
  attachments: Schema.optionalKey(Schema.Array(AttachmentSchema)),
  duration: Schema.optionalKey(Schema.Number),
  startTime: Schema.optionalKey(Schema.String),
});
const TestSchema = Schema.Struct({
  projectName: Schema.String,
  results: Schema.Array(TestResultSchema),
  status: Schema.Literals(['expected', 'unexpected', 'flaky', 'skipped']),
});
const SpecSchema = Schema.Struct({ tests: Schema.Array(TestSchema), title: Schema.String });

interface Suite {
  readonly specs?: readonly (typeof SpecSchema.Type)[] | undefined;
  readonly suites?: readonly Suite[] | undefined;
  readonly title: string;
}
const SuiteSchema: Schema.Codec<Suite> = Schema.Struct({
  specs: Schema.optionalKey(Schema.Array(SpecSchema)),
  suites: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<Suite> => SuiteSchema))),
  title: Schema.String,
});
const ResultFileSchema = Schema.Struct({ suites: Schema.Array(SuiteSchema) });

/** One test of a Playwright run, as the report names it. */
export interface BrowserTest {
  readonly project: string;
  /** When the test ran, in milliseconds since the epoch; unstated where the result does not say. */
  readonly ran?: { readonly fromMs: number; readonly toMs: number } | undefined;
  readonly status: 'failed' | 'flaky' | 'passed' | 'skipped';
  /** The test's title path: file, groups and the test's own title. */
  readonly test: string;
  /** Paths of the trace archives the run attached to the test. */
  readonly traces: readonly string[];
}

const STATUS_OF = {
  expected: 'passed',
  flaky: 'flaky',
  skipped: 'skipped',
  unexpected: 'failed',
} as const satisfies Record<(typeof TestSchema.Type)['status'], BrowserTest['status']>;

const traceOf = (test: typeof TestSchema.Type): readonly string[] =>
  test.results
    .flatMap(({ attachments }) => attachments ?? [])
    .flatMap(({ name, path }) => (name === 'trace' && path !== undefined ? [path] : []));

const ranOf = (test: typeof TestSchema.Type): BrowserTest['ran'] => {
  const [first] = test.results;
  if (first?.startTime === undefined || first.duration === undefined) {
    return undefined;
  }
  const { duration } = first;
  return Option.getOrUndefined(
    Option.map(DateTime.make(first.startTime), (started) => {
      const fromMs = DateTime.toEpochMillis(started);
      return { fromMs, toMs: fromMs + duration };
    }),
  );
};

const testsOfSuite = (suite: Suite, trail: readonly string[]): readonly BrowserTest[] => {
  // The file level suite carries the file name; the unnamed root carries nothing.
  const path = suite.title === '' ? trail : [...trail, suite.title];
  const own = (suite.specs ?? []).flatMap((spec) =>
    spec.tests.map((test): BrowserTest => ({
      project: test.projectName,
      ran: ranOf(test),
      status: STATUS_OF[test.status],
      test: [...path, spec.title].join(' › '),
      traces: traceOf(test),
    })),
  );
  return [...own, ...(suite.suites ?? []).flatMap((child) => testsOfSuite(child, path))];
};

/** The name of a test in a report: the project it ran in and its title path. */
export const browserTestName = ({ project, test }: Pick<BrowserTest, 'project' | 'test'>): string =>
  `[${project}] ${test}`;

/** Every test of a Playwright JSON result, or nothing when the text is not one. */
export const browserTestsOf = (resultText: string): Option.Option<readonly BrowserTest[]> =>
  Schema.decodeUnknownOption(Schema.fromJsonString(ResultFileSchema))(resultText).pipe(
    Option.map(({ suites }) => suites.flatMap((suite) => testsOfSuite(suite, []))),
  );

/** A test of the run with the trace a row may cite. A test with no trace has nothing to cite. */
export interface IngestedTest {
  readonly artifact: Option.Option<Artifact>;
  readonly test: BrowserTest;
}

/** Copies one test's first trace archive into the run directory; none when the test has none or the file is gone. */
const ingestTrace = Effect.fn('StorefrontAcceptance.ingestTrace')(function* ingestTrace(
  directory: string,
  test: BrowserTest,
  index: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [source] = test.traces;
  const bytes = source === undefined ? Option.none() : yield* fileSystem.readFile(source).pipe(Effect.option);
  if (Option.isNone(bytes)) {
    return Option.none<Artifact>();
  }
  const file = `playwright/traces/${String(index + 1).padStart(3, '0')}.zip`;
  yield* fileSystem.writeFile(path.join(directory, file), bytes.value).pipe(Effect.orDie);
  return Option.some<Artifact>({
    file,
    kind: 'BROWSER_TRACE',
    project: test.project,
    sha256: yield* sha256OfBytes(new Uint8Array(bytes.value)),
    test: test.test,
    testStatus: test.status === 'passed' ? 'passed' : 'failed',
  });
});

/**
 * Copies a Playwright JSON result and the traces it names into the run directory, and returns the tests with the
 * artifacts a browser row may cite. The copy of the result is the one the verifier reads.
 */
export const ingestPlaywrightResult = Effect.fn('StorefrontAcceptance.ingestPlaywrightResult')(function* ingest(
  directory: string,
  resultText: string,
  /** Rewrites the retained copy of the result; the run uses it to name no directory of its machine. */
  retained: (text: string) => string = (text) => text,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tests = browserTestsOf(resultText);
  if (Option.isNone(tests)) {
    return yield* Effect.die('The Playwright result is not a JSON reporter result');
  }
  yield* fileSystem.makeDirectory(path.join(directory, 'playwright', 'traces'), { recursive: true }).pipe(Effect.orDie);
  const ingested: IngestedTest[] = [];
  let copied = resultText;
  for (const [index, test] of tests.value.entries()) {
    const artifact = yield* ingestTrace(directory, test, index);
    const [source] = test.traces;
    // The copy the verifier reads names the trace where it now is, and no directory of the machine that made it.
    if (Option.isSome(artifact) && source !== undefined) {
      copied = copied.replaceAll(JSON.stringify(source), JSON.stringify(artifact.value.file));
    }
    ingested.push({ artifact, test });
  }
  yield* fileSystem.writeFileString(path.join(directory, PLAYWRIGHT_RESULT_FILE), retained(copied)).pipe(Effect.orDie);
  return ingested;
});
