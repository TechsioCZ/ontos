import { DateTime, Effect, FileSystem, Match, Option, Path, Schema } from 'effect';

import { answeredRead } from './callers.ts';
import { sha256OfBytes } from './digest.ts';
import { ExchangeSchema, redactText } from './exchange.ts';
import type { Exchange } from './exchange.ts';
import { PLAYWRIGHT_RESULT_FILE, browserTestName, browserTestsOf } from './playwright.ts';
import type { BrowserTest } from './playwright.ts';
import { substitutionsOfFixtures } from './fixtures.ts';
import type { RunnerDefect, ScenarioResult } from './runner.ts';
import { EvidenceExpectationSchema, ScenarioOutcomeSchema } from './scenario.ts';
import type {
  Artifact,
  EvidenceExpectation,
  ScenarioDefinition,
  ScenarioOutcome,
  ScenarioStatus,
  UpstreamKey,
} from './scenario.ts';
import type { UpstreamFinding } from './upstream.ts';

/*
 * The report of one run, and the only way to emit it. A report row is a registry row plus its outcome. The outcome
 * schema already makes a PASS or FAIL unconstructible without artifacts and checks; `verifyReport` goes further and
 * trusts nothing the report states about itself. The rows are exactly the registry's, as the registry declares them;
 * upstream blocks, substituted seeds and the summary are recomputed; and every cited artifact is opened. The file must
 * exist and hash to the digest the row states; an exchange must decode, belong to this row and have reached the side it
 * names. A page a PASS cites as served was answered for by an owner. A PASS needs, for every expectation of the registry row, an artifact of its own that meets it: side, method,
 * path, host and status, or the zip trace of a passed browser test of the row, attached by that test. `writeReport`
 * verifies first and refuses to write a report that does not hold.
 */

const declaredFields = {
  evidence: Schema.Array(EvidenceExpectationSchema),
  family: Schema.String,
  id: Schema.String,
  issues: Schema.Array(Schema.Int),
  kind: Schema.String,
  owners: Schema.Array(Schema.String),
  route: Schema.String,
  title: Schema.String,
};
/** What a row states of its registry definition, which the verifier compares with the registry itself. */
const sameDeclaration = Schema.toEquivalence(Schema.Struct(declaredFields));
const ReportRowSchema = Schema.Struct({ ...declaredFields, outcome: ScenarioOutcomeSchema });

export const ReportSchema = Schema.Struct({
  defects: Schema.Array(Schema.Struct({ id: Schema.String, message: Schema.String })),
  metadata: Schema.Struct({
    /** Everything a reader needs to reproduce the run: commit, build, environment, scope and the capabilities found. */
    capabilities: Schema.Record(Schema.String, Schema.String),
    deployments: Schema.Array(Schema.String),
    environment: Schema.Record(Schema.String, Schema.String),
    generatedAt: Schema.DateTimeUtcFromString,
    revision: Schema.String,
    runName: Schema.String,
    /** The owner seeds this run wrote or read by SQL because the owner publishes no operation for them. */
    substitutions: Schema.Record(Schema.String, Schema.String),
  }),
  rows: Schema.Array(ReportRowSchema),
  summary: Schema.Record(Schema.String, Schema.Int),
});
export type Report = typeof ReportSchema.Type;

export interface ReportMetadataInput {
  readonly capabilities: Readonly<Record<string, string>>;
  readonly deployments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly generatedAt: DateTime.Utc;
  readonly revision: string;
  readonly runName: string;
  readonly substitutions: Readonly<Record<string, string>>;
}

const STATUSES: readonly ScenarioStatus[] = ['PASS', 'FAIL', 'NOT_RUN', 'BLOCKED_UPSTREAM'];
const TOTAL = 'TOTAL';

const summaryOfStatuses = (statuses: readonly ScenarioStatus[]) =>
  Object.fromEntries([
    ...STATUSES.map((status) => [status, statuses.filter((found) => found === status).length] as const),
    [TOTAL, statuses.length],
  ]);

