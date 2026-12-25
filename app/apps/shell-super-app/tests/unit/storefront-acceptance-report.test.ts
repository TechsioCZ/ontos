import { NodeServices } from '@effect/platform-node';
import { DateTime, Effect, Exit, FileSystem, Schema } from 'effect';
import type { Path } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { sha256Hex } from '../support/storefront-acceptance/digest.ts';
import { substitutionsOfFixtures } from '../support/storefront-acceptance/fixtures.ts';
import { PLAYWRIGHT_RESULT_FILE, browserTestName } from '../support/storefront-acceptance/playwright.ts';
import { buildReport, renderMarkdown, verifyReport, writeReport } from '../support/storefront-acceptance/report.ts';
import {
  ScenarioDefinitionSchema,
  blockedUpstream,
  check,
  failed,
  notRun,
  passed,
} from '../support/storefront-acceptance/scenario.ts';
import type { Artifact, EvidenceExpectation, ScenarioDefinition } from '../support/storefront-acceptance/scenario.ts';
import { scenarioRegistry } from '../support/storefront-acceptance/scenarios.ts';

const deploymentExpectation: EvidenceExpectation = {
  kind: 'EXCHANGE',
  label: 'a page of the deployment',
  method: 'GET',
  origin: 'DEPLOYMENT',
  path: '^/',
  statuses: [200],
};
const edgeExpectation: EvidenceExpectation = {
  kind: 'EXCHANGE',
  label: 'a read of the edge',
  method: 'GET',
  origin: 'EDGE',
  path: '^/storefront/v1/',
  statuses: [200, 404],
};
const traceExpectation: EvidenceExpectation = { kind: 'TRACE', label: 'the first visit in a browser' };

const definition = (id: string, evidence: readonly EvidenceExpectation[] = [deploymentExpectation]) =>
  Schema.decodeUnknownSync(ScenarioDefinitionSchema)({
    evidence,
    family: 'H',
    fixtures: [],
    id,
    issues: [1577],
    kind: 'HARNESS',
    owners: ['e0'],
    requires: [],
    route: 'GET /',
    title: `scenario ${id}`,
    upstream: [],
  });

const metadata = {
  capabilities: { 'c1.guard-wired': 'absent: x' },
  deployments: ['dep-multi'],
  environment: { node: 'test' },
  generatedAt: DateTime.makeUnsafe('2026-12-11T00:00:00.000Z'),
  revision: 'abc',
  runName: 'run-1',
  substitutions: { 'registry-sql': 'tables x, y' },
};

const held = [check('answers', true, '200', '200')];

const DEPLOYMENT_PORT = 4180;
const EDGE_PORT = 4100;
const targets = { deployments: [{ hosts: ['shop-cs.localhost'], port: DEPLOYMENT_PORT }], edgePort: EDGE_PORT };

type Headers = readonly (readonly [string, string])[];

interface ExchangeInput {
  readonly bodyBytes?: number;
  /** The digest the recorder keeps of a Cookie header, whose value it does not keep. */
  readonly cookieSha256?: string;
  readonly headers?: Headers;
  readonly host?: string;
  readonly injected?: boolean;
  readonly method?: string;
  readonly origin?: 'DEPLOYMENT' | 'EDGE';
  /** The statuses of the owner calls made while a deployment answered; `null` records none at all. */
  readonly ownerCalls?: readonly number[] | null;
  /** The path the owner calls asked; a list of Products where unstated. */
  readonly ownerPath?: string;
  readonly path?: string;
  readonly port?: number;
  readonly requestHeaders?: Headers;
  readonly scenario: string;
  readonly status?: number;
}

/** What a deployment states for its page and for a built client file. */
const contentTypeOf = (path: string): Headers => [
  ['content-type', path.startsWith('/static/') ? 'text/javascript; charset=utf-8' : 'text/html; charset=UTF-8'],
];

const ownerCallsOf = ({ origin, ownerCalls, ownerPath }: ExchangeInput) =>
  origin === 'EDGE' || ownerCalls === null
    ? undefined
    : (ownerCalls ?? [200]).map((status) => ({
        afterMs: 1,
        bodyExcerpt: 'ok',
        bodySha256: 'd'.repeat(64),
        method: 'GET',
        path: ownerPath ?? '/storefront/v1/products/%2Fcs%2Fproduct?host=shop.example.test',
        status,
      }));

