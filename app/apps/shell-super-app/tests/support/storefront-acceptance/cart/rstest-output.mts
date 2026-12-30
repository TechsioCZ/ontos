import { Option, Schema } from 'effect';

/*
 * The results of a test run, read from the JSON a runner prints: the title and the verdict of every test, by file. A
 * bullet's evidence `file + title` resolves against these, so it stands on a result of the run and never on the existence
 * of a file. `--reporter json` of Rstest prints one document on stdout, that of E2E another.
 * A runner's other output (logs of the tests, warnings of Node) may surround the document, so it is found by its first
 * key and by balanced braces, and a run that printed none is no result at all.
 */

export type SuiteOutcome = ReadonlyMap<string, 'FAIL' | 'PASS'>;
/** The outcomes of one run by the file the run reports, relative to the folder it ran in. */
export type FileOutcomes = ReadonlyMap<string, SuiteOutcome>;

/** The title a file gets when it did not load or hold no test that ran: the file fails, whatever it was asked for. */
export const FILE_FAILED = '(the file failed to load or run)';

const RSTEST_START = '{\n  "tool": "rstest"';
const E2E_START = '{\n  "schemaVersion"';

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
  // A title that ran twice (two projects or targets, a retry) passes only when every run did.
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

const E2eDocumentSchema = Schema.Struct({
  run: Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        file: Schema.String,
        kind: Schema.String,
        status: Schema.String,
        titlePath: Schema.Array(Schema.String),
      }),
    ),
  }),
});

/**
 * The results of an E2E run printed by `--reporter json`, by the file relative to the package. The document lists every
 * test of the configuration once per target, those the command did not select as skipped, so skipped tests are left out.
 */
export const parseE2eJson = (output: string): FileOutcomes => {
  const files = new Map<string, Map<string, 'FAIL' | 'PASS'>>();
  const decoded = documentAfter(output, E2E_START).pipe(
    Option.flatMap((text) => Schema.decodeUnknownOption(Schema.fromJsonString(E2eDocumentSchema))(text)),
  );
  if (Option.isNone(decoded)) {
    return files;
  }
  for (const { file, kind, status, titlePath } of decoded.value.run.results) {
    if (kind === 'test' && status !== 'skipped') {
      const outcome = files.get(file) ?? new Map<string, 'FAIL' | 'PASS'>();
      files.set(file, outcome);
      settle(outcome, titlePath.join(' > '), status === 'passed');
    }
  }
  return files;
};
