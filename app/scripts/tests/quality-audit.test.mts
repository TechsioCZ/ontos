import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Predicate, Array as EffectArray, Clock, Config, Duration, Effect, Match, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { KnipConfigSchema } from '../../quality-audit/knip-model.mts';
import { auditSteps, readAnalyzerBanner, runQualityAudit, validateReport } from '../quality-audit.mts';
import { collectToolingProcess } from './tooling-process-fixture.mts';

const NATIVE_GIT = '/usr/bin/git';
const FALLOW_CLONES = 'fallow-clones';
const FALLOW_SIMILARITY = 'fallow-similarity';
const FALLOW_HEALTH = 'fallow-health';
const CONFIG_DIRECTORY = 'quality-audit';
const REPORT_DIRECTORY = 'reports';
const SUMMARY_FILE = 'summary.json';
const GITIGNORE_FILE = '.gitignore';
const KNIP_CONFIG = 'quality-audit/knip.json';
const PACKAGE_JSON = 'package.json';
const CALLER_OWNED_FILE = 'caller-owned.txt';
const SCRIPT_ENTRY = 'scripts/index.ts';
const TEST_PACKAGE = 'quality-test';
const KNIP_REPORT = 'knip/report.ndjson';
const knipIssues = (directory: string) =>
  Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        issues: Schema.Array(
          Schema.Struct({
            exports: Schema.Array(Schema.Struct({ name: Schema.String })),
            file: Schema.String,
            files: Schema.Array(Schema.Struct({ name: Schema.String })),
          }),
        ),
      }),
    ),
  )(readFileSync(path.join(directory, KNIP_REPORT), 'utf-8').split('\n')[0]).issues;
const modeledFiles = (directory: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ file: Schema.String }))))(
    readFileSync(path.join(directory, 'knip/modeled-usages.json'), 'utf-8'),
  ).map(({ file }) => file);
const FALLOW_FILES = 'fallow-files';
const COVERAGE_REPORT = 'coverage.json';
const coverageDiff = (directory: string) =>
  Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ extra: Schema.Array(Schema.String), missing: Schema.Array(Schema.String) })),
  )(readFileSync(path.join(directory, COVERAGE_REPORT), 'utf-8'));
const STOREFRONT_WORKSPACE = 'akros-storefront';
const STOREFRONT_STYLESHEET = 'akros-storefront/src/storefront.css';
const RUN_INVENTORY = 'source-inventory.json';
const ProvenanceSchema = Schema.fromJsonString(
  Schema.Struct({
    sourceState: Schema.String,
    workingTreeChanges: Schema.Array(Schema.String),
  }),
);
const AnalyzerMetadataSchema = Schema.fromJsonString(
  Schema.Struct({
    environment: Schema.Record(Schema.String, Schema.String),
  }),
);
const SourceInventorySchema = Schema.fromJsonString(Schema.Struct({ files: Schema.Array(Schema.String) }));
const SourceCoverageSchema = Schema.fromJsonString(
  Schema.Struct({
    assetFiles: Schema.Array(Schema.String),
    extra: Schema.Array(Schema.String),
    missing: Schema.Array(Schema.String),
  }),
);
const appRoot = path.resolve(import.meta.dirname, '../..');
const includesPolicyFiles = (instances: readonly { readonly file: string }[], policyFiles: readonly string[]) => {
  const names = new Set(instances.map((instance) => path.basename(instance.file)));
  return policyFiles.every((file) => names.has(file));
};

const reportSchema = Schema.fromJsonString(Schema.Unknown);
const encodeReport = Schema.encodeEffect(reportSchema);

it.effect(
  'report-only analysis accepts findings and rejects empty or malformed reports',
  Effect.fn(function* testEffect3() {
    const report = {
      duplicates: [
        {
          firstFile: { name: 'a.ts', start: 1 },
          lines: 12,
          secondFile: { name: 'b.ts', start: 1 },
          tokens: 110,
        },
      ],
      statistics: { total: { clones: 1, sources: 2 } },
    };
    expect(yield* validateReport('jscpd', yield* encodeReport(report))).toEqual({
      coverage: { tokenEligibleFiles: 2 },
      files: 2,
      findings: 1,
    });
    const emptyReportError = yield* Effect.flip(validateReport('jscpd', '{}'));
    expect(Predicate.isTagged(emptyReportError, 'QualityAuditError')).toBe(true);
    const malformedReportError = yield* Effect.flip(validateReport('jscpd', '{broken'));
    expect(Predicate.isTagged(malformedReportError, 'QualityAuditError')).toBe(true);
    const emptySourceError = yield* Effect.flip(
      validateReport(
        'jscpd',
        yield* encodeReport({
          duplicates: [],
          statistics: { total: { clones: 0, sources: 0 } },
        }),
      ),
    );
    expect(Predicate.isTagged(emptySourceError, 'QualityAuditError')).toBe(true);
    const cloneCountError = yield* Effect.flip(
      validateReport(
        'jscpd',
        yield* encodeReport({
          ...report,
          statistics: { total: { clones: 0, sources: 2 } },
        }),
      ),
    );
    expect(Predicate.isTagged(cloneCountError, 'QualityAuditError')).toBe(true);
  }),
);

it.effect(
  'Knip coverage is mandatory and findings count categories rather than files',
  Effect.fn(function* testEffect4() {
    const findings = yield* encodeReport({ issues: [] });
    const coverage = yield* encodeReport({
      coverage: { processed: 12, total: 12 },
      findingCounts: { exports: 4, files: 2 },
      workspaces: ['.'],
    });
    expect(yield* validateReport('knip', `${findings}\n${coverage}`)).toEqual({
      coverage: {
        findingCounts: { exports: 4, files: 2 },
        processed: 12,
        total: 12,
        workspaces: ['.'],
      },
      files: 12,
      findings: 6,
    });
    const missingCoverageError = yield* Effect.flip(validateReport('knip', findings));
    expect(Predicate.isTagged(missingCoverageError, 'QualityAuditError')).toBe(true);
    const emptyCoverageError = yield* Effect.flip(
      validateReport(
        'knip',
        `${findings}\n${yield* encodeReport({ coverage: { processed: 0, total: 0 }, findingCounts: {}, workspaces: ['.'] })}`,
      ),
    );
    expect(Predicate.isTagged(emptyCoverageError, 'QualityAuditError')).toBe(true);
  }),
);