const declarationOf = (definition: ScenarioDefinition) => ({
  evidence: definition.evidence,
  family: definition.family,
  id: definition.id,
  issues: definition.issues,
  kind: definition.kind,
  owners: definition.owners,
  route: definition.route,
  title: definition.title,
});

export const buildReport = (
  metadata: ReportMetadataInput,
  results: readonly ScenarioResult[],
  defects: readonly RunnerDefect[],
): Report => ({
  defects: defects.map(({ id, message }) => ({ id, message })),
  metadata,
  rows: results.map(({ definition, outcome }) => ({ ...declarationOf(definition), outcome })),
  summary: summaryOfStatuses(results.map(({ outcome }) => outcome.status)),
});

/** What the run itself knows, against which the report is verified: never what the report states of itself. */
export interface ReportExpectations {
  readonly registry: readonly ScenarioDefinition[];
  /** A report without the commit it ran on is no evidence: required in CI, where a revision always exists. */
  readonly requireRevision?: boolean | undefined;
  /** What the run reached: each deployment's loopback port and approved hosts, and the port of the edge. */
  readonly targets: {
    readonly deployments: readonly { readonly hosts: readonly string[]; readonly port: number }[];
    readonly edgePort: number;
  };
  readonly upstream: ReadonlyMap<UpstreamKey, UpstreamFinding>;
}
type Targets = ReportExpectations['targets'];

const artifactsOf = (outcome: ScenarioOutcome): readonly Artifact[] =>
  Match.value(outcome).pipe(
    Match.discriminator('status')('PASS', 'FAIL', ({ artifacts }) => artifacts),
    Match.orElse((): readonly Artifact[] => []),
  );

const decodeExchange = Schema.decodeUnknownEffect(Schema.fromJsonString(ExchangeSchema));
/** The local file header every zip archive starts with. */
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];

type ReportRow = Report['rows'][number];

interface ReportProblem {
  readonly code:
    | 'artifact_missing'
    | 'artifact_reused'
    | 'blocked_owner'
    | 'browser_result_missing'
    | 'browser_status_mismatch'
    | 'browser_test_failed'
    | 'browser_test_missing'
    | 'contradictory_answers'
    | 'declaration_mismatch'
    | 'digest_mismatch'
    | 'duplicate_row'
    | 'empty_body'
    | 'foreign_browser_test'
    | 'foreign_exchange'
    | 'invalid_bundle'
    | 'invalid_document'
    | 'invalid_exchange'
    | 'invalid_health'
    | 'invalid_revision'
    | 'invalid_zip'
    | 'missing_evidence'
    | 'missing_location'
    | 'missing_row'
    | 'owner_read_missing'
    | 'secret_exposed'
    | 'seed_mismatch'
    | 'summary_mismatch'
    | 'unattached_trace'
    | 'unblocked_owner'
    | 'unknown_row'
    | 'wrong_target';
  readonly expectation: EvidenceExpectation | undefined;
  readonly message: string;
  readonly rowId: string | undefined;
}

const problem = (
  code: ReportProblem['code'],
  rowId: string | undefined,
  message: string,
  expectation?: EvidenceExpectation,
): ReportProblem => ({ code, expectation, message, rowId });

/** An artifact the verifier opened: what is wrong with the file itself, and what it holds. */
interface OpenedArtifact {
  readonly artifact: Artifact;
  readonly exchange: Option.Option<Exchange>;
  readonly problems: readonly ReportProblem[];
}

