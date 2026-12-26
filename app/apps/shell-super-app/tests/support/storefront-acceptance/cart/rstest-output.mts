import { Option, Schema } from 'effect';

/*
 * The results of a test run, read from the JSON a runner prints: the title and the verdict of every test, by file. A
 * bullet's evidence `file + title` resolves against these, so it stands on a result of the run and never on the existence
 * of a file. `--reporter json` of Rstest prints one document on stdout; Playwright's `--reporter=json` prints its own.
 * A runner's other output (logs of the tests, warnings of Node) may surround the document, so it is found by its first
 * key and by balanced braces, and a run that printed none is no result at all.
 */

export type SuiteOutcome = ReadonlyMap<string, 'FAIL' | 'PASS'>;
/** The outcomes of one run by the file the run reports, relative to the folder it ran in. */
export type FileOutcomes = ReadonlyMap<string, SuiteOutcome>;

/** The title a file gets when it did not load or hold no test that ran: the file fails, whatever it was asked for. */
export const FILE_FAILED = '(the file failed to load or run)';

const RSTEST_START = '{\n  "tool": "rstest"';
const PLAYWRIGHT_START = '{\n  "config"';

/** The first JSON object that starts with `marker`, cut out by balanced braces; none when it is cut off. */
const documentAfter = (output: string, marker: string): Option.Option<string> => {
  const start = output.indexOf(marker);
  if (start === -1) {
    return Option.none();
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < output.length; index += 1) {
    const char = output.charAt(index);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return Option.some(output.slice(start, index + 1));
      }
    }
  }
  return Option.none();
};

const RstestFileSchema = Schema.Struct({
  errors: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  results: Schema.optionalKey(Schema.Array(Schema.Struct({ fullName: Schema.String, status: Schema.String }))),
  status: Schema.String,
  testPath: Schema.String,
});
const RstestDocumentSchema = Schema.Struct({ files: Schema.Array(RstestFileSchema) });

const settle = (outcome: Map<string, 'FAIL' | 'PASS'>, title: string, passed: boolean) => {
  // A title that ran twice (two projects, a retry) passes only when every run did.
  outcome.set(title, passed && outcome.get(title) !== 'FAIL' ? 'PASS' : 'FAIL');
};

/** The results of an Rstest run printed by `--reporter json`: skipped and todo tests prove nothing and are left out. */
export const parseRstestJson = (output: string): FileOutcomes => {
  const files = new Map<string, Map<string, 'FAIL' | 'PASS'>>();
  const decoded = documentAfter(output, RSTEST_START).pipe(
    Option.flatMap((text) => Schema.decodeUnknownOption(Schema.fromJsonString(RstestDocumentSchema))(text)),
  );
  if (Option.isNone(decoded)) {
    return files;
  }
  for (const file of decoded.value.files) {
    const outcome = files.get(file.testPath) ?? new Map<string, 'FAIL' | 'PASS'>();
    files.set(file.testPath, outcome);
    for (const result of file.results ?? []) {
      if (result.status === 'pass' || result.status === 'fail') {
        settle(outcome, result.fullName, result.status === 'pass');
      }
    }
    if (file.status === 'fail' && !(file.results ?? []).some(({ status }) => status === 'fail')) {
      settle(outcome, FILE_FAILED, false);
    }
  }
  return files;
};

interface PlaywrightSuite {
  readonly file?: string | undefined;
  readonly specs?: readonly PlaywrightSpec[] | undefined;
  readonly suites?: readonly PlaywrightSuite[] | undefined;
  readonly title: string;
}
interface PlaywrightSpec {
  readonly file?: string | undefined;
  readonly tests: readonly { readonly status: string }[];
  readonly title: string;
}
const PlaywrightSuiteSchema: Schema.Codec<PlaywrightSuite> = Schema.Struct({
  file: Schema.optionalKey(Schema.String),
  specs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        file: Schema.optionalKey(Schema.String),
        tests: Schema.Array(Schema.Struct({ status: Schema.String })),
        title: Schema.String,
      }),
    ),
  ),
  suites: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<PlaywrightSuite> => PlaywrightSuiteSchema))),
  title: Schema.String,
});
const PlaywrightDocumentSchema = Schema.Struct({ suites: Schema.Array(PlaywrightSuiteSchema) });

/**
 * The results of a Playwright run printed by `--reporter=json`. A spec runs once in each project (JavaScript on and
 * off): it passes only when every run of it did. `testDirectory` is put before the file names, which Playwright reports
 * relative to its test directory.
 */
export const parsePlaywrightJson = (output: string, testDirectory: string): FileOutcomes => {
  const files = new Map<string, Map<string, 'FAIL' | 'PASS'>>();
  const decoded = documentAfter(output, PLAYWRIGHT_START).pipe(
    Option.flatMap((text) => Schema.decodeUnknownOption(Schema.fromJsonString(PlaywrightDocumentSchema))(text)),
  );
  if (Option.isNone(decoded)) {
    return files;
  }
  const visit = (suite: PlaywrightSuite, file: string, titles: readonly string[]) => {
    for (const spec of suite.specs ?? []) {
      const path = `${testDirectory}/${spec.file ?? file}`;
      const outcome = files.get(path) ?? new Map<string, 'FAIL' | 'PASS'>();
      files.set(path, outcome);
      const ran = spec.tests.filter(({ status }) => status !== 'skipped');
      if (ran.length > 0) {
        settle(
          outcome,
          [...titles, spec.title].join(' > '),
          ran.every(({ status }) => status === 'expected' || status === 'flaky'),
        );
      }
    }
    for (const child of suite.suites ?? []) {
      visit(child, child.file ?? file, child.file === undefined ? [...titles, child.title] : titles);
    }
  };
  for (const suite of decoded.value.suites) {
    visit(suite, suite.file ?? suite.title, []);
  }
  return files;
};
