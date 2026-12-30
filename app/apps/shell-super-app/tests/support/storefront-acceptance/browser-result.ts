import type { FinishedRun, Reporter } from 'e2e';
import { DateTime, Effect, FileSystem, ManagedRuntime, Option, Path, Record, Schema } from 'effect';

import { sha256OfBytes } from './digest.ts';
import type { Artifact } from './scenario.ts';

/*
 * The bridge from the browser project to the report. A browser row never passes on a statement of its runner: the result
 * of the run is copied into the run directory, every test in it becomes a name the report can cite, and the report
 * verifier reads that same copy again before it accepts a PASS that cites a trace. A test that is missing from the
 * result, or did not pass, cannot support a PASS.
 */

export const BROWSER_RESULT_FILE = 'browser/results.json';

const BrowserTestSchema = Schema.Struct({
  /** The target the test ran on. */
  project: Schema.String,
  /** When the test ran, in milliseconds since the epoch; unstated for a test that never started. */
  ran: Schema.optionalKey(Schema.Struct({ fromMs: Schema.Finite, toMs: Schema.Finite })),
  status: Schema.Literals(['failed', 'flaky', 'passed', 'skipped']),
  /** The test's title path: file, groups and the test's own title. */
  test: Schema.String,
  /** The path of the trace page the run kept of the test. */
  trace: Schema.optionalKey(Schema.String),
});
/** One test of a browser run, as the report names it. */
export type BrowserTest = typeof BrowserTestSchema.Type;

const BrowserResultJson = Schema.fromJsonString(Schema.Struct({ tests: Schema.Array(BrowserTestSchema) }));
const encodeResult = Schema.encodeEffect(BrowserResultJson);

const STATUS_OF = {
  failed: 'failed',
  flaky: 'flaky',
  interrupted: 'failed',
  passed: 'passed',
  skipped: 'skipped',
  'timed-out': 'failed',
} as const satisfies Record<FinishedRun['report']['run']['results'][number]['status'], BrowserTest['status']>;

type FinishedTest = FinishedRun['report']['run']['results'][number];
/** What the report reads of a finished run. */
interface EndedRun extends Pick<FinishedRun, 'projectRoot' | 'traces'> {
  readonly report: {
    readonly run: {
      readonly results: readonly (Pick<
        FinishedTest,
        'file' | 'id' | 'selected' | 'status' | 'targetId' | 'titlePath'
      > & { readonly attempts: readonly Pick<FinishedTest['attempts'][number], 'durationMs' | 'startedAt'>[] })[];
    };
  };
}

/** Each selected test of a finished run: when its first attempt ran, how it ended and the trace page kept of it. */
export const testsOfRun = (run: EndedRun, path: Path.Path) =>
  run.report.run.results
    .filter(({ selected }) => selected)
    .map(({ attempts, file, id, status, targetId, titlePath }): BrowserTest => {
      const [first] = attempts;
      const trace = Option.fromUndefinedOr(run.traces.get(id)).pipe(
        Option.map((page) => path.resolve(run.projectRoot, page)),
      );
      const ran = Option.fromUndefinedOr(first).pipe(
        Option.map(({ durationMs, startedAt }) => {
          const fromMs = DateTime.toEpochMillis(DateTime.makeUnsafe(startedAt));
          return { fromMs, toMs: fromMs + durationMs };
        }),
      );
      return {
        project: targetId,
        status: STATUS_OF[status],
        test: [path.basename(file), ...titlePath].join(' › '),
        ...Record.getSomes({ ran }),
        ...Record.getSomes({ trace }),
      };
    });

/** The runner takes promises: this is where its reporter enters Effect. */
const reporterRuntime = ManagedRuntime.make(Path.layer);

/** Writes what the report reads of a finished browser run: each test, when it ran, how it ended and its trace page. */
export const browserResultReporter = (file: string): Reporter => ({
  name: 'browser-result',
  reportFiles: (run) =>
    reporterRuntime.runPromise(
      Effect.gen(function* resultFile() {
        const path = yield* Path.Path;
        return [{ content: yield* encodeResult({ tests: testsOfRun(run, path) }), path: file }];
      }),
    ),
});

/** The name of a test in a report: the target it ran on and its title path. */
export const browserTestName = ({ project, test }: Pick<BrowserTest, 'project' | 'test'>): string =>
  `[${project}] ${test}`;

/** Every test of a browser result, or nothing when the text is not one. */
export const browserTestsOf = (resultText: string): Option.Option<readonly BrowserTest[]> =>
  Schema.decodeUnknownOption(BrowserResultJson)(resultText).pipe(Option.map(({ tests }) => tests));

/** Whether a file is the trace page the run kept of a test that ended so. */
export const isTracePage = (page: string, { project, testStatus }: Pick<BrowserArtifact, 'project' | 'testStatus'>) =>
  page.startsWith(testStatus === 'passed' ? '# ✓ ' : '# ✗ ') && page.includes(` · target \`${project}\` · `);

type BrowserArtifact = Extract<Artifact, { readonly kind: 'BROWSER_TRACE' }>;

/** A test of the run with the trace a row may cite. A test with no trace has nothing to cite. */
export interface IngestedTest {
  readonly artifact: Option.Option<Artifact>;
  readonly test: BrowserTest;
}

/**
 * Writes the browser tests of the run and copies their trace pages into the run directory, and returns the tests with the
 * artifacts a browser row may cite. The written result is the one the verifier reads.
 */
export const ingestBrowserResult = Effect.fn('StorefrontAcceptance.ingestBrowserResult')(function* ingest(
  directory: string,
  tests: readonly BrowserTest[],
  /** Rewrites every retained text; the run uses it to keep no secret and to name no directory of its machine. */
  retained: (text: string) => string = (text) => text,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.join(directory, 'browser', 'traces'), { recursive: true }).pipe(Effect.orDie);
  const ingestTest = Effect.fnUntraced(function* ingestTest({ trace, ...test }: BrowserTest, index: number) {
    const page = trace === undefined ? Option.none() : yield* fileSystem.readFileString(trace).pipe(Effect.option);
    if (Option.isNone(page)) {
      return { artifact: Option.none(), test } satisfies IngestedTest;
    }
    const file = `browser/traces/${String(index + 1).padStart(3, '0')}.md`;
    const bytes = new TextEncoder().encode(retained(page.value));
    yield* fileSystem.writeFile(path.join(directory, file), bytes).pipe(Effect.orDie);
    return {
      artifact: Option.some<Artifact>({
        file,
        kind: 'BROWSER_TRACE',
        project: test.project,
        sha256: yield* sha256OfBytes(bytes),
        test: test.test,
        testStatus: test.status === 'passed' ? 'passed' : 'failed',
      }),
      // The copy the verifier reads names the trace where it now is, and no directory of the machine that made it.
      test: { ...test, trace: file },
    } satisfies IngestedTest;
  });
  const ingested = yield* Effect.forEach(tests, ingestTest, { concurrency: 1 });
  const copy = yield* encodeResult({ tests: ingested.map(({ test }) => test) }).pipe(Effect.orDie);
  yield* fileSystem.writeFileString(path.join(directory, BROWSER_RESULT_FILE), retained(copy)).pipe(Effect.orDie);
  return ingested;
});