/** Opens one cited artifact: the file exists, hashes to its digest and, for an exchange, decodes. */
const openArtifact = Effect.fn('StorefrontAcceptance.openArtifact')(function* open(
  directory: string,
  row: ReportRow,
  artifact: Artifact,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bytes = yield* fileSystem.readFile(path.join(directory, artifact.file)).pipe(Effect.option);
  if (Option.isNone(bytes)) {
    return {
      artifact,
      exchange: Option.none<Exchange>(),
      problems: [problem('artifact_missing', row.id, `${row.id}: artifact ${artifact.file} does not exist`)],
    } satisfies OpenedArtifact;
  }
  if ((yield* sha256OfBytes(new Uint8Array(bytes.value))) !== artifact.sha256) {
    return {
      artifact,
      exchange: Option.none<Exchange>(),
      problems: [problem('digest_mismatch', row.id, `${row.id}: artifact ${artifact.file} does not match its digest`)],
    } satisfies OpenedArtifact;
  }
  if (artifact.kind === 'BROWSER_TRACE') {
    const zip = ZIP_SIGNATURE.every((byte, index) => bytes.value[index] === byte);
    return {
      artifact,
      exchange: Option.none<Exchange>(),
      problems: zip
        ? []
        : [problem('invalid_zip', row.id, `${row.id}: artifact ${artifact.file} is not a zip archive`)],
    } satisfies OpenedArtifact;
  }
  const decoded = yield* decodeExchange(new TextDecoder().decode(bytes.value)).pipe(Effect.option);
  if (Option.isNone(decoded)) {
    return {
      artifact,
      exchange: Option.none<Exchange>(),
      problems: [
        problem('invalid_exchange', row.id, `${row.id}: artifact ${artifact.file} is not a recorded HTTP exchange`),
      ],
    } satisfies OpenedArtifact;
  }
  const own =
    decoded.value.scenario === row.id && artifact.file.startsWith(`exchanges/${row.id}-`)
      ? []
      : [
          problem(
            'foreign_exchange',
            row.id,
            `${row.id}: artifact ${artifact.file} is the exchange of ${decoded.value.scenario}, not of this row`,
          ),
        ];
  return { artifact, exchange: Option.some(decoded.value), problems: own } satisfies OpenedArtifact;
});

/** The tests of the Playwright result copied into the run directory; none when the run ingested no result. */
const readBrowserTests = Effect.fn('StorefrontAcceptance.readBrowserTests')(function* read(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fileSystem.readFileString(path.join(directory, PLAYWRIGHT_RESULT_FILE)).pipe(Effect.option);
  return text.pipe(Option.flatMap((content) => browserTestsOf(content)));
});

const describeExpectation = (expectation: EvidenceExpectation): string =>
  expectation.kind === 'TRACE'
    ? `a trace of a passed browser test (${expectation.label})`
    : `a ${expectation.origin} exchange (${expectation.label}): ${expectation.conditional === true ? 'conditional ' : ''}${expectation.method} ${expectation.path}${expectation.host === 'UNAPPROVED' ? ' on an unapproved host' : ''}, status ${expectation.statuses.join(' or ')}${expectation.injected === true ? ' under an injected fault' : ''}`;

const headerOf = (headers: Exchange['request']['headers'], name: string) =>
  headers.find(([header]) => header.toLowerCase() === name)?.[1] ?? '';

const isConditional = ({ request }: Exchange) =>
  headerOf(request.headers, 'if-none-match') !== '' || headerOf(request.headers, 'if-modified-since') !== '';

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const HEALTH_PATH = '/health';

/** What a deployment answer lacks to be what its status says: a PASS stands on no such answer. */
const hollownessOf = ({ request, response }: Exchange): Option.Option<ReportProblem> => {
  if (REDIRECTS.has(response.status)) {
    return headerOf(response.headers, 'location') === ''
      ? Option.some(problem('missing_location', undefined, 'redirects without a Location'))
      : Option.none();
  }
  if (response.status !== 200 || request.method !== 'GET') {
    return Option.none();
  }
  if (response.bodyBytes === 0) {
    return Option.some(problem('empty_body', undefined, 'answers 200 with no body'));
  }
  const contentType = headerOf(response.headers, 'content-type');
  const document = contentType.startsWith('text/html');
  if (request.path.startsWith('/static/')) {
    return document ? Option.some(problem('invalid_bundle', undefined, 'is not a built client file')) : Option.none();
  }
  if (request.path === HEALTH_PATH) {
    return document ? Option.some(problem('invalid_health', undefined, 'is not a health answer')) : Option.none();
  }
  return document ? Option.none() : Option.some(problem('invalid_document', undefined, 'is not an HTML document'));
};