it.effect(
  'Fallow rejects missing discovery, unsupported schema and incomplete workspaces',
  Effect.fn(function* testEffect5() {
    const report = {
      clone_groups: [],
      kind: 'dupes',
      schema_version: 9,
      stats: { clone_groups: 0, total_files: 2 },
      version: '3.22.0',
    };
    expect(yield* validateReport(FALLOW_CLONES, yield* encodeReport(report))).toEqual({
      coverage: { tokenEligibleFiles: 2 },
      files: 2,
      findings: 0,
    });
    const unsupportedSchemaError = yield* Effect.flip(
      validateReport(FALLOW_CLONES, yield* encodeReport({ ...report, schema_version: 10 })),
    );
    expect(Predicate.isTagged(unsupportedSchemaError, 'QualityAuditError')).toBe(true);
    const incompleteWorkspaceError = yield* Effect.flip(
      validateReport(
        FALLOW_CLONES,
        yield* encodeReport({
          ...report,
          workspace_diagnostics: [
            {
              kind: 'invalid-package-json',
              message: 'invalid package',
              path: 'packages/broken',
            },
          ],
        }),
      ),
    );
    expect(Predicate.isTagged(incompleteWorkspaceError, 'QualityAuditError')).toBe(true);
    const fileCountError = yield* Effect.flip(
      validateReport(FALLOW_FILES, yield* encodeReport({ file_count: 2, files: ['a.ts'] })),
    );
    expect(Predicate.isTagged(fileCountError, 'QualityAuditError')).toBe(true);
  }),
);

it.effect('retains the Fallow inventory count, not parse warnings or extra diagnostics', () =>
  Effect.gen(function* checkInventoryBanner() {
    const listing = ['a', 'b', 'c', 'd', 'e'].map((name) => `src/${name}.ts (0.5 MB)`).join(', ');
    const banner = `   0.230124113s  WARN fallow: discovered 20911 files; largest: ${listing}, and 7 more. If analysis stalls or runs out of memory, exclude large generated files via ignorePatterns or --max-file-size.\n`;
    const warning = '0.201s  WARN fallow: could not parse src/b.ts';
    for (const step of auditSteps('/app', '/output', 'all')) {
      if (step.tool === 'fallow' && step.name !== FALLOW_FILES) {
        expect(yield* readAnalyzerBanner(step, banner)).toBe(20_911);
      } else {
        const issue = yield* Effect.flip(readAnalyzerBanner(step, banner));
        expect(Predicate.isTagged(issue, 'QualityAuditError')).toBe(true);
      }
      for (const message of [warning, banner + warning, banner.replace('src/d.ts', 'parse failed')]) {
        const issue = yield* Effect.flip(readAnalyzerBanner(step, message));
        expect(Predicate.isTagged(issue, 'QualityAuditError')).toBe(true);
      }
    }
  }),
);

it('tool selection preserves the complete Fallow group', () => {
  expect(auditSteps('/app', '/output', 'fallow').map((step) => step.name)).toEqual([
    FALLOW_FILES,
    FALLOW_CLONES,
    FALLOW_SIMILARITY,
    FALLOW_HEALTH,
  ]);
  expect(auditSteps('/app', '/output', 'knip').map((step) => step.name)).toEqual(['knip']);
  expect(auditSteps('/app', '/output', 'all').length).toBe(6);
});

const createFixture = () =>
  Effect.gen(function* testEffect6() {
    const root = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(path.join(tmpdir(), 'ontos-quality-test-'))),
      (directory) => Effect.sync(() => rmSync(directory, { force: true, recursive: true })),
    );
    mkdirSync(path.join(root, CONFIG_DIRECTORY));
    mkdirSync(path.join(root, 'scripts'));
    mkdirSync(path.join(root, '.codex'));
    writeFileSync(path.join(root, '.codex/caller-owned.txt'), 'keep');
    symlinkSync(path.join(appRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    writeFileSync(
      path.join(root, PACKAGE_JSON),
      yield* encodeReport({
        name: 'quality-test',
        private: true,
        type: 'module',
      }),
    );
    for (const name of ['scope.json', 'fallow.json', 'jscpd.json', 'knip-reporter.mts']) {
      copyFileSync(path.join(appRoot, CONFIG_DIRECTORY, name), path.join(root, CONFIG_DIRECTORY, name));
    }
    writeFileSync(
      path.join(root, KNIP_CONFIG),
      yield* encodeReport({
        entry: [SCRIPT_ENTRY],
        lefthook: false,
        node: false,
        project: ['scripts/**/*.ts'],
      }),
    );
    const branches = Array.from({ length: 15 }, (_, index) => `if (input > ${index}) result += input * ${index};`).join(
      '\n',
    );
    const body = `export function calculate(input: number) {\nlet result = input;\n${branches}\nreturn result;\n}\n`;
    writeFileSync(path.join(root, SCRIPT_ENTRY), body);
    writeFileSync(path.join(root, 'scripts/dead.ts'), body.replace('calculate', 'unusedCalculation'));
    return root;
  });

const runFixture = (root: string, output: string, tool: 'all' | 'knip' | 'jscpd' | 'fallow') =>
  Effect.gen(function* runNativeFixture() {
    const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtimePath = yield* Config.String('PATH');
    // Both fixtures and analyzer subprocesses use Git inside this test runtime.
    const fixtureSpawner = ChildProcessSpawner.make((command) =>
      Match.value(command).pipe(
        Match.tag('StandardCommand', (standard) =>
          nativeSpawner.spawn(
            ChildProcess.make(standard.command === 'git' ? NATIVE_GIT : standard.command, standard.args, {
              ...standard.options,
              env: {
                ...standard.options.env,
                PATH: `/usr/bin:${runtimePath}`,
              },
              extendEnv: true,
            }),
          ),
        ),
        Match.tag('PipedCommand', (piped) => nativeSpawner.spawn(piped)),
        Match.exhaustive,
      ),
    );
    return yield* runQualityAudit(root, output, tool).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fixtureSpawner),
    );
  });

const SummarySchema = Schema.Struct({
  mode: Schema.Literal('report-only'),
  results: Schema.Array(
    Schema.Struct({
      coverage: Schema.Record(Schema.String, Schema.Json),
      diagnostic: Schema.String,
      directory: Schema.String,
      files: Schema.Number,
      findings: Schema.Number,
      name: Schema.String,
      status: Schema.String,
    }),
  ),
  runDirectory: Schema.String,
  status: Schema.String,
});
const summary = (output: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(SummarySchema))(
    readFileSync(path.join(output, SUMMARY_FILE), 'utf-8'),
  );