const exchangeOf = (input: ExchangeInput) => {
  const origin = input.origin ?? 'DEPLOYMENT';
  const path = input.path ?? (origin === 'EDGE' ? '/storefront/v1/products' : '/');
  const port = input.port ?? (origin === 'EDGE' ? EDGE_PORT : DEPLOYMENT_PORT);
  return JSON.stringify({
    caller: 'the harness',
    note: 'a recorded read',
    // JSON leaves an undefined member out, so an exchange with no fault records none.
    injection: input.injected === true ? { fault: 'UNAVAILABLE', point: 'catalog' } : undefined,
    origin,
    ownerCalls: ownerCallsOf(input),
    request: {
      cookieSha256: input.cookieSha256,
      headers: input.requestHeaders ?? [],
      host: input.host ?? (origin === 'EDGE' ? `localhost:${port}` : 'shop-cs.localhost'),
      method: input.method ?? 'GET',
      path,
      port,
    },
    response: {
      bodyBytes: input.bodyBytes ?? 2,
      bodyExcerpt: 'ok',
      bodySha256: 'b'.repeat(64),
      chunks: [{ atMs: 1, bytes: 2 }],
      endAtMs: 2,
      firstByteAtMs: 1,
      headers: input.headers ?? contentTypeOf(path),
      status: input.status ?? 200,
    },
    scenario: input.scenario,
    startedAt: '2026-12-11T00:00:00.000Z',
  });
};