const hollowProblems = (rowId: string, opened: readonly OpenedArtifact[]) =>
  opened.flatMap(({ artifact, exchange }) =>
    exchange.pipe(
      Option.filter(({ origin }) => origin === 'DEPLOYMENT'),
      Option.flatMap(hollownessOf),
      Option.match({
        onNone: () => [],
        onSome: (lack) => [problem(lack.code, rowId, `${rowId}: artifact ${artifact.file} ${lack.message}`)],
      }),
    ),
  );

/** Whether a deployment served a page: a `200` to GET or HEAD that is an HTML response outside health checks and static files. */
const servesPage = ({ request, response }: Exchange): boolean =>
  response.status === 200 &&
  (request.method === 'GET' || request.method === 'HEAD') &&
  headerOf(response.headers, 'content-type').startsWith('text/html') &&
  !request.path.startsWith('/static/') &&
  request.path !== HEALTH_PATH;

/** A rendered page must be attributable to one authenticated resource read, without any discovery or follow-up. */
const unownedProblems = (rowId: string, opened: readonly OpenedArtifact[]) =>
  opened.flatMap(({ artifact, exchange }) =>
    Option.exists(
      exchange,
      (answer) =>
        answer.origin === 'DEPLOYMENT' &&
        servesPage(answer) &&
        (answer.ownerCalls?.length !== 1 ||
          !answer.ownerCalls.every((call) => call.method === 'GET' && answeredRead(call))),
    )
      ? [
          problem(
            'owner_read_missing',
            rowId,
            `${rowId}: artifact ${artifact.file} requires exactly one successful storefront resource read`,
          ),
        ]
      : [],
  );

/** An exchange reached the side it names: a deployment of this run under that port, or the edge. */
const reachedItsSide = ({ origin, request }: Exchange, targets: Targets): boolean =>
  origin === 'EDGE' ? request.port === targets.edgePort : targets.deployments.some(({ port }) => port === request.port);

const meetsExchange = (
  expectation: Extract<EvidenceExpectation, { readonly kind: 'EXCHANGE' }>,
  exchange: Exchange,
  targets: Targets,
): boolean => {
  const approved = targets.deployments.some(
    ({ hosts, port }) => port === exchange.request.port && hosts.includes(exchange.request.host),
  );
  return (
    exchange.origin === expectation.origin &&
    reachedItsSide(exchange, targets) &&
    (expectation.origin === 'EDGE' || approved === (expectation.host !== 'UNAPPROVED')) &&
    exchange.request.method === expectation.method &&
    (expectation.conditional !== true || isConditional(exchange)) &&
    (expectation.injected !== true || exchange.injection !== undefined) &&
    new RegExp(expectation.path, 'u').test(exchange.request.path) &&
    expectation.statuses.includes(exchange.response.status)
  );
};

/** A test belongs to a row when a part of its title path is the row's id or starts with it. */
export const testsRow = (test: string, rowId: string) =>
  test.split(' › ').some((part) => part === rowId || part.startsWith(`${rowId} `));

const meetsTrace = (rowId: string, artifact: Artifact, tests: readonly BrowserTest[]): boolean => {
  if (artifact.kind !== 'BROWSER_TRACE' || artifact.testStatus !== 'passed' || !testsRow(artifact.test, rowId)) {
    return false;
  }
  const name = browserTestName(artifact);
  return tests.some((test) => browserTestName(test) === name && test.status === 'passed');
};