const preservePolicyLiterals = Effect.fn(function* testEffect10() {
  const root = yield* createFixture();
  const output = path.join(root, REPORT_DIRECTORY);
  const policyFiles = ['policy-read.ts', 'policy-write.ts'];
  for (const [index, file] of policyFiles.entries()) {
    const policy = Array.from(
      { length: 16 },
      (_, field) =>
        `decision${field}: subject === '${index === 0 ? 'role' : 'admin'}-${field}' ? '${index === 0 ? 'allow' : 'audit'}-${field}' : '${index === 0 ? 'deny' : 'defer'}-${field}'`,
    ).join(',\n');
    writeFileSync(
      path.join(root, 'scripts', file),
      `export function selectPolicy(subject: string) {\nreturn {\n${policy}\n};\n}\n`,
    );
  }
  yield* runFixture(root, output, 'all');
  const result = yield* summary(output);
  const schema = Schema.fromJsonString(
    Schema.Struct({
      clone_groups: Schema.Array(
        Schema.Struct({
          instances: Schema.Array(Schema.Struct({ file: Schema.String })),
        }),
      ),
    }),
  );
  yield* Effect.all(
    [FALLOW_CLONES, FALLOW_SIMILARITY].map((name) =>
      Effect.gen(function* testEffect11() {
        const report = yield* Schema.decodeUnknownEffect(schema)(
          readFileSync(path.join(result.runDirectory, name, 'report.json'), 'utf-8'),
        );
        const matchesDistinctPolicies = report.clone_groups.some((group) =>
          includesPolicyFiles(group.instances, policyFiles),
        );
        expect(matchesDistinctPolicies, name).toBe(name === FALLOW_SIMILARITY);
      }),
    ),
    { concurrency: 'unbounded' },
  );
  const jscpd = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        duplicates: Schema.Array(
          Schema.Struct({
            firstFile: Schema.Struct({ name: Schema.String }),
            secondFile: Schema.Struct({ name: Schema.String }),
          }),
        ),
      }),
    ),
  )(readFileSync(path.join(result.runDirectory, 'jscpd/report.json'), 'utf-8'));
  expect(
    jscpd.duplicates.some((pair) =>
      policyFiles.every((file) =>
        [pair.firstFile.name, pair.secondFile.name].some((name) => path.basename(name) === file),
      ),
    ),
  ).toBe(false);
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'native Fallow covers storefront and database sources, reports assets, and respects the standalone E2E boundary',
    Effect.fn(function* standaloneSourceCoverage() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      const sources = [
        'akros-storefront/src/page.tsx',
        'akros-storefront/tests/page.test.tsx',
        'database/core-schema.cts',
        'database/identity-enrollment.ts',
        'e2e/tests/local-chromium.ts',
      ];
      for (const file of sources) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), 'export const authoredSource = 1;\n');
      }
      const css = 'akros-storefront/src/globals.css';
      writeFileSync(path.join(root, css), 'body { color: red; }\n');
      const html = 'scripts/demo/fixtures/example.html';
      mkdirSync(path.dirname(path.join(root, html)), { recursive: true });
      writeFileSync(path.join(root, html), '<main>Fixture</main>\n');
      mkdirSync(path.join(root, 'e2e/akros'), { recursive: true });
      writeFileSync(path.join(root, 'e2e/akros/package.json'), '{"name":"akros-e2e","private":true}\n');
      writeFileSync(path.join(root, 'e2e/akros/example.e2e.ts'), 'export const standaloneFixture = true;\n');
      yield* runFixture(root, output, 'fallow');
      const result = yield* summary(output);
      const inventory = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ files: Schema.Array(Schema.String) })),
      )(readFileSync(path.join(result.runDirectory, RUN_INVENTORY), 'utf-8'));
      expect(sources.every((file) => inventory.files.includes(file))).toBe(true);
      const coverage = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            assetFiles: Schema.Array(Schema.String),
            extra: Schema.Array(Schema.String),
            intendedSources: Schema.Number,
            missing: Schema.Array(Schema.String),
          }),
        ),
      )(readFileSync(path.join(result.runDirectory, COVERAGE_REPORT), 'utf-8'));
      expect(coverage).toEqual({ assetFiles: [css, html], extra: [], intendedSources: 8, missing: [] });
      expect(result.results.every((row) => row.status === 'reported')).toBe(true);

      const humanReport = readFileSync(path.join(output, 'summary.md'), 'utf-8');
      const [qualityEvidence, integrityEvidence] = humanReport.split('## Report integrity (not a quality score)');
      expect(qualityEvidence).toContain('strict clone groups');
      expect(humanReport).not.toMatch(/files observed|file counts/iu);
      expect(qualityEvidence).not.toContain(FALLOW_FILES);
      expect(integrityEvidence).toContain('Analysis evidence is complete.');

      // An unmodeled source root must still fail, rather than treating all extras as assets.
      mkdirSync(path.join(root, 'unmodeled'));
      writeFileSync(path.join(root, 'unmodeled/source.ts'), 'export const outsideInventory = 1;\n');
      const issue = yield* Effect.flip(runFixture(root, output, 'fallow'));
      expect(Predicate.isTagged(issue, 'QualityAuditError')).toBe(true);
      const rejected = yield* summary(output);
      expect(rejected.results.at(-1)?.status).toBe('error');
      expect(coverageDiff(rejected.runDirectory).extra).toContain('unmodeled/source.ts');
      const rejectedReport = readFileSync(path.join(output, 'summary.md'), 'utf-8');
      expect(rejectedReport).toContain('Analysis evidence is incomplete.');
      expect(rejectedReport).toContain('Fallow discovery differs from source inventory');
    }),
  );

  suite.effect(
    'native Knip audits the declared standalone workspace and database without hiding nearby unused code',
    Effect.fn(function* standaloneWorkspaceCoverage() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      const storefront = STOREFRONT_WORKSPACE;
      writeFileSync(
        path.join(root, PACKAGE_JSON),
        yield* encodeReport({ name: TEST_PACKAGE, private: true, type: 'module', workspaces: [storefront] }),
      );
      mkdirSync(path.join(root, storefront, 'src/app'), { recursive: true });
      writeFileSync(
        path.join(root, storefront, PACKAGE_JSON),
        yield* encodeReport({ dependencies: { next: '16.3.8' }, name: storefront, private: true, type: 'module' }),
      );
      writeFileSync(
        path.join(root, storefront, 'src/app/page.tsx'),
        "import { live } from '../values.ts'; export default function Page() { return live; }\n",
      );
      writeFileSync(
        path.join(root, storefront, 'src/values.ts'),
        'export const live = 1; export const unusedStorefrontExport = 2;\n',
      );
      const deadStorefront = `${storefront}/src/dead.ts`;
      writeFileSync(path.join(root, deadStorefront), 'export const unusedStorefrontFile = 1;\n');
      mkdirSync(path.join(root, 'database'));
      const deadDatabase = 'database/dead.cts';
      writeFileSync(path.join(root, deadDatabase), 'export const unusedDatabaseFile = 1;\n');
      const checkedConfig = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(KnipConfigSchema))(
        readFileSync(path.join(appRoot, KNIP_CONFIG), 'utf-8'),
      );
      const deadWorker = 'scripts/unused-worker-neighbor.mts';
      writeFileSync(path.join(root, deadWorker), 'export const unusedWorkerFile = 1;\n');
      const rootConfig = {
        ...checkedConfig.workspaces?.['.'],
        entry: [...(checkedConfig.workspaces?.['.']?.entry ?? []), SCRIPT_ENTRY],
        node: false,
      };
      const storefrontConfig = checkedConfig.workspaces?.[storefront];
      expect(storefrontConfig).toBeDefined();
      if (storefrontConfig === undefined) {
        throw new Error('Missing standalone workspace configuration');
      }
      writeFileSync(
        path.join(root, KNIP_CONFIG),
        yield* encodeReport({ workspaces: { '.': rootConfig, [storefront]: storefrontConfig } }),
      );
      yield* runFixture(root, output, 'knip');
      const result = yield* summary(output);
      expect(result.status).toBe('reported');
      const native = knipIssues(result.runDirectory);
      expect(native.flatMap(({ files }) => files.map(({ name }) => name))).toEqual(
        expect.arrayContaining([deadStorefront, deadDatabase, deadWorker]),
      );
      const exports = native.flatMap((issue) => issue.exports.map(({ name }) => name));
      expect(exports).toContain('unusedStorefrontExport');
      expect(exports).not.toContain('live');

      const effective = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(KnipConfigSchema))(
        readFileSync(path.join(result.runDirectory, 'configs/knip.json'), 'utf-8'),
      );
      expect(effective.workspaces?.[storefront]?.project).toEqual(storefrontConfig.project);
    }),
  );

  suite.effect(
    'model syntax failures mark the analyzer as failed',
    Effect.fn(function* modelSyntaxDiagnostics() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      writeFileSync(path.join(root, SCRIPT_ENTRY), 'export const broken = ;\n');
      const issue = yield* Effect.flip(runFixture(root, output, 'knip'));
      expect(Predicate.isTagged(issue, 'QualityAuditError')).toBe(true);
      const result = yield* summary(output);
      expect(result.results[0]?.status).toBe('error');
    }),
  );

  suite.effect(
    'native workerd imports are calibrated by exact conditional source and location, not by package name',
    Effect.fn(function* workerdBuiltinConsumers() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      const selected = 'scripts/selected.workerd.ts';
      const dormant = 'scripts/dormant.workerd.ts';
      const direct = 'scripts/direct-cloudflare.ts';
      writeFileSync(
        path.join(root, SCRIPT_ENTRY),
        "import './selected.workerd.ts'; import './dormant.workerd.ts'; import './direct-cloudflare.ts';\n",
      );
      for (const file of [selected, dormant]) {
        writeFileSync(path.join(root, file), "import { env } from 'cloudflare:workers'; void env;\n");
      }
      writeFileSync(path.join(root, direct), "import { missing } from 'cloudflare'; void missing;\n");
      const manifest = {
        imports: { '#configuration': { default: './scripts/node.ts', workerd: `./${selected}` } },
        name: TEST_PACKAGE,
        private: true,
        scripts: { build: 'modern build --deploy-target cloudflare' },
        type: 'module',
      };
      writeFileSync(path.join(root, PACKAGE_JSON), yield* encodeReport(manifest));
      yield* runFixture(root, output, 'knip');
      const result = yield* summary(output);
      expect(result.results[0]?.coverage['modeledUsages']).toBe(1);
      const modeled = modeledFiles(result.runDirectory);
      expect(modeled).toContain(selected);
      expect(modeled).not.toContain(dormant);
      expect(modeled).not.toContain(direct);
      const native = knipIssues(result.runDirectory).map(({ file }) => file);
      expect(native).toContain(dormant);
      expect(native).toContain(direct);
      expect(result.results[0]?.coverage['findingCounts']).toMatchObject({ unlisted: 2 });

      writeFileSync(
        path.join(root, PACKAGE_JSON),
        yield* encodeReport({ ...manifest, scripts: { build: 'modern build --deploy-target node' } }),
      );
      yield* runFixture(root, output, 'knip');
      const control = yield* summary(output);
      expect(control.results[0]?.coverage['modeledUsages']).toBe(0);
      expect(control.results[0]?.coverage['findingCounts']).toMatchObject({ unlisted: 3 });
    }),
  );

  suite.effect(
    'native package URLs prove the declared installed alias without hiding a direct undeclared import',
    Effect.fn(function* nativePackageAliasConsumers() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      const owner = 'apps/probe';
      const alias = '@fixture/adapter';
      const actual = '@fixture/actual';
      const testFile = 'scripts/tests/package-url.test.mts';
      const installed = path.join(root, owner, 'node_modules/.store/actual/node_modules', actual);
      mkdirSync(installed, { recursive: true });
      mkdirSync(path.join(root, owner, 'node_modules/@fixture'), { recursive: true });
      symlinkSync(installed, path.join(root, owner, 'node_modules', alias), 'dir');
      mkdirSync(path.join(root, 'scripts/tests'));
      writeFileSync(
        path.join(root, owner, PACKAGE_JSON),
        yield* encodeReport({ dependencies: { [alias]: `npm:${actual}@1` }, name: 'probe', private: true }),
      );
      writeFileSync(
        path.join(root, owner, 'node_modules', alias, PACKAGE_JSON),
        yield* encodeReport({ exports: './index.js', name: actual, version: '1' }),
      );
      writeFileSync(path.join(root, owner, 'node_modules', alias, 'index.js'), 'export const adapter = 1;');
      writeFileSync(
        path.join(root, PACKAGE_JSON),
        yield* encodeReport({ name: TEST_PACKAGE, private: true, scripts: { test: 'rstest' }, type: 'module' }),
      );
      writeFileSync(
        path.join(root, testFile),
        `const packageRoot = new URL('../../${owner}/node_modules/${alias}/', import.meta.url); void packageRoot;\n`,
      );
      writeFileSync(path.join(root, SCRIPT_ENTRY), `import './tests/package-url.test.mts'; import '${actual}';\n`);
      const rootConfig = { entry: [SCRIPT_ENTRY], lefthook: false, node: false, project: ['scripts/**/*.{ts,mts}'] };
      writeFileSync(
        path.join(root, KNIP_CONFIG),
        yield* encodeReport({ workspaces: { '.': rootConfig, 'apps/*': { entry: [], project: ['src/**/*.ts'] } } }),
      );
      yield* runFixture(root, output, 'knip');
      const result = yield* summary(output);
      expect(
        result.results[0]?.coverage['modeledUsages'],
        readFileSync(path.join(result.runDirectory, KNIP_REPORT), 'utf-8'),
      ).toBe(1);
      expect(result.results[0]?.coverage['findingCounts']).toMatchObject({ unlisted: 1 });
      const modeled = modeledFiles(result.runDirectory);
      expect(modeled).toContain(testFile);
      expect(modeled).not.toContain(SCRIPT_ENTRY);

      // A shadowed constructor cannot establish native URL resolution.
      writeFileSync(
        path.join(root, testFile),
        `function lookup(URL: typeof globalThis.URL) { return new URL('../../${owner}/node_modules/${alias}/', import.meta.url); } void lookup;\n`,
      );
      yield* runFixture(root, output, 'knip');
      const shadowed = yield* summary(output);
      expect(shadowed.results[0]?.coverage['modeledUsages']).toBe(0);
    }),
  );

  suite.effect(
    'real Fallow separates UI penalties from control-flow complexity without hiding branches',
    Effect.fn(function* testEffect9() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      const storefrontSource = 'akros-storefront/src/storefront.ts';
      const databaseSource = 'database/storage.cts';
      mkdirSync(path.join(root, 'akros-storefront/src'), { recursive: true });
      mkdirSync(path.join(root, 'akros-storefront/.next'), { recursive: true });
      mkdirSync(path.join(root, 'database'));
      writeFileSync(path.join(root, storefrontSource), 'export const storefront = 1;');
      writeFileSync(path.join(root, STOREFRONT_STYLESHEET), '.storefront { color: red; }');
      writeFileSync(path.join(root, databaseSource), 'export const storage = 1;');
      writeFileSync(path.join(root, 'akros-storefront/.next/generated.ts'), 'export const generated = 1;');

      const props = Array.from({ length: 22 }, (_, index) => `p${index + 1}`).join(', ');
      const branches = Array.from(
        { length: 11 },
        (_, index) => `if (value === ${index + 1}) return ${index + 1};`,
      ).join('\n');
      writeFileSync(
        path.join(root, 'scripts/metric-example.tsx'),
        `import { useState } from 'react';
export function Panel({ ${props} }: Record<string, string>) {
  useState('one');
  useState('two');
  useState('three');
  return <div>{p1}</div>;
}
export function branchHeavy(value: number) {
  ${branches}
  return 0;
}
`,
      );
      yield* runFixture(root, output, 'fallow');
      const result = yield* summary(output);
      const inventory = yield* Schema.decodeEffect(SourceInventorySchema)(
        readFileSync(path.join(result.runDirectory, RUN_INVENTORY), 'utf-8'),
      );
      expect(inventory.files).toContain(storefrontSource);
      expect(inventory.files).toContain(databaseSource);
      expect(inventory.files).not.toContain('akros-storefront/.next/generated.ts');
      expect(inventory.files).not.toContain(STOREFRONT_STYLESHEET);
      const coverage = yield* Schema.decodeEffect(SourceCoverageSchema)(
        readFileSync(path.join(result.runDirectory, COVERAGE_REPORT), 'utf-8'),
      );
      expect(coverage.assetFiles).toContain(STOREFRONT_STYLESHEET);
      expect(coverage.extra).toEqual([]);
      expect(coverage.missing).toEqual([]);

      const healthDirectory = path.join(result.runDirectory, FALLOW_HEALTH);
      const rows = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Array(
            Schema.Struct({
              controlFlowCognitive: Schema.Number,
              exceedsControlFlowLimits: Schema.Boolean,
              name: Schema.String,
              weightedCognitive: Schema.Number,
            }),
          ),
        ),
      )(readFileSync(path.join(healthDirectory, 'complexity.json'), 'utf-8'));
      const panel = rows.find((row) => row.name === 'Panel');
      const branchHeavy = rows.find((row) => row.name === 'branchHeavy');
      expect(panel).toBeDefined();
      if (panel === undefined) {
        throw new Error('Expected panel to be present');
      }
      expect(panel.weightedCognitive).toBe(21);
      expect(panel.controlFlowCognitive).toBe(0);
      expect(panel.exceedsControlFlowLimits).toBe(false);
      expect(branchHeavy?.exceedsControlFlowLimits).toBe(true);
      const raw = readFileSync(path.join(healthDirectory, 'report.json'), 'utf-8');
      const corrupted = raw.replace(
        /(?<prefix>"cognitive"\s*:\s*)21/u,
        (_match: string, prefix: string) => `${prefix}22`,
      );
      expect(corrupted).not.toBe(raw);
      const contributionsError = yield* Effect.flip(validateReport(FALLOW_HEALTH, corrupted));
      expect(Predicate.isTagged(contributionsError, 'QualityAuditError')).toBe(true);
      const wrongCount = raw.replace(/"functions_above_threshold"\s*:\s*\d+/u, '"functions_above_threshold": 0');
      const thresholdCountError = yield* Effect.flip(validateReport(FALLOW_HEALTH, wrongCount));
      expect(Predicate.isTagged(thresholdCountError, 'QualityAuditError')).toBe(true);
    }),
  );

  suite.effect(
    'primary clone detectors preserve policy literals while semantic similarity stays advisory',
    preservePolicyLiterals,
  );

  suite.effect(
    'real pinned tools report debt successfully and isolate stale reports after invalid config',
    Effect.fn(function* testEffect12() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      yield* runFixture(root, output, 'all');
      const first = yield* summary(output);
      expect(readdirSync(path.join(root, '.codex'))).toEqual([CALLER_OWNED_FILE]);
      expect(first.status).toBe('reported');
      expect(first.results.length).toBe(6);
      for (const result of first.results) {
        const metadata = yield* Schema.decodeEffect(AnalyzerMetadataSchema)(
          readFileSync(path.join(result.directory, 'metadata.json'), 'utf-8'),
        );
        expect(metadata.environment['KNIP_DISABLE_RAW_TRANSFER']).toBe(result.name === 'knip' ? '1' : undefined);
      }

      for (const name of ['knip', 'jscpd', FALLOW_CLONES, FALLOW_HEALTH]) {
        expect(
          first.results.some((row) => row.name === name && row.findings > 0),
          `${name} must report injected debt`,
        ).toBe(true);
      }
      writeFileSync(path.join(root, 'quality-audit/jscpd.json'), '{invalid unrelated config');
      yield* runFixture(root, output, 'knip');
      const lastGood = yield* summary(output);
      writeFileSync(path.join(root, KNIP_CONFIG), '{invalid');
      const invalidConfigError = yield* Effect.flip(runFixture(root, output, 'knip'));
      expect(Predicate.isTagged(invalidConfigError, 'QualityAuditError')).toBe(true);
      const second = yield* summary(output);
      expect(second.status).toBe('error');
      expect(second.runDirectory).not.toBe(first.runDirectory);
      expect(second.results[0]?.status).toBe('error');
      expect(readdirSync(path.join(root, '.codex'))).toEqual([CALLER_OWNED_FILE]);
      expect(readFileSync(path.join(root, '.codex/caller-owned.txt'), 'utf-8')).toBe('keep');
      expect(readFileSync(path.join(lastGood.runDirectory, KNIP_REPORT), 'utf-8').length > 0).toBe(true);
    }),
  );

  suite.effect(
    'native Knip admits scoped consumers outside ignored reports without hiding unused neighbors',
    Effect.fn(function* scopedConsumerAdmission() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      const workspace = 'verticals/admission';
      const gateway = `${workspace}/src/api/action-gateway.ts`;
      mkdirSync(path.join(root, workspace, 'src/api'), { recursive: true });
      writeFileSync(path.join(root, GITIGNORE_FILE), 'node_modules/\n.codex/\n');
      writeFileSync(path.join(root, '.codex/ignored-neighbor.ts'), 'export const ignoredNeighbor = 1;');
      writeFileSync(path.join(root, workspace, PACKAGE_JSON), '{"name":"@fixture/admission","type":"module"}');
      writeFileSync(
        path.join(root, gateway),
        '// @generated by OntOS Codesmith MicroVertical Action Boundary v1\nexport const ACTION_GATEWAY_AUDIENCE = "admission"; export const unusedNeighbor = 1;',
      );
      writeFileSync(path.join(root, SCRIPT_ENTRY), `import '../${gateway}';`);
      writeFileSync(
        path.join(root, KNIP_CONFIG),
        yield* encodeReport({
          workspaces: {
            '.': { entry: [SCRIPT_ENTRY], lefthook: false, node: false, project: ['scripts/**/*.ts'] },
            'verticals/*': { entry: [], lefthook: false, node: false, project: ['src/**/*.ts'] },
          },
        }),
      );
      yield* runFixture(root, output, 'all');
      const report = yield* summary(output);
      expect(report.results.every((result) => result.status === 'reported')).toBe(true);
      const native = knipIssues(report.runDirectory);
      expect(native.find((issue) => issue.file === gateway)?.exports.map((item) => item.name)).toEqual([
        'unusedNeighbor',
      ]);
      expect(native.map(({ file }) => file)).not.toContain('.codex/ignored-neighbor.ts');
      expect(readdirSync(root).filter((name) => name.startsWith('.quality-audit-model-'))).toEqual([]);
      expect(readdirSync(path.join(root, '.codex'))).toContain('ignored-neighbor.ts');
      writeFileSync(path.join(root, KNIP_CONFIG), '{invalid');
      yield* Effect.flip(runFixture(root, output, 'knip'));
      expect(readdirSync(root).filter((name) => name.startsWith('.quality-audit-model-'))).toEqual([]);
    }),
  );
});