const withDirectory = <Value, Failure, Requirements>(
  inside: (directory: string) => Effect.Effect<Value, Failure, Requirements | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.scoped(
    Effect.gen(function* inDirectory() {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${directory}/exchanges`);
      yield* fileSystem.makeDirectory(`${directory}/playwright`);
      return yield* inside(directory);
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const store = (directory: string, name: string, text: string) =>
  Effect.gen(function* storeFile() {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(`${directory}/${name}`, text);
    return { file: name, kind: 'HTTP_EXCHANGE', sha256: yield* sha256Hex(text) } satisfies Artifact;
  });

/** Stores an exchange as the recorder would: under the id of the row that recorded it. */
const storeExchange = (
  directory: string,
  row: string,
  input: Omit<ExchangeInput, 'scenario'> & { readonly scenario?: string; readonly sequence?: number } = {},
) =>
  store(
    directory,
    `exchanges/${row}-${String(input.sequence ?? 1).padStart(3, '0')}.json`,
    exchangeOf({ ...input, scenario: input.scenario ?? row }),
  );

type Rows = Parameters<typeof buildReport>[1];
/** What a run is verified against: by default the registry is exactly the rows the report states. */
const expectedOf = (rows: Rows, overrides: Partial<Parameters<typeof verifyReport>[3]> = {}) => ({
  registry: [...new Map(rows.map(({ definition: row }) => [row.id, row])).values()],
  targets,
  upstream: new Map(),
  ...overrides,
});

const problemsOf = (directory: string, rows: Rows, overrides: Partial<Parameters<typeof verifyReport>[3]> = {}) =>
  verifyReport(directory, buildReport(metadata, rows, []), [], expectedOf(rows, overrides)).pipe(
    Effect.map((found) => found.join('\n')),
  );

it.effect('a PASS or FAIL cannot be built without an artifact, a check or (for FAIL) a violation', () =>
  Effect.sync(() => {
    const artifact: Artifact = { file: 'exchanges/a.json', kind: 'HTTP_EXCHANGE', sha256: 'c'.repeat(64) };
    expect(() => passed([], held)).toThrow();
    expect(() => passed([artifact], [])).toThrow();
    expect(() => passed([artifact], [check('x', false, 'a', 'b')])).toThrow();
    expect(() => failed([], held, ['x'])).toThrow();
    expect(() => failed([artifact], held, [])).toThrow();
    expect(passed([artifact], held).status).toBe('PASS');
    expect(() => passed([{ ...artifact, sha256: 'not-a-digest' }], held)).toThrow();
  }),
);

it.effect('NOT_RUN needs a reason and BLOCKED_UPSTREAM needs an operation, an owner issue and evidence', () =>
  Effect.sync(() => {
    expect(() => notRun('')).toThrow();
    expect(() =>
      blockedUpstream({ evidence: { detail: 'd', kind: 'DECLARED' }, operation: 'op', ownerIssues: [] }),
    ).toThrow();
    expect(() =>
      blockedUpstream({ evidence: { detail: '', kind: 'DECLARED' }, operation: 'op', ownerIssues: [1] }),
    ).toThrow();
    expect(
      blockedUpstream({ evidence: { detail: 'd', kind: 'OPENAPI_ABSENT' }, operation: 'op', ownerIssues: [451] })
        .status,
    ).toBe('BLOCKED_UPSTREAM');
  }),
);

it.effect(
  'a report whose PASS stands on a real exchange of the declared side verifies and is written with its markdown',
  () =>
    withDirectory((directory) =>
      Effect.gen(function* verified() {
        const artifact = yield* storeExchange(directory, 'H-01');
        const substituted = { ...definition('H-01'), fixtures: ['client-revoked'] };
        const rows: Rows = [
          { definition: substituted, outcome: passed([artifact], held, substitutionsOfFixtures(substituted.fixtures)) },
          { definition: definition('H-02'), outcome: notRun('waiting for c2.rendered-pages') },
          {
            definition: { ...definition('H-03'), upstream: ['category-public-read'] },
            outcome: blockedUpstream({
              evidence: { detail: 'checked', kind: 'OPENAPI_ABSENT' },
              operation: 'GET /x',
              ownerIssues: [451],
            }),
          },
        ];
        const report = buildReport(metadata, rows, []);
        const expected = expectedOf(rows, {
          upstream: new Map([['category-public-read', { blocked: true, evidence: { detail: 'd', kind: 'DECLARED' } }]]),
        });
        expect(report.summary).toMatchObject({ BLOCKED_UPSTREAM: 1, FAIL: 0, NOT_RUN: 1, PASS: 1, TOTAL: 3 });
        expect(yield* verifyReport(directory, report, [], expected)).toEqual([]);
        yield* writeReport(directory, report, [], expected);
        const fileSystem = yield* FileSystem.FileSystem;
        const markdown = yield* fileSystem.readFileString(`${directory}/report.md`);
        expect(markdown).toContain('| H-01 | PASS |');
        expect(markdown).toContain('SUBSTITUTED owner seeds: principals-and-bindings-sql, registry-sql, shell-doubles');
        expect(markdown).toContain('## Substituted owner seeds');
        expect(markdown).toContain('| H-03 | BLOCKED_UPSTREAM |');
        expect(markdown).toContain('#451');
        expect(renderMarkdown(report)).toBe(markdown);
      }),
    ),
);

it.effect('a report that cites a missing, altered or non-exchange artifact does not verify and is not written', () =>
  withDirectory((directory) =>
    Effect.gen(function* tampered() {
      const real = yield* storeExchange(directory, 'H-01');
      const missing: Artifact = { ...real, file: 'exchanges/none.json' };
      const altered = yield* storeExchange(directory, 'H-02');
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(`${directory}/exchanges/H-02-001.json`, `${exchangeOf({ scenario: 'H-02' })} `);
      const notAnExchange = yield* store(directory, 'exchanges/H-03-001.json', '{"hello":1}');
      const rows: Rows = [
        { definition: definition('H-01'), outcome: passed([missing], held) },
        { definition: definition('H-02'), outcome: passed([altered], held) },
        { definition: definition('H-03'), outcome: passed([notAnExchange], held) },
      ];
      const report = buildReport(metadata, rows, []);
      const problems = (yield* verifyReport(directory, report, [], expectedOf(rows))).join('\n');
      expect(problems).toContain('H-01: artifact exchanges/none.json does not exist');
      expect(problems).toContain('H-02: artifact exchanges/H-02-001.json does not match its digest');
      expect(problems).toContain('H-03: artifact exchanges/H-03-001.json is not a recorded HTTP exchange');
      const outcome = yield* Effect.exit(writeReport(directory, report, [], expectedOf(rows)));
      expect(Exit.isFailure(outcome)).toBe(true);
      expect(yield* fileSystem.exists(`${directory}/report.json`)).toBe(false);
      const listed = yield* fileSystem.readFileString(`${directory}/problems.txt`);
      expect(listed.trimEnd()).toBe(problems);
    }),
  ),
);

it.effect('a PASS may not cite the exchange of another row', () =>
  withDirectory((directory) =>
    Effect.gen(function* borrowed() {
      const ofOther = yield* storeExchange(directory, 'H-02');
      const problems = yield* problemsOf(directory, [
        { definition: definition('H-01'), outcome: passed([ofOther], held) },
      ]);
      expect(problems).toContain('H-01: artifact exchanges/H-02-001.json is the exchange of H-02, not of this row');
    }),
  ),
);

it.effect('a PASS may not cite an exchange file another row recorded under its own name', () =>
  withDirectory((directory) =>
    Effect.gen(function* renamed() {
      const forged = yield* store(directory, 'exchanges/H-01-001.json', exchangeOf({ scenario: 'H-02' }));
      expect(
        yield* problemsOf(directory, [{ definition: definition('H-01'), outcome: passed([forged], held) }]),
      ).toContain('is the exchange of H-02');
    }),
  ),
);

it.effect('a PASS that needs a deployment exchange is refused on owner-edge exchanges alone', () =>
  withDirectory((directory) =>
    Effect.gen(function* edgeOnly() {
      const edge = yield* storeExchange(directory, 'H-01', { origin: 'EDGE' });
      expect(
        yield* problemsOf(directory, [{ definition: definition('H-01'), outcome: passed([edge], held) }]),
      ).toContain('H-01: PASS has no cited artifact that is a DEPLOYMENT exchange (a page of the deployment)');
    }),
  ),
);

it.effect('a PASS is refused when the exchange has a status the row does not allow', () =>
  withDirectory((directory) =>
    Effect.gen(function* wrongStatus() {
      const failing = yield* storeExchange(directory, 'H-01', { status: 503 });
      expect(
        yield* problemsOf(directory, [{ definition: definition('H-01'), outcome: passed([failing], held) }]),
      ).toContain('PASS has no cited artifact that is a DEPLOYMENT exchange');
      const allowed = yield* storeExchange(directory, 'H-02', { origin: 'EDGE', status: 404 });
      expect(
        yield* problemsOf(directory, [
          { definition: definition('H-02', [edgeExpectation]), outcome: passed([allowed], held) },
        ]),
      ).toBe('');
    }),
  ),
);

it.effect('every expectation of a row needs its own exchange: one answer does not stand for two', () =>
  withDirectory((directory) =>
    Effect.gen(function* both() {
      const deployment = yield* storeExchange(directory, 'H-01');
      const rows = [
        {
          definition: definition('H-01', [deploymentExpectation, edgeExpectation]),
          outcome: passed([deployment], held),
        },
      ];
      expect(yield* problemsOf(directory, rows)).toContain('that is a EDGE exchange (a read of the edge)');
    }),
  ),
);

const playwrightResult = (status: 'expected' | 'flaky' | 'skipped' | 'unexpected') =>
  JSON.stringify({
    suites: [
      {
        specs: [
          {
            tests: [
              {
                projectName: 'chromium',
                results: [{ attachments: [{ name: 'trace', path: 'trace.zip' }] }],
                status,
              },
            ],
            title: 'H-01 first visit',
          },
        ],
        suites: [],
        title: 'storefront.spec.ts',
      },
    ],
  });

/** The first bytes of every zip archive. */
const ZIP = 'PK\u0003\u0004 trace';

const traceOf = (directory: string, testStatus: 'failed' | 'passed') =>
  Effect.gen(function* traceArtifact() {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(`${directory}/trace.zip`, ZIP);
    return {
      file: 'trace.zip',
      kind: 'BROWSER_TRACE',
      project: 'chromium',
      sha256: yield* sha256Hex(ZIP),
      test: 'storefront.spec.ts › H-01 first visit',
      testStatus,
    } satisfies Artifact;
  });

const browserRow = (artifact: Artifact) => [
  { definition: definition('H-01', [traceExpectation]), outcome: passed([artifact], held) },
];

it.effect('a browser PASS needs a trace of a test that the ingested Playwright result lists as passed', () =>
  withDirectory((directory) =>
    Effect.gen(function* browser() {
      const fileSystem = yield* FileSystem.FileSystem;
      const trace = yield* traceOf(directory, 'passed');
      expect(browserTestName(trace)).toBe('[chromium] storefront.spec.ts › H-01 first visit');

      expect(yield* problemsOf(directory, browserRow(trace))).toContain('this run ingested no Playwright result');

      yield* fileSystem.writeFileString(`${directory}/${PLAYWRIGHT_RESULT_FILE}`, playwrightResult('unexpected'));
      expect(yield* problemsOf(directory, browserRow(trace))).toContain('lists browser test');

      yield* fileSystem.writeFileString(`${directory}/${PLAYWRIGHT_RESULT_FILE}`, playwrightResult('skipped'));
      expect(yield* problemsOf(directory, browserRow(trace))).toContain('not passed');

      yield* fileSystem.writeFileString(
        `${directory}/${PLAYWRIGHT_RESULT_FILE}`,
        playwrightResult('expected').replace('first visit', 'another visit'),
      );
      expect(yield* problemsOf(directory, browserRow(trace))).toContain('is not in the Playwright result');

      yield* fileSystem.writeFileString(`${directory}/${PLAYWRIGHT_RESULT_FILE}`, playwrightResult('expected'));
      expect(yield* problemsOf(directory, browserRow(trace))).toBe('');
    }),
  ),
);

it.effect('a browser PASS cannot rest on a trace of a test that failed, or on no trace at all', () =>
  withDirectory((directory) =>
    Effect.gen(function* failedTrace() {
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(`${directory}/${PLAYWRIGHT_RESULT_FILE}`, playwrightResult('unexpected'));
      const trace = yield* traceOf(directory, 'failed');
      expect(yield* problemsOf(directory, browserRow(trace))).toContain('PASS rests on browser test');
      const exchange = yield* storeExchange(directory, 'H-01');
      expect(
        yield* problemsOf(directory, [
          { definition: definition('H-01', [traceExpectation]), outcome: passed([exchange], held) },
        ]),
      ).toContain('a trace of a passed browser test');
    }),
  ),
);

it.effect('a report without a commit is refused when a revision is required, and no secret may be in the report', () =>
  withDirectory((directory) =>
    Effect.gen(function* revision() {
      const artifact = yield* storeExchange(directory, 'H-01');
      const rows = [{ definition: definition('H-01'), outcome: passed([artifact], held) }];
      expect(yield* problemsOf(directory, rows, { requireRevision: true })).toContain('which is not a commit');
      const real = buildReport({ ...metadata, revision: 'a'.repeat(40) }, rows, []);
      expect(yield* verifyReport(directory, real, [], expectedOf(rows, { requireRevision: true }))).toEqual([]);
      const leakyRows: Rows = [{ definition: definition('H-01'), outcome: notRun('token s3cr3t-value leaked') }];
      const leaky = buildReport(metadata, leakyRows, []);
      expect((yield* verifyReport(directory, leaky, ['s3cr3t-value'], expectedOf(leakyRows))).join('\n')).toContain(
        'holds a secret of the run',
      );
    }),
  ),
);

it.effect('a row id cannot be listed twice', () =>
  withDirectory((directory) =>
    Effect.gen(function* twice() {
      const artifact = yield* storeExchange(directory, 'H-01');
      const row = { definition: definition('H-01'), outcome: passed([artifact], held) };
      expect(yield* problemsOf(directory, [row, row])).toContain('H-01: listed twice');
    }),
  ),
);

/*
 * The forgeries the independent review of the acceptance got a verifier to accept: each must be refused. The rows are
 * the registry's own, so a runner that records the wrong thing for one of them cannot pass it.
 */
const registered = (id: string): ScenarioDefinition => {
  const row = scenarioRegistry.find((entry) => entry.id === id);
  assert(row !== undefined, `No scenario ${id}`);
  return row;
};
const productPage = '/cs/cs-product/a-product';
const blocked = { blocked: true, evidence: { detail: 'declared', kind: 'DECLARED' } } as const;

/** What `verifyReport` says of one registry row that passed on these exchanges. */
const forgedRow = (directory: string, id: string, artifacts: readonly Artifact[]) => {
  const row = registered(id);
  return problemsOf(directory, [
    { definition: row, outcome: passed(artifacts, held, substitutionsOfFixtures(row.fixtures)) },
  ]);
};

it.effect('a Product page cannot be passed by a static file of an unrelated host', () =>
  withDirectory((directory) =>
    Effect.gen(function* unrelated() {
      const file = yield* storeExchange(directory, 'E1-01', {
        host: 'unrelated.example:9999',
        path: '/static/js/index.js',
        port: 9999,
      });
      const row = registered('E1-01');
      const problems = yield* problemsOf(directory, [
        { definition: row, outcome: passed([file], held, substitutionsOfFixtures(row.fixtures)) },
      ]);
      expect(problems).toContain('did not reach a deployment of this run');
      expect(problems).toContain('E1-01: PASS has no cited artifact that is a DEPLOYMENT exchange');
      const served = yield* storeExchange(directory, 'E1-01', { path: '/static/js/index.js', sequence: 2 });
      expect(
        yield* problemsOf(directory, [
          { definition: row, outcome: passed([served], held, substitutionsOfFixtures(row.fixtures)) },
        ]),
      ).toContain('E1-01: PASS has no cited artifact that is a DEPLOYMENT exchange');
      const page = yield* storeExchange(directory, 'E1-01', { path: productPage, sequence: 3 });
      const selected = yield* storeExchange(directory, 'E1-01', { path: `${productPage}?variant=v1`, sequence: 4 });
      const detail = yield* storeExchange(directory, 'E1-01', {
        origin: 'EDGE',
        path: '/commerce-storefront-api-api/storefront/v1/products/%2Fcs%2Fproduct?host=shop.example.test&variantId=v1&quantity=1',
        sequence: 5,
      });
      expect(yield* forgedRow(directory, 'E1-01', [page, selected])).toContain('EDGE exchange');
      expect(yield* forgedRow(directory, 'E1-01', [page, detail])).toContain('the selected Variant page');
      expect(yield* forgedRow(directory, 'E1-01', [page, selected, detail])).toBe('');
    }),
  ),
);

it.effect('an answer of the edge labelled as a deployment is refused', () =>
  withDirectory((directory) =>
    Effect.gen(function* relabelled() {
      const file = yield* storeExchange(directory, 'E1-01', {
        host: `localhost:${EDGE_PORT}`,
        path: productPage,
        port: EDGE_PORT,
      });
      const row = registered('E1-01');
      expect(
        yield* problemsOf(directory, [
          { definition: row, outcome: passed([file], held, substitutionsOfFixtures(row.fixtures)) },
        ]),
      ).toContain('did not reach a deployment of this run');
    }),
  ),
);

it.effect('a row whose evidence was edited away from the registry is refused', () =>
  withDirectory((directory) =>
    Effect.gen(function* edited() {
      const file = yield* storeExchange(directory, 'E1-01', { path: productPage });
      const row = registered('E1-01');
      const rows: Rows = [{ definition: row, outcome: passed([file], held, substitutionsOfFixtures(row.fixtures)) }];
      const report = buildReport(metadata, rows, []);
      const forged = { ...report, rows: report.rows.map((entry) => ({ ...entry, evidence: [] })) };
      const problems = (yield* verifyReport(directory, forged, [], expectedOf(rows))).join('\n');
      expect(problems).toContain('E1-01: the row is not the one the registry declares');
    }),
  ),
);

it.effect('a browser row cannot be passed by a text file named trace.zip and an unrelated test', () =>
  withDirectory((directory) =>
    Effect.gen(function* unrelatedTest() {
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(`${directory}/trace.zip`, 'plain text');
      yield* fileSystem.writeFileString(
        `${directory}/${PLAYWRIGHT_RESULT_FILE}`,
        playwrightResult('expected').replace('H-01 first visit', 'adds 1+1'),
      );
      const trace: Artifact = {
        file: 'trace.zip',
        kind: 'BROWSER_TRACE',
        project: 'chromium',
        sha256: yield* sha256Hex('plain text'),
        test: 'storefront.spec.ts › adds 1+1',
        testStatus: 'passed',
      };
      const row = registered('E1-08');
      const problems = yield* problemsOf(directory, [
        { definition: row, outcome: passed([trace], held, substitutionsOfFixtures(row.fixtures)) },
      ]);
      expect(problems).toContain('E1-08: artifact trace.zip is not a zip archive');
      expect(problems).toContain('is not a test of this row');
      yield* fileSystem.writeFileString(
        `${directory}/${PLAYWRIGHT_RESULT_FILE}`,
        playwrightResult('expected')
          .replace('H-01 first visit', 'E1-08 first HTML')
          .replace('"trace.zip"', '"other.zip"'),
      );
      expect(
        yield* problemsOf(directory, [
          {
            definition: row,
            outcome: passed(
              [{ ...trace, test: 'storefront.spec.ts › E1-08 first HTML' }],
              held,
              substitutionsOfFixtures(row.fixtures),
            ),
          },
        ]),
      ).toContain('was not attached by browser test');
    }),
  ),
);

it.effect('a summary that does not count the rows, or a report without the registry rows, is refused', () =>
  withDirectory((directory) =>
    Effect.gen(function* emptied() {
      const report = buildReport(metadata, [], []);
      const forged = { ...report, summary: { ...report.summary, PASS: 49, TOTAL: 49 } };
      const expected = expectedOf([], { registry: [registered('E1-01')] });
      const problems = (yield* verifyReport(directory, forged, [], expected)).join('\n');
      expect(problems).toContain('E1-01: the registry row is missing from the report');
      expect(problems).toContain('the summary states PASS 49, the rows count 0');
      const unknown: Rows = [{ definition: definition('H-99'), outcome: notRun('later') }];
      expect(yield* problemsOf(directory, unknown, { registry: [] })).toContain('H-99: the registry has no such row');
    }),
  ),
);

it.effect('a row an upstream owner blocks in this run is never a PASS', () =>
  withDirectory((directory) =>
    Effect.gen(function* upstreamBlocked() {
      const file = yield* storeExchange(directory, 'E1-16.availability', { path: productPage });
      const row = registered('E1-16.availability');
      const rows: Rows = [{ definition: row, outcome: passed([file], held, substitutionsOfFixtures(row.fixtures)) }];
      expect(yield* problemsOf(directory, rows, { upstream: new Map([['availability-evidence', blocked]]) })).toContain(
        'E1-16.availability: an owner blocks this row in this run, so it cannot be PASS',
      );
      const claimed: Rows = [
        {
          definition: row,
          outcome: blockedUpstream({ evidence: blocked.evidence, operation: 'op', ownerIssues: [874] }),
        },
      ];
      expect(yield* problemsOf(directory, claimed)).toContain('no owner blocks this row in this run');
    }),
  ),
);

it.effect('a PASS that names no substituted seed of a seeded world is refused', () =>
  withDirectory((directory) =>
    Effect.gen(function* unflagged() {
      const file = yield* storeExchange(directory, 'E1-01', { path: productPage });
      expect(
        yield* problemsOf(directory, [{ definition: registered('E1-01'), outcome: passed([file], held, []) }]),
      ).toContain('E1-01: the substituted seeds of this row are not the ones its fixtures rest on');
    }),
  ),
);

it.effect('one exchange cannot stand for two expectations of one side', () =>
  withDirectory((directory) =>
    Effect.gen(function* reused() {
      const second: EvidenceExpectation = { ...deploymentExpectation, label: 'a second page' };
      const one = yield* storeExchange(directory, 'H-01');
      const rowsOf = (artifacts: readonly Artifact[]): Rows => [
        {
          definition: definition('H-01', [deploymentExpectation, second]),
          outcome: passed(artifacts, held),
        },
      ];
      expect(yield* problemsOf(directory, rowsOf([one, one]))).toContain(
        'H-01: PASS cites one artifact for two of its expectations',
      );
      const other = yield* storeExchange(directory, 'H-01', { sequence: 2 });
      expect(yield* problemsOf(directory, rowsOf([one, other]))).toBe('');
    }),
  ),
);

it.effect('a refusal expectation is met only by a host the deployment does not approve', () =>
  withDirectory((directory) =>
    Effect.gen(function* refusalSide() {
      const row = registered('E1-03.refusal');
      const rowsOf = (artifact: Artifact): Rows => [
        { definition: row, outcome: passed([artifact], held, substitutionsOfFixtures(row.fixtures)) },
      ];
      const approved = yield* storeExchange(directory, 'E1-03.refusal', { status: 404 });
      expect(yield* problemsOf(directory, rowsOf(approved))).toContain('PASS has no cited artifact');
      const stranger = yield* storeExchange(directory, 'E1-03.refusal', {
        host: `unknown.localhost:${DEPLOYMENT_PORT}`,
        sequence: 2,
        status: 404,
      });
      expect(yield* problemsOf(directory, rowsOf(stranger))).toBe('');
    }),
  ),
);

it.effect('a page cannot be passed by an empty answer, a redirect to nowhere or a file that is not one', () =>
  withDirectory((directory) =>
    Effect.gen(function* hollow() {
      const empty = yield* storeExchange(directory, 'E1-01', { bodyBytes: 0, path: productPage });
      expect(yield* forgedRow(directory, 'E1-01', [empty])).toContain('answers 200 with no body');
      const untyped = yield* storeExchange(directory, 'E1-01', { headers: [], path: productPage, sequence: 2 });
      expect(yield* forgedRow(directory, 'E1-01', [untyped])).toContain('is not an HTML document');
      const nothing = yield* storeExchange(directory, 'E1-02.bundle', {
        headers: [['content-type', 'text/html; charset=UTF-8']],
        path: '/static/nothing',
      });
      expect(yield* forgedRow(directory, 'E1-02.bundle', [nothing])).toContain('is not a built client file');
      const nowhere = yield* storeExchange(directory, 'E1-12', { headers: [], path: productPage, status: 308 });
      expect(yield* forgedRow(directory, 'E1-12', [nowhere])).toContain('redirects without a Location');
    }),
  ),
);

// E1-F02: a page is judged with the owner calls made for it, and one no owner answered for is not a page of this run
it.effect('a served page requires one successful resource call without discovery or follow-up', () =>
  withDirectory((directory) =>
    Effect.gen(function* unowned() {
      const refused = 'requires exactly one successful storefront resource read';
      const cases = [
        { ownerCalls: null },
        { ownerCalls: [] },
        { ownerCalls: [404, 503] },
        { ownerCalls: [404, 200] },
        { ownerCalls: [200, 200] },
        { ownerCalls: [200], ownerPath: '/storefront/v1/products' },
        { ownerCalls: [200], ownerPath: '/storefront/v1/pages' },
        { ownerCalls: [200], ownerPath: '/storefront/v1/products/123?host=shop.example.test&path=/cs' },
        { ownerCalls: [200], ownerPath: '/storefront/v1/contents?host=shop.example.test&path=/cs&homepageUses=old' },
        { ownerCalls: [200], ownerPath: '/storefront/v1/contents/about-us?language=cs' },
        { method: 'HEAD', ownerCalls: [] },
        { ownerCalls: [200], ownerPath: '/commerce-storefront-api-api/storefront/v1/context' },
        { ownerCalls: [200], ownerPath: '/commerce-storefront-api-api/storefront/v1/context?marketId=a' },
      ] as const;
      for (const [index, unanswered] of cases.entries()) {
        const artifact = yield* storeExchange(directory, 'E1-01', {
          ...unanswered,
          path: productPage,
          sequence: index + 1,
        });
        expect(yield* forgedRow(directory, 'E1-01', [artifact])).toContain(refused);
      }
      const answered = yield* storeExchange(directory, 'E1-01', {
        ownerCalls: [200],
        path: productPage,
        sequence: cases.length + 1,
      });
      expect(yield* forgedRow(directory, 'E1-01', [answered])).not.toContain(refused);
      // An absence, a redirect and a client file may be answered without any owner.
      const absent = yield* storeExchange(directory, 'E1-01', {
        ownerCalls: [],
        path: productPage,
        sequence: cases.length + 2,
        status: 404,
      });
      expect(yield* forgedRow(directory, 'E1-01', [absent])).not.toContain(refused);
      const file = yield* storeExchange(directory, 'E1-02.bundle', { ownerCalls: [], path: '/static/js/main.js' });
      expect(yield* forgedRow(directory, 'E1-02.bundle', [file])).not.toContain(refused);
    }),
  ),
);

it.effect('one address cannot stand for a published, an absent and a retired page', () =>
  withDirectory((directory) =>
    Effect.gen(function* oneAddress() {
      const answers = (paths: readonly [string, string, string]) =>
        Effect.all([
          storeExchange(directory, 'E1-13.guest', { path: paths[0] }),
          storeExchange(directory, 'E1-13.guest', { path: paths[1], sequence: 2, status: 404 }),
          storeExchange(directory, 'E1-13.guest', { path: paths[2], sequence: 3, status: 410 }),
          storeExchange(directory, 'E1-13.guest', { injected: true, path: paths[0], sequence: 4, status: 503 }),
        ]);
      const same = yield* answers([productPage, productPage, productPage]);
      expect(yield* forgedRow(directory, 'E1-13.guest', same)).toContain(
        'one address is cited for two different answers',
      );
      const apart = yield* answers([productPage, `${productPage}-unknown`, `${productPage}-retired`]);
      expect(yield* forgedRow(directory, 'E1-13.guest', apart)).toBe('');
    }),
  ),
);

it.effect('an unavailability without an injected fault and an unconditional GET do not stand for what a row asks', () =>
  withDirectory((directory) =>
    Effect.gen(function* unasked() {
      const published = yield* storeExchange(directory, 'E1-13.guest', { path: productPage });
      const absent = yield* storeExchange(directory, 'E1-13.guest', {
        path: `${productPage}-unknown`,
        sequence: 2,
        status: 404,
      });
      const retired = yield* storeExchange(directory, 'E1-13.guest', {
        path: `${productPage}-retired`,
        sequence: 3,
        status: 410,
      });
      const down = yield* storeExchange(directory, 'E1-13.guest', { path: productPage, sequence: 4, status: 503 });
      expect(yield* forgedRow(directory, 'E1-13.guest', [published, absent, retired, down])).toContain(
        'the unavailability while an owner fails',
      );
      const row = registered('E1-19.guest');
      const conditional = row.evidence.find(
        (expectation) => expectation.kind === 'EXCHANGE' && expectation.conditional === true,
      );
      expect(conditional?.label).toBe('the conditional GET of it');
    }),
  ),
);

// final review minor 4: the deployment answers more than pages, and a cookie may be why two answers differ
it.effect('rejects JSON in place of a page and accepts plain text health checks', () =>
  withDirectory((directory) =>
    Effect.gen(function* notPages() {
      const api = '/cs/homepage';
      const json = yield* storeExchange(directory, 'E1-01', {
        headers: [['content-type', 'application/json']],
        path: api,
      });
      const health = yield* storeExchange(directory, 'E1-01', {
        headers: [['content-type', 'text/plain; charset=utf-8']],
        path: '/health',
        sequence: 2,
      });
      expect(yield* forgedRow(directory, 'E1-01', [json])).toContain('is not an HTML document');
      expect(yield* forgedRow(directory, 'E1-01', [health])).not.toContain('is not an HTML document');
    }),
  ),
);

it.effect('a masked page cannot prove an admissible customer refusal', () =>
  withDirectory((directory) =>
    Effect.gen(function* customerRefusal() {
      const masked = yield* storeExchange(directory, 'E1-13', { path: productPage, status: 404 });
      expect(yield* forgedRow(directory, 'E1-13', [masked])).toContain('status 403');
    }),
  ),
);

it.effect('takes neither a health answer nor an API answer for a page', () =>
  withDirectory((directory) =>
    Effect.gen(function* apiIsNoPage() {
      const health = yield* storeExchange(directory, 'E1-15.positive', {
        headers: [['content-type', 'text/plain; charset=utf-8']],
        path: '/health',
      });
      expect(yield* forgedRow(directory, 'E1-15.positive', [health])).toContain('the public B2B Product page');
      const homepage = yield* storeExchange(directory, 'E1-15.positive', { path: '/', sequence: 3 });
      expect(yield* forgedRow(directory, 'E1-15.positive', [homepage])).toContain('the public B2B Product page');
      const answer = yield* storeExchange(directory, 'E1-15.positive', {
        headers: [['content-type', 'application/json']],
        path: '/cs/homepage',
        sequence: 2,
      });
      expect(yield* forgedRow(directory, 'E1-15.positive', [answer])).toContain('is not an HTML document');
    }),
  ),
);

it.effect('takes two answers for contradicting only where they were asked with the same cookie', () =>
  withDirectory((directory) =>
    Effect.gen(function* cookies() {
      const requestHeaders: Headers = [['cookie', '[redacted]']];
      const answers = (digests: readonly [string, string]) =>
        Effect.all([
          storeExchange(directory, 'E1-13.guest', {
            cookieSha256: digests[0],
            path: productPage,
            requestHeaders,
          }),
          storeExchange(directory, 'E1-13.guest', {
            cookieSha256: digests[1],
            path: productPage,
            requestHeaders,
            sequence: digests[1] === digests[0] ? 2 : 5,
            status: 404,
          }),
          storeExchange(directory, 'E1-13.guest', { path: `${productPage}-retired`, sequence: 3, status: 410 }),
          storeExchange(directory, 'E1-13.guest', { injected: true, path: productPage, sequence: 4, status: 503 }),
        ]);
      const contradiction = 'one address is cited for two different answers';
      expect(yield* forgedRow(directory, 'E1-13.guest', yield* answers(['a'.repeat(64), 'a'.repeat(64)]))).toContain(
        contradiction,
      );
      expect(yield* forgedRow(directory, 'E1-13.guest', yield* answers(['a'.repeat(64), 'c'.repeat(64)]))).toBe('');
    }),
  ),
);