/**
 * Two answers of a deployment that contradict each other: one address, asked the same way (the same cookie or none),
 * with no validator and no fault, and two statuses.
 */
const contradicts = (left: Exchange, right: Exchange): boolean =>
  [left, right].every(
    (exchange) => exchange.origin === 'DEPLOYMENT' && exchange.injection === undefined && !isConditional(exchange),
  ) &&
  left.response.status !== right.response.status &&
  left.request.method === right.request.method &&
  left.request.port === right.request.port &&
  left.request.host === right.request.host &&
  left.request.path === right.request.path &&
  left.request.cookieSha256 === right.request.cookieSha256;

/** Whether every expectation can be given an artifact of its own, each agreeing with the ones already given. */
const assignable = (
  candidates: readonly (readonly OpenedArtifact[])[],
  agrees: (candidate: OpenedArtifact, given: OpenedArtifact) => boolean,
  given: readonly OpenedArtifact[] = [],
): boolean => {
  const [first, ...rest] = candidates;
  return (
    first === undefined ||
    first.some(
      (candidate) =>
        given.every((other) => agrees(candidate, other)) && assignable(rest, agrees, [...given, candidate]),
    )
  );
};

const ownArtifact = (candidate: OpenedArtifact, given: OpenedArtifact) =>
  candidate.artifact.file !== given.artifact.file;

const consistentAnswer = (candidate: OpenedArtifact, given: OpenedArtifact) =>
  ownArtifact(candidate, given) &&
  !Option.exists(candidate.exchange, (left) => Option.exists(given.exchange, (right) => contradicts(left, right)));

const unmetExpectations = (
  definition: ScenarioDefinition,
  opened: readonly OpenedArtifact[],
  tests: readonly BrowserTest[],
  targets: Targets,
): readonly ReportProblem[] => {
  const candidates = definition.evidence.map((expectation) => ({
    expectation,
    meeting: opened.filter(({ artifact, exchange, problems }) => {
      if (problems.length > 0) {
        return false;
      }
      return expectation.kind === 'TRACE'
        ? meetsTrace(definition.id, artifact, tests)
        : Option.isSome(exchange) && meetsExchange(expectation, exchange.value, targets);
    }),
  }));
  const unmet = candidates.flatMap(({ expectation, meeting }) =>
    meeting.length === 0
      ? [
          problem(
            'missing_evidence',
            definition.id,
            `${definition.id}: PASS has no cited artifact that is ${describeExpectation(expectation)}`,
            expectation,
          ),
        ]
      : [],
  );
  if (unmet.length > 0) {
    return unmet;
  }
  const meeting = candidates.map((candidate) => candidate.meeting);
  if (!assignable(meeting, ownArtifact)) {
    return [
      problem(
        'artifact_reused',
        definition.id,
        `${definition.id}: PASS cites one artifact for two of its expectations`,
      ),
    ];
  }
  return assignable(meeting, consistentAnswer)
    ? []
    : [
        problem(
          'contradictory_answers',
          definition.id,
          `${definition.id}: PASS is met only where one address is cited for two different answers`,
        ),
      ];
};