const sortedRuns = (entries: readonly string[]) => EffectArray.sort(entries, Order.String);
const runEntries = (output: string) => sortedRuns(readdirSync(output).filter((entry) => entry.startsWith('run-')));
const recordedRun = (report: { readonly runDirectory: string }) => {
  const name = path.basename(report.runDirectory);
  return [name, `${name}.complete.json`];
};

const checkCleanProvenance = Effect.fn(function* testEffect17() {
  const root = yield* createFixture();
  const output = path.join(root, REPORT_DIRECTORY);
  writeFileSync(path.join(root, GITIGNORE_FILE), 'node_modules\n.codex\n');
  yield* Effect.gen(function* commitFixture() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const commands = [
      ['init', '-q'],
      ['add', GITIGNORE_FILE, PACKAGE_JSON, CONFIG_DIRECTORY, 'scripts'],
      [
        '-c',
        `core.hooksPath=${path.join(root, '.git/no-hooks')}`,
        '-c',
        'user.name=Audit test',
        '-c',
        'user.email=audit@example.invalid',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-qm',
        'Fixture source',
      ],
    ];
    yield* Effect.forEach(
      commands,
      (args) =>
        spawner
          .exitCode(ChildProcess.make(NATIVE_GIT, args, { cwd: root }))
          .pipe(Effect.map((code) => expect(Number(code)).toBe(0))),
      { concurrency: 1 },
    );
  });
  yield* runFixture(root, output, 'jscpd');
  const report = yield* summary(output);
  const provenance = yield* Schema.decodeUnknownEffect(ProvenanceSchema)(
    readFileSync(path.join(report.runDirectory, 'provenance.json'), 'utf-8'),
  );
  expect(provenance.sourceState).toBe('clean');
  expect(provenance.workingTreeChanges).toEqual([]);
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'finished audits delete superseded runs but keep unrecorded runs and the last good run after a failure',
    Effect.fn(function* testRunRetention() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      const jscpdConfig = path.join(root, 'quality-audit/jscpd.json');
      const validJscpdConfig = readFileSync(jscpdConfig, 'utf-8');
      yield* runFixture(root, output, 'jscpd');
      const superseded = yield* summary(output);
      // A directory without a completion record may be another audit's live run or caller-owned data, however old.
      const unrecordedRun = 'run-unrecorded';
      const unrecorded = path.join(output, unrecordedRun);
      mkdirSync(unrecorded);
      writeFileSync(path.join(unrecorded, RUN_INVENTORY), '{}');
      const lastWrite = new Date((yield* Clock.currentTimeMillis) - Duration.toMillis(Duration.days(30)));
      utimesSync(path.join(unrecorded, RUN_INVENTORY), lastWrite, lastWrite);
      utimesSync(unrecorded, lastWrite, lastWrite);

      yield* runFixture(root, output, 'jscpd');
      const good = yield* summary(output);
      expect(good.status).toBe('reported');
      expect(existsSync(superseded.runDirectory)).toBe(false);
      expect(runEntries(output)).toEqual(sortedRuns([...recordedRun(good), unrecordedRun]));

      writeFileSync(jscpdConfig, '{invalid');
      const failure = yield* Effect.flip(runFixture(root, output, 'jscpd'));
      expect(Predicate.isTagged(failure, 'QualityAuditError')).toBe(true);
      const failed = yield* summary(output);
      expect(failed.status).toBe('error');
      expect(runEntries(output)).toEqual(sortedRuns([...recordedRun(good), ...recordedRun(failed), unrecordedRun]));
      expect(readFileSync(path.join(good.runDirectory, 'jscpd/report.json'), 'utf-8').length > 0).toBe(true);

      writeFileSync(jscpdConfig, validJscpdConfig);
      yield* runFixture(root, output, 'jscpd');
      const latest = yield* summary(output);
      expect(latest.status).toBe('reported');
      expect(runEntries(output)).toEqual(sortedRuns([...recordedRun(latest), unrecordedRun]));
      expect(readFileSync(path.join(unrecorded, RUN_INVENTORY), 'utf-8')).toBe('{}');
    }),
  );

  suite.effect(
    'missing binaries and an empty source scope fail with preserved summaries',
    Effect.fn(function* testEffect13() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      rmSync(path.join(root, 'node_modules'));
      const missingBinaryError = yield* Effect.flip(runFixture(root, output, 'knip'));
      expect(Predicate.isTagged(missingBinaryError, 'QualityAuditError')).toBe(true);
      const missing = yield* summary(output);
      expect(missing.status).toBe('error');
      const failedDirectory = path.join(missing.runDirectory, 'knip');
      expect(missing.results).toMatchObject([
        {
          coverage: {},
          directory: failedDirectory,
          files: 0,
          findings: 0,
          name: 'knip',
          status: 'error',
        },
      ]);
      writeFileSync(
        path.join(root, 'quality-audit/scope.json'),
        yield* encodeReport({ exclude: [], patterns: ['absent/**/*.ts'] }),
      );
      const emptyScopeError = yield* Effect.flip(runFixture(root, output, 'jscpd'));
      expect(Predicate.isTagged(emptyScopeError, 'QualityAuditError')).toBe(true);
      const empty = yield* summary(output);
      expect(empty.results).toMatchObject([
        {
          coverage: {},
          directory: empty.runDirectory,
          files: 0,
          findings: 0,
          name: 'setup',
          status: 'error',
        },
      ]);
    }),
  );

  suite.effect(
    'the CLI handles forced CI colors, escaped paths, foreign cwd and untracked source provenance',
    Effect.fn(function* testEffect14() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      yield* Effect.gen(function* initializeFixtureRepository() {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner.string(ChildProcess.make(NATIVE_GIT, ['init', '-q', root]));
      });
      const executable = path.join(root, 'scripts/quality audit.mts');
      copyFileSync(path.join(appRoot, 'scripts/quality-audit.mts'), executable);
      copyFileSync(
        path.join(appRoot, 'scripts/quality-cli-lifecycle.mts'),
        path.join(root, 'scripts/quality-cli-lifecycle.mts'),
      );
      for (const file of ['knip-model.mts', 'knip-runtime-model.mts', 'import-clone-evidence.mts']) {
        copyFileSync(path.join(appRoot, CONFIG_DIRECTORY, file), path.join(root, CONFIG_DIRECTORY, file));
      }
      const result = yield* collectToolingProcess(
        ChildProcess.make(process.execPath, [executable, '--tool', 'knip', '--output', output], {
          cwd: tmpdir(),
          env: {
            CI: 'true',
            FORCE_COLOR: '1',
            GITHUB_ACTIONS: 'true',
            KNIP_DISABLE_RAW_TRANSFER: '0',
            NO_COLOR: '1',
            PATH: `/usr/bin:${yield* Config.String('PATH')}`,
          },
          extendEnv: true,
          stderr: 'pipe',
          stdin: 'ignore',
          stdout: 'pipe',
        }),
      ).pipe(Effect.scoped, Effect.timeout('60 seconds'));
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      const report = yield* summary(output);
      expect(report.status).toBe('reported');
      expect(readFileSync(path.join(report.runDirectory, 'knip/stderr.txt'), 'utf-8')).toBe('');
      const provenance = yield* Schema.decodeUnknownEffect(ProvenanceSchema)(
        readFileSync(path.join(report.runDirectory, 'provenance.json'), 'utf-8'),
      );
      expect(provenance.sourceState).toBe('modified');
      expect(provenance.workingTreeChanges.some((file) => file === '?? scripts/index.ts')).toBe(true);
      expect(!provenance.workingTreeChanges.some((file) => file.startsWith('?? reports/'))).toBe(true);
    }),
  );

  suite.effect(
    'output inside a source root fails before creating analyzer snapshots',
    Effect.fn(function* testEffect15() {
      const root = yield* createFixture();
      const output = path.join(root, 'scripts/reports');
      const sourceOutputError = yield* Effect.flip(runFixture(root, output, 'all'));
      expect(Predicate.isTagged(sourceOutputError, 'QualityAuditError')).toBe(true);
      const report = yield* summary(output);
      expect(report.results[0]?.name).toBe('setup');
      expect(readdirSync(report.runDirectory)).toEqual([]);
      expect(readdirSync(path.join(root, '.codex'))).toEqual([CALLER_OWNED_FILE]);
    }),
  );

  suite.effect(
    'symlink output cannot place snapshots in source roots but permits report targets',
    Effect.fn(function* testEffect16() {
      const root = yield* createFixture();
      const output = path.join(root, 'reports-link');
      const sourceOutput = path.join(root, 'scripts/reports');
      const safeOutput = path.join(root, REPORT_DIRECTORY);
      mkdirSync(sourceOutput);
      symlinkSync(sourceOutput, output, 'dir');
      const symlinkOutputError = yield* Effect.flip(runFixture(root, output, 'all'));
      expect(Predicate.isTagged(symlinkOutputError, 'QualityAuditError')).toBe(true);
      const rejected = yield* summary(output);
      expect(rejected.results[0]?.name).toBe('setup');
      expect(rejected.results[0]?.status).toBe('error');
      expect(readdirSync(rejected.runDirectory)).toEqual([]);
      expect(readdirSync(path.join(root, '.codex'))).toEqual([CALLER_OWNED_FILE]);

      rmSync(output);
      mkdirSync(safeOutput);
      symlinkSync(safeOutput, output, 'dir');
      yield* runFixture(root, output, 'jscpd');
      const accepted = yield* summary(output);
      expect(accepted.status).toBe('reported');
    }),
  );

  suite.effect('custom output does not mark clean source provenance as modified', checkCleanProvenance);

  suite.effect(
    'narrowed workspace and Fallow source discovery produce coverage errors',
    Effect.fn(function* testEffect18() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      mkdirSync(path.join(root, STOREFRONT_WORKSPACE));
      writeFileSync(
        path.join(root, 'akros-storefront/package.json'),
        yield* encodeReport({ name: STOREFRONT_WORKSPACE, private: true }),
      );
      mkdirSync(path.join(root, 'packages/omitted'), { recursive: true });
      writeFileSync(
        path.join(root, 'packages/omitted/package.json'),
        yield* encodeReport({ name: 'omitted', private: true }),
      );
      const narrowedWorkspaceError = yield* Effect.flip(runFixture(root, output, 'knip'));
      expect(Predicate.isTagged(narrowedWorkspaceError, 'QualityAuditError')).toBe(true);
      const narrowed = yield* summary(output);
      expect(narrowed.results[0]?.status).toBe('reported');
      expect(narrowed.results.at(-1)?.name).toBe('coverage');
      expect(narrowed.results.at(-1)?.status).toBe('error');
      expect(narrowed.results.some((result) => result.name === 'coverage' && result.status === 'error')).toBe(true);
      mkdirSync(path.join(root, 'vendor/omitted'), { recursive: true });
      writeFileSync(
        path.join(root, 'vendor/omitted/package.json'),
        yield* encodeReport({ name: 'omitted-vendor', private: true }),
      );
      const missingVendorError = yield* Effect.flip(runFixture(root, output, 'knip'));
      expect(Predicate.isTagged(missingVendorError, 'QualityAuditError')).toBe(true);
      const missingVendor = yield* summary(output);
      expect(missingVendor.results.at(-1)?.status).toBe('error');
      writeFileSync(
        path.join(root, 'quality-audit/fallow.json'),
        yield* encodeReport({
          ignorePatterns: ['scripts/**', 'node_modules/**', 'packages/**'],
        }),
      );
      const omittedSourceError = yield* Effect.flip(runFixture(root, output, 'fallow'));
      expect(Predicate.isTagged(omittedSourceError, 'QualityAuditError')).toBe(true);
      const omitted = yield* summary(output);
      expect(omitted.results.some((result) => result.name === 'coverage' && result.status === 'error')).toBe(true);
      expect(coverageDiff(omitted.runDirectory).missing).toContain(SCRIPT_ENTRY);
    }),
  );

  suite.effect(
    'a selected tool with the wrong installed version fails before launch',
    Effect.fn(function* testEffect19() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      // Replace only the fixture's symlink; never mutate the shared installed dependencies.
      rmSync(path.join(root, 'node_modules'));
      mkdirSync(path.join(root, 'node_modules/knip/bin'), { recursive: true });
      writeFileSync(path.join(root, 'node_modules/knip/bin/knip.js'), 'must never execute');
      writeFileSync(path.join(root, 'node_modules/knip/package.json'), yield* encodeReport({ version: '0.0.0' }));
      const versionError = yield* Effect.flip(runFixture(root, output, 'knip'));
      expect(Predicate.isTagged(versionError, 'QualityAuditError')).toBe(true);
      const mismatch = yield* summary(output);
      expect(readFileSync(path.join(mismatch.runDirectory, 'knip/stdout.txt'), 'utf-8')).toBe('');
    }),
  );

  suite.effect(
    'jscpd accepts only its config banner and preserves additional diagnostics on failure',
    Effect.fn(function* testAnalyzerDiagnostics() {
      const root = yield* createFixture();
      const output = path.join(root, REPORT_DIRECTORY);
      // Replace only the fixture symlink, retaining the real installed tools unchanged.
      rmSync(path.join(root, 'node_modules'));
      const toolDirectory = path.join(root, 'node_modules/jscpd');
      mkdirSync(toolDirectory, { recursive: true });
      writeFileSync(path.join(toolDirectory, PACKAGE_JSON), yield* encodeReport({ type: 'module', version: '5.1.2' }));
      const report = yield* encodeReport({
        duplicates: [],
        statistics: { total: { clones: 0, sources: 2 } },
      });
      const warning = 'Warning: unable to parse scripts/dead.ts';
      for (const diagnostic of ['', `${warning}\n`]) {
        writeFileSync(
          path.join(toolDirectory, 'run-jscpd.js'),
          [
            "import { writeFileSync } from 'node:fs';",
            "import path from 'node:path';",
            "console.error('Using config from ' + process.argv[3]);",
            `process.stderr.write(${JSON.stringify(diagnostic)});`,
            `writeFileSync(path.join(process.argv[5], 'jscpd-report.json'), ${JSON.stringify(report)});`,
          ].join('\n'),
        );
        if (diagnostic) {
          const issue = yield* Effect.flip(runFixture(root, output, 'jscpd'));
          expect(Predicate.isTagged(issue, 'QualityAuditError')).toBe(true);
        } else {
          yield* runFixture(root, output, 'jscpd');
        }
        const result = yield* summary(output);
        const directory = path.join(result.runDirectory, 'jscpd');
        expect(result.status).toBe(diagnostic ? 'error' : 'reported');
        expect(JSON.parse(readFileSync(path.join(directory, 'jscpd-report.json'), 'utf-8'))).toEqual(
          JSON.parse(report),
        );
        if (diagnostic) {
          expect(result.results[0]?.status).toBe('error');
          expect(readdirSync(directory)).toContain('validation-error.txt');
        }
      }
    }),
  );

  suite.effect('external report directories preserve valid Fallow exclusions and source coverage', () =>
    Effect.gen(function* externalReportDirectory() {
      const root = yield* createFixture();
      const output = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(path.join(tmpdir(), 'ontos-external-report-'))),
        (directory) => Effect.sync(() => rmSync(directory, { force: true, recursive: true })),
      );
      const rules = path.join(root, 'tools/oxlint/effect-native/tests');
      mkdirSync(path.join(rules, 'fixtures'), { recursive: true });
      writeFileSync(path.join(rules, 'fixtures/invalid.ts'), 'export const invalid = true;\n');
      writeFileSync(path.join(rules, 'valid.ts'), 'export const valid = true;\n');
      const generatedTypes = path.join(root, 'apps/shell/@mf-types/remote');
      mkdirSync(generatedTypes, { recursive: true });
      writeFileSync(path.join(root, GITIGNORE_FILE), '**/@mf-types/\n');
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const initialized = yield* spawner.exitCode(ChildProcess.make(NATIVE_GIT, ['init', '-q'], { cwd: root }));
      expect(Number(initialized)).toBe(0);
      writeFileSync(path.join(generatedTypes, 'index.d.ts'), 'export declare const remoteComponent: unknown;\n');
      yield* runFixture(root, output, 'fallow');
      const result = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(SummarySchema))(
        readFileSync(path.join(output, SUMMARY_FILE), 'utf-8'),
      );
      expect(result.status).toBe('reported');
      expect(result.results.length).toBe(4);
      expect(result.results.every((row) => row.status === 'reported' && row.files > 0)).toBeTruthy();
      const coverage = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            extra: Schema.Array(Schema.String),
            intendedSources: Schema.Number,
            missing: Schema.Array(Schema.String),
          }),
        ),
      )(readFileSync(path.join(result.runDirectory, COVERAGE_REPORT), 'utf-8'));
      // The neighboring test, both authored scripts and the copied Knip reporter count toward coverage.
      expect(coverage).toEqual({ extra: [], intendedSources: 4, missing: [] });
      expect(result.results.some((row) => row.name === FALLOW_HEALTH && row.findings > 0)).toBeTruthy();
      expect(readFileSync(path.join(result.runDirectory, 'configs/fallow.json'), 'utf-8')).toBe(
        readFileSync(path.join(root, 'quality-audit/fallow.json'), 'utf-8'),
      );
    }),
  );
});