/** A trace a row cites must be of a test of the row, attached by it in the Playwright result, which agrees on it. */
const traceProblems = (
  row: ReportRow,
  opened: readonly OpenedArtifact[],
  tests: Option.Option<readonly BrowserTest[]>,
) =>
  opened.flatMap(({ artifact }) => {
    if (artifact.kind !== 'BROWSER_TRACE') {
      return [];
    }
    if (Option.isNone(tests)) {
      return [
        problem(
          'browser_result_missing',
          row.id,
          `${row.id}: cites browser test "${artifact.test}" but this run ingested no Playwright result`,
        ),
      ];
    }
    const listed = tests.value.find((test) => browserTestName(test) === browserTestName(artifact));
    if (listed === undefined) {
      return [
        problem(
          'browser_test_missing',
          row.id,
          `${row.id}: browser test "${artifact.test}" is not in the Playwright result of this run`,
        ),
      ];
    }
    const found: ReportProblem[] = [];
    if (!testsRow(artifact.test, row.id)) {
      found.push(
        problem(
          'foreign_browser_test',
          row.id,
          `${row.id}: browser test "${artifact.test}" is not a test of this row: no part of its title names it`,
        ),
      );
    }
    if (!listed.traces.includes(artifact.file)) {
      found.push(
        problem(
          'unattached_trace',
          row.id,
          `${row.id}: artifact ${artifact.file} was not attached by browser test "${artifact.test}"`,
        ),
      );
    }
    if (artifact.testStatus === 'passed' && listed.status !== 'passed') {
      found.push(
        problem(
          'browser_status_mismatch',
          row.id,
          `${row.id}: the Playwright result lists browser test "${artifact.test}" as ${listed.status}, not passed`,
        ),
      );
    } else if (row.outcome.status === 'PASS' && listed.status !== 'passed') {
      found.push(
        problem(
          'browser_test_failed',
          row.id,
          `${row.id}: PASS rests on browser test "${artifact.test}", which did not pass`,
        ),
      );
    }
    return found;
  });

/** What the run itself says of a row: blocked or not, and on which substituted seeds its world rests. */
const claimProblems = (row: ReportRow, definition: ScenarioDefinition, expected: ReportExpectations) => {
  const { outcome } = row;
  const blocked = definition.upstream.some((key) => expected.upstream.get(key)?.blocked === true);
  const found: ReportProblem[] = [];
  if (blocked && outcome.status !== 'BLOCKED_UPSTREAM') {
    found.push(
      problem(
        'blocked_owner',
        row.id,
        `${row.id}: an owner blocks this row in this run, so it cannot be ${outcome.status}`,
      ),
    );
  }
  if (!blocked && outcome.status === 'BLOCKED_UPSTREAM') {
    found.push(problem('unblocked_owner', row.id, `${row.id}: no owner blocks this row in this run`));
  }
  if (outcome.status === 'PASS' || outcome.status === 'FAIL') {
    const rests = substitutionsOfFixtures(definition.fixtures).toSorted().join(', ');
    if (outcome.substitutions.toSorted().join(', ') !== rests) {
      found.push(
        problem(
          'seed_mismatch',
          row.id,
          `${row.id}: the substituted seeds of this row are not the ones its fixtures rest on (${rests || 'none'})`,
        ),
      );
    }
  }
  return found;
};

const problemsOfRow = Effect.fn('StorefrontAcceptance.problemsOfRow')(function* problems(
  directory: string,
  row: ReportRow,
  definition: ScenarioDefinition,
  tests: Option.Option<readonly BrowserTest[]>,
  expected: ReportExpectations,
) {
  const opened: OpenedArtifact[] = [];
  for (const artifact of artifactsOf(row.outcome)) {
    opened.push(yield* openArtifact(directory, row, artifact));
  }
  const unreached = opened.flatMap(({ artifact, exchange }) =>
    Option.isSome(exchange) && !reachedItsSide(exchange.value, expected.targets)
      ? [
          problem(
            'wrong_target',
            row.id,
            `${row.id}: artifact ${artifact.file} says ${exchange.value.origin} but did not reach ${exchange.value.origin === 'EDGE' ? 'the edge' : 'a deployment'} of this run`,
          ),
        ]
      : [],
  );
  const found = [
    ...(sameDeclaration(row, declarationOf(definition))
      ? []
      : [problem('declaration_mismatch', row.id, `${row.id}: the row is not the one the registry declares`)]),
    ...claimProblems(row, definition, expected),
    ...opened.flatMap(({ problems: own }) => own),
    ...unreached,
    ...traceProblems(row, opened, tests),
  ];
  if (row.outcome.status !== 'PASS') {
    return found;
  }
  return [
    ...found,
    ...hollowProblems(row.id, opened),
    ...unownedProblems(row.id, opened),
    ...unmetExpectations(
      definition,
      opened,
      Option.getOrElse(tests, () => []),
      expected.targets,
    ),
  ];
});

const COMMIT = /^[0-9a-f]{40}$/u;

/** Problems that make a report untrustworthy; empty when every claim stands on a file that proves it. */
export const verifyReport = Effect.fn('StorefrontAcceptance.verifyReport')(function* verify(
  directory: string,
  report: Report,
  secrets: readonly string[],
  expected: ReportExpectations,
) {
  const problems: ReportProblem[] = [];
  const registry = new Map(expected.registry.map((definition) => [String(definition.id), definition]));
  const ids = new Set<string>();
  const tests = yield* readBrowserTests(directory);
  for (const row of report.rows) {
    if (ids.has(row.id)) {
      problems.push(problem('duplicate_row', row.id, `${row.id}: listed twice`));
    }
    ids.add(row.id);
    const definition = registry.get(row.id);
    if (definition === undefined) {
      problems.push(problem('unknown_row', row.id, `${row.id}: the registry has no such row`));
    } else {
      problems.push(...(yield* problemsOfRow(directory, row, definition, tests, expected)));
    }
  }
  for (const id of registry.keys()) {
    if (!ids.has(id)) {
      problems.push(problem('missing_row', id, `${id}: the registry row is missing from the report`));
    }
  }
  const counted = summaryOfStatuses(report.rows.map(({ outcome }) => outcome.status));
  for (const [key, count] of Object.entries(counted)) {
    if (report.summary[key] !== count) {
      problems.push(
        problem(
          'summary_mismatch',
          undefined,
          `the summary states ${key} ${report.summary[key] ?? 'nothing'}, the rows count ${count}`,
        ),
      );
    }
  }
  if (expected.requireRevision === true && !COMMIT.test(report.metadata.revision)) {
    problems.push(
      problem(
        'invalid_revision',
        undefined,
        `the report states the revision "${report.metadata.revision}", which is not a commit`,
      ),
    );
  }
  const text = JSON.stringify(report);
  for (const secret of secrets) {
    if (secret.length >= 6 && text.includes(secret)) {
      problems.push(problem('secret_exposed', undefined, 'the report text holds a secret of the run'));
    }
  }
  return problems;
});

const cell = (text: string) => text.replaceAll('|', String.raw`\|`).replaceAll('\n', ' ');

const citedFiles = (artifacts: readonly Artifact[]) => artifacts.map(({ file }) => `\`${file}\``).join(', ');
const issueList = (issues: readonly number[]) => issues.map((issue) => `#${issue}`).join(', ');

/** A PASS that stands on a world seeded by SQL says so, naming each seed. */
const substitutionNote = (substitutions: readonly string[]): string =>
  substitutions.length === 0 ? '' : `; rests on SUBSTITUTED owner seeds: ${substitutions.join(', ')}`;

const reasonOf = (outcome: ScenarioOutcome): string =>
  Match.value(outcome).pipe(
    Match.discriminators('status')({
      BLOCKED_UPSTREAM: ({ evidence, operation, ownerIssues }) => {
        const how = evidence.kind === 'OPENAPI_ABSENT' ? 'checked in this run' : 'declared by the plan, no probe';
        return `${operation}; owner ${issueList(ownerIssues)}; ${how}: ${evidence.detail}`;
      },
      FAIL: ({ artifacts, violations }) => `${violations.join('; ')} (${citedFiles(artifacts)})`,
      NOT_RUN: ({ reason }) => reason,
      PASS: ({ artifacts, checks, substitutions }) =>
        `${checks.length} check(s) held on ${artifacts.length} artifact(s): ${citedFiles(artifacts)}${substitutionNote(substitutions)}`,
    }),
    Match.exhaustive,
  );

const summaryOf = (report: Report, key: string) => report.summary[key] ?? 0;

export const renderMarkdown = (report: Report): string => {
  const { metadata } = report;
  const lines = [
    `# D25 composed acceptance run ${metadata.runName}`,
    '',
    `Generated ${DateTime.formatIso(metadata.generatedAt)} from \`${metadata.revision}\`.`,
    '',
    '## Result',
    '',
    `PASS ${summaryOf(report, 'PASS')} · FAIL ${summaryOf(report, 'FAIL')} · NOT_RUN ${summaryOf(report, 'NOT_RUN')} · BLOCKED_UPSTREAM ${summaryOf(report, 'BLOCKED_UPSTREAM')} · total ${summaryOf(report, TOTAL)}.`,
    '',
    'A mock-only or owner-only run is never a composed PASS; a PASS below stands on the recorded exchanges it cites, each of the side its row declares.',
    '',
    `${report.rows.filter(({ outcome }) => outcome.status === 'PASS' && outcome.substitutions.length > 0).length} of ${summaryOf(report, 'PASS')} PASS row(s) rest on a world seeded by substituted owner SQL (listed below).`,
    '',
    '## Environment',
    '',
    ...Object.entries(metadata.environment).map(([key, value]) => `- ${key}: ${value}`),
    ...(metadata.deployments.length === 0
      ? []
      : ['', '## Deployments', '', ...metadata.deployments.map((entry) => `- ${entry}`)]),
    '',
    '## Substituted owner seeds',
    '',
    ...Object.entries(metadata.substitutions).map(([key, value]) => `- \`${key}\`: ${value}`),
    '',
    '## Features found in the tree',
    '',
    ...Object.entries(metadata.capabilities).map(([key, value]) => `- \`${key}\`: ${value}`),
    '',
    '## Scenarios',
    '',
    '| ID | Status | Scenario | Route | Lanes | Issues | Reason or evidence |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.rows.map(
      (row) =>
        `| ${row.id} | ${row.outcome.status} | ${cell(row.title)} | ${cell(row.route)} | ${row.owners.join(', ')} | ${issueList(row.issues)} | ${cell(reasonOf(row.outcome))} |`,
    ),
    ...(report.defects.length === 0
      ? []
      : [
          '',
          '## Runner defects',
          '',
          ...report.defects.map(({ id, message }) => `- ${id}: ${message.split('\n')[0] ?? ''}`),
        ]),
    '',
  ];
  return lines.join('\n');
};

const PROBLEMS_FILE = 'problems.txt';

/** Verifies the report against its files, then writes `report.json` and `report.md` beside them. */
export const writeReport = Effect.fn('StorefrontAcceptance.writeReport')(function* write(
  directory: string,
  report: Report,
  secrets: readonly string[],
  expected: ReportExpectations,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const problems = (yield* verifyReport(directory, report, secrets, expected)).map(({ message }) => message);
  if (problems.length > 0) {
    // Every problem, one a line: the message of the refusal is cut short where the test runner prints it.
    yield* fileSystem
      .writeFileString(path.join(directory, PROBLEMS_FILE), `${redactText(problems.join('\n'), secrets)}\n`)
      .pipe(Effect.orDie);
    return yield* Effect.die(`The report does not hold, see ${PROBLEMS_FILE}: ${problems.join('; ')}`);
  }
  const json = yield* Schema.encodeEffect(Schema.fromJsonString(ReportSchema))(report).pipe(Effect.orDie);
  yield* fileSystem.writeFileString(path.join(directory, 'report.json'), `${json}\n`).pipe(Effect.orDie);
  yield* fileSystem.writeFileString(path.join(directory, 'report.md'), renderMarkdown(report)).pipe(Effect.orDie);
  return report;
});
