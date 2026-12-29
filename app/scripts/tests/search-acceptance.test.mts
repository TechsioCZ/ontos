import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Config, ConfigProvider, Effect, FileSystem, Path, Predicate, Schema } from 'effect';
import type { Scope } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { describe, expect, it } from 'effect-rstest';

import {
  runSearchAcceptance,
  searchAcceptanceInventoryRevision,
  searchAcceptanceSuites,
} from '../search-acceptance.mts';
import {
  commerceAcceptanceInventoryH,
  commerceAcceptanceInventoryHRevision,
  commerceAcceptanceScenariosH,
  coreAcceptanceScenariosH,
  commerceSqlSuite,
  coreSqlSuite,
  missingEvidence,
  missingFile,
  missingInfrastructure,
  missingOwner,
  processFailure,
} from '../search-evidence/inventory-h.mts';
import { acceptanceInventoryJ } from '../search-evidence/inventory-j.mts';
import { decodeSearchEvidenceLine, searchEvidenceRowKey } from '../search-evidence/schema.mts';
import { collectToolingProcess } from './tooling-process-fixture.mts';

const processingFile = 'search-representation-processing.test.ts';
const appRoot = fileURLToPath(new URL('../..', import.meta.url));
const script = fileURLToPath(new URL('../search-acceptance.mts', import.meta.url));
const dryRun = '--dry-run';
const proof = '--proof';
const scenarioFlag = '--scenario';
const defaultOptions = {
  benchmark: false,
  commerce: false,
  dryRun: false,
  integration: false,
  native: false,
  proof: false,
};
const pass = 'PASS';
const fail = 'FAIL';

const blocked = 'BLOCKED';
const notRun = 'NOT RUN';
const selected = 'selected';
const businessAcceptance = 'business-acceptance';

const invoke = (args: readonly string[], env: Record<string, string | undefined> = {}) =>
  collectToolingProcess(
    ChildProcess.make(process.execPath, [script, ...args], {
      cwd: appRoot,
      env,
      extendEnv: true,
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'pipe',
    }),
  ).pipe(Effect.scoped);

const runWithNode = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const summaryLine = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      status: Schema.String,
    }),
  ),
);
const visibleProduct = 'visible-product';
const artifactRef = 'artifacts/native/h1-guest.jsonl';
const ownerContractVersions = { assortment: 'v1' };
const basis = {
  configRevision: 'guest-config-1',
  projectionRevision: 'generation-1',
  runId: 'native-proof-1',
};
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const entries = [
  ...commerceAcceptanceInventoryH,
  ...coreAcceptanceScenariosH.map(({ entry }) => entry),
  ...acceptanceInventoryJ,
];
const h1Retail = 'commerce/#1704/H1-02/d24-retail/NATIVE_COMPOSITION';
const h1B2b = 'commerce/#1704/H1-02/d24-b2b/NATIVE_COMPOSITION';
const h1Guest = 'commerce/#1704/H1-01/d24/NATIVE_COMPOSITION';
const coreSql = 'core/#1676/CORE-SQL/runtime-role/POSTGRESQL';
const restart = 'commerce/#1704/H1-07/restart/POSTGRESQL';
const englishRelevance = 'commerce/#1708/H5-R04/d24/NATIVE_COMPOSITION';
const tenantAKey = 'commerce/#1705/H2-01/d24-tenant-a/NATIVE_COMPOSITION';
const tenantBKey = 'commerce/#1705/H2-01/d24-tenant-b/NATIVE_COMPOSITION';
const affectedPolicy = 'commerce/#1706/H3-11/reference/UNIT_REFERENCE';
const independentFacets = 'commerce/#1706/H3-05/reference/UNIT_REFERENCE';
const projectionLifecycle = 'projection-lifecycle.test.ts';
const configLifecycle = 'configuration-lifecycle.test.ts';
const differentialFile = 'search-structured-differential.test.ts';
const oracleScenario = 'commerce/#1706/H3-05/differential/POSTGRESQL';
const facetsFile = 'facets.test.ts';
const queryOutcomeFile = 'query-outcome.test.ts';
const unitTests = 'tests/unit';
const commerceDirectory = 'verticals/commerce-search';
const coreDirectory = 'packages/core-runtime';
const lexicalFile = 'lexical-plan.test.ts';
const queryGroupsFile = 'query-groups.test.ts';
const lexicalReference = 'commerce/#1708/H5-R03/reference/UNIT_REFERENCE';
const blankReference = 'commerce/#1707/H4-01/reference/UNIT_REFERENCE';
const subjectChange = 'commerce/#1705/H2-05/d24-subject-changed/NATIVE_COMPOSITION';
const oracleFile = 'search-structured-business-cases.test.ts';
const provisioned = { APP_ENV_PATH: '/dev/null', CI: 'true' };
const unprovisioned = { CI: 'false' };

const inventoryEntry = (key: string) =>
  Effect.fromNullishOr(entries.find((entry) => searchEvidenceRowKey(entry) === key));

const proofFixture = (
  key: string,
  options: {
    readonly artifact?: string;
    readonly buildSha?: string;
    readonly inventoryRevision?: string;
    readonly outcomeCode?: string | undefined;
    readonly recordRef?: string;
    readonly reportedKey?: string;
    readonly reportedVersions?: Readonly<Record<string, string>>;
    readonly scope?: (typeof entries)[number]['scopedFixtureRefs'];
    readonly status?: typeof pass | typeof fail;
  } = {},
) =>
  Effect.gen(function* writeProof() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.makeTempDirectoryScoped();
    const manifestFile = path.join(temp, 'manifest.json');
    const evidenceFile = path.join(temp, 'evidence.jsonl');
    const head = yield* collectToolingProcess(
      ChildProcess.make('git', ['rev-parse', 'HEAD'], { cwd: appRoot, stdout: 'pipe' }),
    ).pipe(Effect.scoped);
    expect(head.status, head.stderr).toBe(0);
    const runBasis = { ...basis, buildSha: options.buildSha ?? head.stdout.trim() };
    const entry = yield* inventoryEntry(key);
    const reported = yield* inventoryEntry(options.reportedKey ?? key);
    const { outcomeCodes: _outcomeCodes, reasonCodes: _reasonCodes, ...identity } = reported;
    const manifest = {
      basis: runBasis,
      fixtures: [
        {
          fixtureId: entry.fixtureId,
          fixtureRevision: entry.fixtureRevision,
          recordRefs: [visibleProduct],
        },
      ],
      inventoryRevision: options.inventoryRevision ?? searchAcceptanceInventoryRevision,
      scenarios: { [key]: { artifactRefs: [artifactRef], disabledFeatures: [], ownerContractVersions } },
    };
    const observedSafeFields =
      options.outcomeCode === undefined
        ? { fixtureRecordRefs: [options.recordRef ?? visibleProduct], httpStatus: 200, total: 1 }
        : { outcomeCode: options.outcomeCode };
    const executed = {
      ...identity,
      ...runBasis,
      artifactRef: options.artifact ?? artifactRef,
      caseCount: 1,
      observedSafeFields,
      ownerContractVersions: options.reportedVersions ?? ownerContractVersions,
      scopedFixtureRefs: options.scope ?? identity.scopedFixtureRefs,
    };
    const row =
      options.status === fail
        ? { ...executed, reasonCode: processFailure, status: fail }
        : { ...executed, status: pass };
    yield* fs.writeFileString(manifestFile, yield* encode(manifest));
    yield* fs.writeFileString(evidenceFile, `${yield* encode(row)}\n`);
    const inputs = [proof, '--manifest', manifestFile, '--evidence', evidenceFile];
    return { args: [...inputs, scenarioFlag, key], evidenceFile, inputs, manifestFile, scenario: key };
  });

const discoveryFixture = (directory: string, project: 'unit' | 'integration', withTestDirectory = true) =>
  Effect.gen(function* createDiscoveryFixture() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped();
    const packageRoot = path.join(root, directory);
    const tests = path.join(packageRoot, 'tests', project);
    const config = path.join(packageRoot, 'rstest.config.ts');
    const head = yield* spawner.string(ChildProcess.make('git', ['rev-parse', 'HEAD'], { cwd: appRoot }));
    const createTestDirectory = fs.makeDirectory(tests, { recursive: true });
    yield* withTestDirectory ? createTestDirectory : fs.makeDirectory(packageRoot, { recursive: true });
    return {
      configure: (excluded: readonly string[], active = true) => {
        const exclude = excluded.map((file) => `'tests/${project}/${file}'`).join(',');
        return fs.writeFileString(
          config,
          `export default { projects: [${active ? '' : '// '}{ exclude: [${exclude}], include: ['tests/${project}/**/*.test.ts'], name: '${project}' }\n] };`,
        );
      },
      createTestDirectory,
      run: (options: Parameters<typeof runSearchAcceptance>[0]) =>
        runSearchAcceptance(options).pipe(
          Effect.provideService(Path.Path, { ...path, fromFileUrl: () => Effect.succeed(root) }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
            ...spawner,
            string: () => Effect.succeed(head),
          }),
        ),
      write: (file: string) => fs.writeFileString(path.join(tests, file), 'export {};'),
    };
  });

type Diagnostic = Effect.Success<ReturnType<typeof runSearchAcceptance>>['diagnostics'][number];
const missingPaths = (diagnostic: Diagnostic) => diagnostic.missing;
const suiteCommand = (diagnostic: Diagnostic) => diagnostic.command;
const scenarioRow = (result: Effect.Success<ReturnType<typeof runSearchAcceptance>>, scenario: string) =>
  result.rows.find((row) => searchEvidenceRowKey(row) === scenario);

const checkProducer = (
  discovery: Effect.Success<ReturnType<typeof discoveryFixture>>,
  scenario: string,
  file: string,
  outcomeCode?: string,
  excludedOnDisk = false,
) =>
  Effect.gen(function* verifyProducer() {
    const fixture = yield* proofFixture(scenario, { outcomeCode });
    const options = { ...defaultOptions, proof: true, scenario };
    const imported = { ...options, evidence: fixture.evidenceFile, manifest: fixture.manifestFile };
    const assertMissing = (missing: string) =>
      Effect.gen(function* checkMissingProducer() {
        const rejection = yield* discovery.run(imported).pipe(Effect.flip);
        expect(Predicate.isTagged(rejection, 'SearchAcceptanceRejected')).toBe(true);
        const result = yield* discovery.run(options);
        expect(result.exitCode).toBe(1);
        const row = scenarioRow(result, scenario);
        expect(row).toMatchObject({ reasonCode: missingFile, status: blocked });
        if (excludedOnDisk && missing === 'rstest.config.ts (unit project)') {
          expect(result.diagnostics.flatMap(missingPaths)).toContain(missing);
        } else {
          expect(result.diagnostics.flatMap(suiteCommand)).not.toContain(missing);
        }
      });
    if (excludedOnDisk) {
      yield* discovery.write(file);
      yield* discovery.configure([], false);
      yield* assertMissing('rstest.config.ts (unit project)');
    }
    yield* discovery.configure(excludedOnDisk ? [file] : []);
    yield* assertMissing(`${unitTests}/${file}`);
    yield* discovery.write(file);
    yield* discovery.configure([]);
    const accepted = yield* discovery.run(imported);
    expect(accepted.exitCode).toBe(0);
    expect(scenarioRow(accepted, scenario)?.status).toBe(pass);
  });

const metricDiscovery = (files: readonly string[] = [oracleFile]) =>
  Effect.gen(function* createOracleFixture() {
    const fixture = yield* discoveryFixture(coreDirectory, 'integration');
    yield* fixture.configure([]);
    yield* Effect.forEach(files, fixture.write, { discard: true });
    return fixture.run;
  });

const selectedSummary = (status: string) => ({ id: selected, kind: 'summary', status });
const suiteSummary = (id: string, status: string) => ({ id, kind: 'suite-execution', status });
const recordingPnpm = Effect.gen(function* createRecordingChild() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const pnpm = path.join(dir, 'pnpm');
  yield* fs.writeFileString(
    pnpm,
    `#!/bin/sh\n[ -z "\${ONTOS_RSTEST_JSON_REPORT+x}" ] || exit 99\nprintf "%s\\n" "$@" >> "$RECORDED_ARGS"\nexit "\${PNPM_TEST_EXIT:-0}"\n`,
  );
  yield* fs.chmod(pnpm, 0o700);
  return { PATH: `${dir}:${yield* Config.String('PATH')}`, RECORDED_ARGS: path.join(dir, 'args') };
});

const readOutput = (stdout: string) =>
  Effect.gen(function* readAcceptanceOutput() {
    const lines = stdout.trimEnd().split('\n');
    const count = entries.length;
    const rows = yield* Effect.forEach((line: string) => decodeSearchEvidenceLine(line))(lines.slice(0, count));
    const summaries = yield* Effect.forEach((line: string) => summaryLine(line))(lines.slice(count));
    return { rows, summaries };
  });

describe('Search acceptance evidence runner', () => {
  it.effect('emits one strict JSON line per inventory row, with separate summaries and no dry-run PASS', () =>
    runWithNode(
      Effect.gen(function* inspectDryRun() {
        const result = yield* invoke([dryRun, '--commerce', '--native', '--benchmark']);
        expect(result.status, result.stderr).toBe(0);
        const { rows, summaries } = yield* readOutput(result.stdout);
        const keys = rows.map(searchEvidenceRowKey);
        expect(new Set(keys).size).toBe(keys.length);
        expect(rows.some(({ status }) => status === pass)).toBe(false);
        // Owner notice intake is no longer blocked on a decision; without row evidence it is simply not run.
        const intake = rows.filter(({ scenarioId }) => scenarioId === 'OWNER-SIGNAL-INTAKE');
        expect(intake.map(({ issue }) => issue).toSorted((left, right) => left - right)).toEqual([1686, 1698, 1699]);
        expect(intake.every(({ status }) => status === notRun)).toBe(true);
        expect(summaries.map(({ id }) => id)).toEqual(
          expect.arrayContaining([
            'core-foundation',
            'sql',
            'commerce-native',
            'ontos-native',
            'benchmark',
            'implementation-blockers',
            businessAcceptance,
          ]),
        );
        expect(summaries.some(({ status }) => status === pass)).toBe(false);
        expect(rows.some(({ boundary, consumer }) => boundary === 'NATIVE_COMPOSITION' && consumer === 'ontos')).toBe(
          true,
        );
      }),
    ),
  );

  it.effect('admits a named native result without making unselected owners part of the proof gate', () =>
    runWithNode(
      Effect.gen(function* inspectPassingProof() {
        const fixture = yield* proofFixture(h1Guest);
        const result = yield* invoke(fixture.args);
        expect(result.status, result.stderr).toBe(0);
        const { rows, summaries } = yield* readOutput(result.stdout);
        expect(rows.filter(({ status }) => status === pass).map(searchEvidenceRowKey)).toEqual([fixture.scenario]);
        expect(summaries).toContainEqual({ id: selected, kind: 'summary', status: pass });
        expect(summaries).toContainEqual({ id: businessAcceptance, kind: 'summary', status: blocked });
      }),
    ),
  );

  it.effect('checks every native proof in a batch and names both failed and unreadable scenarios', () =>
    runWithNode(
      Effect.gen(function* verifyBatch() {
        const guest = yield* proofFixture(h1Guest);
        const retail = yield* proofFixture(h1Retail);
        const business = yield* proofFixture(h1B2b, { status: fail });
        const batch = ['verify-native', '--expected', '2'];
        const first = [guest.scenario, guest.manifestFile, guest.evidenceFile];
        const second = [retail.scenario, retail.manifestFile, retail.evidenceFile];
        const accepted = yield* invoke([...batch, ...first, ...second]);
        expect(accepted.status, accepted.stderr).toBe(0);
        expect((yield* invoke([...batch, ...first])).status).toBe(1);
        expect((yield* invoke([...batch, ...first, ...first])).status).toBe(1);

        const rejected = yield* invoke([
          ...batch,
          business.scenario,
          business.manifestFile,
          business.evidenceFile,
          guest.scenario,
          `${guest.manifestFile}.missing`,
          guest.evidenceFile,
        ]);
        expect(rejected.status).toBe(1);
        expect(rejected.stderr).toContain(h1B2b);
        expect(rejected.stderr).toContain(h1Guest);
        expect(rejected.stderr).toContain('Invalid or missing trusted run manifest.');
      }),
    ),
  );

  it.effect('requires separate native evidence for each Current company binding', () =>
    runWithNode(
      Effect.gen(function* companyRows() {
        for (const key of [
          h1B2b,
          'commerce/#1705/H2-02/d24-b2b-a/NATIVE_COMPOSITION',
          'commerce/#1705/H2-02/d24-b2b-b/NATIVE_COMPOSITION',
        ]) {
          const unchecked = yield* invoke([proof, scenarioFlag, key]);
          const { rows } = yield* readOutput(unchecked.stdout);
          expect(rows.find((row) => searchEvidenceRowKey(row) === key)).toMatchObject({
            reasonCode: missingEvidence,
            scopedFixtureRefs: { subjectClass: 'b2b' },
            status: notRun,
          });
          const fixture = yield* proofFixture(key);
          const result = yield* invoke(fixture.args);
          expect(result.status, result.stderr).toBe(0);
          const admitted = yield* readOutput(result.stdout);
          expect(admitted.rows.filter(({ status }) => status === pass).map(searchEvidenceRowKey)).toEqual([key]);
        }
      }),
    ),
  );
  it.effect('requires evidence for Current Retail and admits it only for the H1 owner journey', () =>
    runWithNode(
      Effect.gen(function* inspectRetailProof() {
        const unchecked = yield* invoke([proof, scenarioFlag, h1Retail]);
        expect(unchecked.status).toBe(1);
        const { rows } = yield* readOutput(unchecked.stdout);
        expect(rows.find((row) => searchEvidenceRowKey(row) === h1Retail)).toMatchObject({
          reasonCode: missingEvidence,
          scopedFixtureRefs: { subjectClass: 'retail' },
          status: notRun,
        });
        const fixture = yield* proofFixture(h1Retail);
        const result = yield* invoke(fixture.args);
        expect(result.status, result.stderr).toBe(0);
        const admitted = yield* readOutput(result.stdout);
        expect(admitted.rows.filter(({ status }) => status === pass).map(searchEvidenceRowKey)).toEqual([h1Retail]);
        expect(admitted.summaries).toContainEqual({ id: businessAcceptance, kind: 'summary', status: blocked });
        const stale = yield* proofFixture(h1Retail, {
          inventoryRevision: searchAcceptanceInventoryRevision.replace(
            commerceAcceptanceInventoryHRevision,
            'd26-h-v4',
          ),
        });
        const rejected = yield* invoke(stale.args);
        expect(rejected.status).toBe(1);
      }),
    ),
  );

  it.effect('requires fresh native evidence for localized Content without unblocking recovery or capacity', () =>
    runWithNode(
      Effect.gen(function* inspectContentProof() {
        const localized = 'commerce/#1706/H3-07/d24/NATIVE_COMPOSITION';
        const unchecked = yield* invoke([proof, scenarioFlag, localized]);
        expect(unchecked.status).toBe(1);
        const { rows } = yield* readOutput(unchecked.stdout);
        expect(rows.find((row) => searchEvidenceRowKey(row) === localized)).toMatchObject({
          reasonCode: missingEvidence,
          status: notRun,
        });
        for (const key of [
          'commerce/#1707/H4-12/worker/NATIVE_COMPOSITION',
          'commerce/#1708/H5-F01/content/CAPACITY',
        ]) {
          expect(rows.find((row) => searchEvidenceRowKey(row) === key)).toMatchObject({
            reasonCode: 'OWNER_PREREQUISITE',
            status: blocked,
          });
        }
        const stale = yield* proofFixture(localized, {
          inventoryRevision: searchAcceptanceInventoryRevision.replace(
            commerceAcceptanceInventoryHRevision,
            'd26-h-v8',
          ),
        });
        const rejected = yield* invoke(stale.args);
        expect(rejected.status).toBe(1);
      }),
    ),
  );

  it.effect('exits nonzero on selected failed, blocked or unexecuted proof', () =>
    runWithNode(
      Effect.gen(function* inspectNonPassingProofs() {
        const fixture = yield* proofFixture(h1Guest, { status: fail });
        const failed = yield* invoke(fixture.args);
        const unexecuted = yield* invoke([proof, scenarioFlag, fixture.scenario]);
        const dependency = yield* invoke([proof, scenarioFlag, 'commerce/#1705/H2-02/d24-retail/NATIVE_COMPOSITION']);
        const results = [
          [failed, fail],
          [unexecuted, notRun],
          [dependency, blocked],
        ] as const;
        yield* Effect.forEach(([result, status]: (typeof results)[number]) =>
          Effect.gen(function* checkVerdict() {
            expect(result.status).toBe(1);
            const { summaries } = yield* readOutput(result.stdout);
            expect(summaries).toContainEqual({ id: selected, kind: 'summary', status });
          }),
        )(results);
      }),
    ),
  );

  it.effect('refuses unsafe fixture observations before emitting rows', () =>
    runWithNode(
      Effect.gen(function* inspectUnsafeProof() {
        const fixture = yield* proofFixture(h1Guest, { recordRef: 'not-approved' });
        const result = yield* invoke(fixture.args);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
      }),
    ),
  );

  it.effect('refuses a stale artifact even when the asserted result is otherwise valid', () =>
    runWithNode(
      Effect.gen(function* inspectStaleProof() {
        const fixture = yield* proofFixture(h1Guest, { artifact: 'artifacts/native/other-run.jsonl' });
        const result = yield* invoke(fixture.args);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
      }),
    ),
  );

  it.effect('refuses stale owner versions and a typed D24 PASS without its observed outcome before emitting rows', () =>
    runWithNode(
      Effect.gen(function* inspectNativeClaims() {
        const stale = yield* proofFixture(h1Guest, { reportedVersions: { assortment: 'v0' } });
        const missing = yield* proofFixture('commerce/#1707/H4-03/d24/NATIVE_COMPOSITION');
        for (const fixture of [stale, missing]) {
          const result = yield* invoke(fixture.args);
          expect(result.status).toBe(1);
          expect(result.stdout).toBe('');
        }
      }),
    ),
  );

  it.effect('selects the J provider blocker and rejects an H-only manifest', () =>
    runWithNode(
      Effect.gen(function* inspectCombinedInventory() {
        const key = 'commerce/#1815/J2-01/provider/NATIVE_COMPOSITION';
        const result = yield* invoke([proof, scenarioFlag, key]);
        expect(result.status, result.stderr).toBe(1);
        const { rows, summaries } = yield* readOutput(result.stdout);
        const provider = rows.find((row) => searchEvidenceRowKey(row) === key);
        expect(provider).toMatchObject({
          dependencyIssue: 1815,
          dependencyOwner: 'Search capability / approved provider',
          status: blocked,
        });
        expect(summaries).toContainEqual(selectedSummary(blocked));

        const stale = yield* proofFixture(h1Guest, { inventoryRevision: commerceAcceptanceInventoryHRevision });
        const rejected = yield* invoke(stale.args);
        expect(rejected.status).toBe(1);
        expect(rejected.stdout).toBe('');
      }),
    ),
  );

  it.effect('binds blank and restart outcomes to the exact assertion and boundary', () =>
    runWithNode(
      Effect.forEach(([outcomeCode, otherCode, id]: readonly [string, string, string]) =>
        Effect.forEach(['reference/UNIT_REFERENCE', 'd24/NATIVE_COMPOSITION'], (boundary) =>
          Effect.gen(function* checkOutcome() {
            const key = `commerce/#1707/${id}/${boundary}`;
            const matching = yield* proofFixture(key, { outcomeCode });
            const result = yield* invoke(matching.args);
            expect(result.status, result.stderr).toBe(0);
            const { rows } = yield* readOutput(result.stdout);
            expect(rows.filter(({ status }) => status === pass).map(searchEvidenceRowKey)).toEqual([key]);
            const swapped = yield* proofFixture(key, { outcomeCode: otherCode });
            const rejected = yield* invoke(swapped.args);
            expect(rejected.status).toBe(1);
          }),
        ),
      )([
        ['EMPTY_QUERY', 'RESTART_REQUIRED', 'H4-01'],
        ['RESTART_REQUIRED', 'EMPTY_QUERY', 'H4-09'],
      ]),
    ),
  );

  it.effect('requires a Current B2B binding for subject change, not for revocation or locale change', () =>
    runWithNode(
      Effect.gen(function* inspectSubjectTransition() {
        const result = yield* invoke([proof, scenarioFlag, subjectChange]);
        expect(result.status, result.stderr).toBe(1);
        const { rows, summaries } = yield* readOutput(result.stdout);
        const d24 = rows.find((row) => searchEvidenceRowKey(row) === subjectChange);
        expect(d24).toMatchObject({
          reasonCode: missingEvidence,
          scopedFixtureRefs: { subjectClass: 'b2b' },
          status: notRun,
        });
        expect(summaries).toContainEqual(selectedSummary(notRun));
        const browser = rows.find(
          ({ scenarioId, variant }) => scenarioId === 'H2-05' && variant === 'd25-subject-changed',
        );
        expect(browser).toMatchObject({
          dependencyIssue: 1575,
          status: blocked,
        });

        const fixture = yield* proofFixture(subjectChange);
        const transition = yield* invoke(fixture.args);
        expect(transition.status, transition.stderr).toBe(0);
        expect((yield* readOutput(transition.stdout)).summaries).toContainEqual(selectedSummary(pass));
        yield* Effect.forEach(['revoked', 'locale-changed'], (variant) =>
          Effect.gen(function* admitIndependentTransition() {
            const independent = yield* proofFixture(`commerce/#1705/H2-05/d24-${variant}/NATIVE_COMPOSITION`);
            const accepted = yield* invoke(independent.args);
            expect(accepted.status, accepted.stderr).toBe(0);
            expect((yield* readOutput(accepted.stdout)).summaries).toContainEqual(selectedSummary(pass));
          }),
        );
      }),
    ),
  );

  it.effect('requires independent Guest evidence for private preview even when hidden-pair evidence exists', () =>
    runWithNode(
      Effect.gen(function* checkPreviewProducer() {
        const preview = 'commerce/#1705/H2-09/d24/NATIVE_COMPOSITION';
        const unchecked = yield* invoke([proof, scenarioFlag, preview]);
        expect(unchecked.status).toBe(1);
        const { rows } = yield* readOutput(unchecked.stdout);
        expect(rows.find((row) => searchEvidenceRowKey(row) === preview)).toMatchObject({
          fixtureId: 'disclosure-isolation',
          reasonCode: missingEvidence,
          routeOrOperation: 'storefrontSearch',
          scopedFixtureRefs: { subjectClass: 'guest' },
          status: notRun,
        });
        const relabelled = yield* proofFixture(preview, {
          reportedKey: 'commerce/#1705/H2-03/d24/NATIVE_COMPOSITION',
        });
        const rejected = yield* invoke(relabelled.args);
        expect(rejected.status).toBe(1);
        expect(rejected.stdout).toBe('');
      }),
    ),
  );

  it.effect('admits only producers discovered in the active focused Rstest project', () =>
    runWithNode(
      Effect.gen(function* checkDiscovery() {
        const commerce = yield* discoveryFixture(commerceDirectory, 'unit');
        const core = yield* discoveryFixture(coreDirectory, 'unit');
        yield* commerce.write(facetsFile);
        yield* core.write('search-planning.test.ts');
        yield* core.configure([]);
        const native = commerceAcceptanceScenariosH.find(
          ({ entry }) => entry.scenarioId === 'H5-R03' && entry.boundary === 'NATIVE_COMPOSITION',
        );
        expect(native?.proof).toEqual({ files: [] });
        const coreCases = [
          ['J2-07', 'search-coverage.test.ts'],
          ['J3-03', 'search-structured-evaluate.test.ts'],
          ['J5-03', processingFile],
          ['J5-05', 'search-representations.test.ts'],
        ] as const;
        const coreKeys = yield* Effect.forEach(([id, file]: (typeof coreCases)[number]) =>
          Effect.fromNullishOr(entries.find((entry) => entry.consumer === 'core' && entry.scenarioId === id)).pipe(
            Effect.map((entry) => [searchEvidenceRowKey(entry), file, entry.outcomeCodes[0]] as const),
          ),
        )(coreCases);
        yield* checkProducer(commerce, blankReference, queryOutcomeFile, 'EMPTY_QUERY', true);
        yield* checkProducer(commerce, lexicalReference, lexicalFile);
        yield* Effect.forEach(([key, file, outcomeCode]: (typeof coreKeys)[number]) =>
          checkProducer(core, key, file, outcomeCode),
        )(coreKeys);
        // Replay already placed the same file on disk. A project exclusion must still block automatic extraction.
        const derivative = yield* Effect.fromNullishOr(
          entries.find((entry) => entry.consumer === 'core' && entry.scenarioId === 'J4-02'),
        );
        yield* checkProducer(core, searchEvidenceRowKey(derivative), processingFile, undefined, true);
        const html = yield* Effect.fromNullishOr(
          entries.find(
            (entry) =>
              entry.consumer === 'core' && entry.scenarioId === 'J5-FORMAT' && entry.routeOrOperation === 'html-text',
          ),
        );
        const htmlKey = searchEvidenceRowKey(html);
        yield* checkProducer(core, htmlKey, 'search-representations.test.ts', undefined, true);
        yield* checkProducer(core, htmlKey, processingFile, undefined, true);
      }),
    ),
  );

  it.effect('discovers the exact Core Media PostgreSQL producer only for selected proof', () =>
    runWithNode(
      Effect.gen(function* checkMediaDiscovery() {
        const core = yield* discoveryFixture(coreDirectory, 'integration');
        const media = 'core-media-acceptance-pg.test.ts';
        const file = `tests/integration/${media}`;
        const entry = yield* Effect.fromNullishOr(
          entries.find((row) => row.consumer === 'core' && row.scenarioId === 'J4-04'),
        );
        const scenario = searchEvidenceRowKey(entry);
        const fixture = yield* proofFixture(scenario, { outcomeCode: entry.outcomeCodes[0] });
        const options = { ...defaultOptions, proof: true, scenario };
        const imported = { ...options, evidence: fixture.evidenceFile, manifest: fixture.manifestFile };
        const assertMissing = Effect.gen(function* missingMedia() {
          expect(Predicate.isTagged(yield* core.run(imported).pipe(Effect.flip), 'SearchAcceptanceRejected')).toBe(
            true,
          );
          const result = yield* core.run(options);
          expect(result.diagnostics[0]?.command).toContain(`tests/integration/${oracleFile}`);
          const row = scenarioRow(result, scenario);
          expect(row).toMatchObject({ reasonCode: missingFile, status: blocked });
        });
        yield* core.write(oracleFile);
        yield* core.configure([]);
        yield* assertMissing;
        yield* core.write(media);
        yield* core.configure([media]);
        yield* assertMissing;
        yield* core.configure([]);
        const accepted = yield* core.run(imported);
        expect(accepted.exitCode).toBe(0);
        expect(accepted.diagnostics[0]?.command).toContain(file);
        expect(scenarioRow(accepted, scenario)?.status).toBe(pass);
        const unrelated = yield* core.run({ ...options, scenario: oracleScenario });
        expect(unrelated.diagnostics[0]?.command).toContain(`tests/integration/${oracleFile}`);
        expect(unrelated.diagnostics[0]?.command).not.toContain(file);
      }),
    ),
  );

  it.effect('rejects a missing reference producer even when another Commerce unit test is discovered', () =>
    runWithNode(
      Effect.gen(function* checkRelevanceDiscovery() {
        const commerce = yield* discoveryFixture(commerceDirectory, 'unit', false);
        yield* commerce.configure([]);
        const scenario = 'commerce/#1708/H5-R01/reference/UNIT_REFERENCE';
        const fixture = yield* proofFixture(scenario);
        const options = { ...defaultOptions, proof: true, scenario };
        const imported = { ...options, evidence: fixture.evidenceFile, manifest: fixture.manifestFile };
        const assertMissing = Effect.gen(function* checkMissingDiscovery() {
          const rejection = yield* commerce.run(imported).pipe(Effect.flip);
          expect(Predicate.isTagged(rejection, 'SearchAcceptanceRejected')).toBe(true);
          const result = yield* commerce.run(options);
          expect(result.exitCode).toBe(1);
          expect(scenarioRow(result, scenario)).toMatchObject({ reasonCode: missingFile, status: blocked });
        });
        yield* assertMissing;
        yield* commerce.createTestDirectory;
        yield* assertMissing;
        yield* commerce.write(facetsFile);
        yield* assertMissing;
        yield* commerce.write('discovery-relevance.test.ts');
        const accepted = yield* commerce.run(imported);
        expect(accepted.exitCode).toBe(0);
        expect(scenarioRow(accepted, scenario)?.status).toBe(pass);
      }),
    ),
  );

  it.effect('requires focused discovery even for a suite assertion without proof files', () =>
    runWithNode(
      Effect.gen(function* checkFilelessDiscovery() {
        const commerce = yield* discoveryFixture(commerceDirectory, 'unit', false);
        yield* commerce.configure([]);
        const scenario = 'commerce/#1708/H5-R01/reference/UNIT_REFERENCE';
        const declared = yield* Effect.fromNullishOr(
          commerceAcceptanceScenariosH.find(({ entry }) => searchEvidenceRowKey(entry) === scenario),
        );
        const fixture = yield* proofFixture(scenario);
        const options = { ...defaultOptions, proof: true, scenario };
        const imported = { ...options, evidence: fixture.evidenceFile, manifest: fixture.manifestFile };
        // Every suite assertion in the merged inventory names its proof files. A future assertion without any must
        // still require focused discovery: empty this one's proof for the test and restore it afterwards.
        const declaredProof = declared.proof;
        // SAFETY: the inventory's type declares `proof` readonly, but each entry is the plain mutable object `entry()`
        // builds, no other test reads it concurrently, and the original value is restored in Effect.ensuring.
        const declaration = declared as { proof: typeof declaredProof };
        declaration.proof = { files: [], suiteId: declaredProof.suiteId };
        yield* Effect.ensuring(
          Effect.gen(function* checkFilelessSuite() {
            const assertMissing = Effect.gen(function* checkMissingDiscovery() {
              const rejection = yield* commerce.run(imported).pipe(Effect.flip);
              expect(Predicate.isTagged(rejection, 'SearchAcceptanceRejected')).toBe(true);
              const result = yield* commerce.run(options);
              expect(result.exitCode).toBe(1);
              expect(scenarioRow(result, scenario)).toMatchObject({ reasonCode: missingFile, status: blocked });
            });
            yield* assertMissing;
            yield* commerce.createTestDirectory;
            yield* assertMissing;
            yield* commerce.write(facetsFile);
            const accepted = yield* commerce.run(imported);
            expect(accepted.exitCode).toBe(0);
            expect(scenarioRow(accepted, scenario)?.status).toBe(pass);
          }),
          Effect.sync(() => {
            declaration.proof = declaredProof;
          }),
        );
      }),
    ),
  );

  it.effect('requires the actual code probe and target release files only for the corresponding reference cases', () =>
    runWithNode(
      Effect.gen(function* inspectCodeProducers() {
        const commerce = yield* discoveryFixture(commerceDirectory, 'unit');
        yield* commerce.configure([]);
        yield* commerce.write(facetsFile);
        const result = yield* commerce.run({ ...defaultOptions, commerce: true, native: true, proof: true });
        for (const [issue, id, producer] of [
          [1704, 'H1-03', queryGroupsFile],
          [1704, 'H1-04', queryGroupsFile],
          [1706, 'H3-01', lexicalFile],
          [1706, 'H3-02', queryGroupsFile],
          [1706, 'H3-03', queryGroupsFile],
        ] as const) {
          const prefix = `commerce/#${issue}/${id}`;
          const reference = scenarioRow(result, `${prefix}/reference/UNIT_REFERENCE`);
          expect(reference).toMatchObject({ reasonCode: missingFile, status: blocked });
          expect(result.diagnostics.flatMap(suiteCommand)).not.toContain(`tests/unit/${producer}`);

          expect(scenarioRow(result, `${prefix}/d24/NATIVE_COMPOSITION`)).toMatchObject({
            reasonCode: missingEvidence,
            status: notRun,
          });
        }
        yield* checkProducer(commerce, 'commerce/#1704/H1-03/reference/UNIT_REFERENCE', queryGroupsFile);
      }),
    ),
  );

  it.effect('keeps a missing required file BLOCKED even in dry-run', () =>
    runWithNode(
      Effect.gen(function* inspectMissingFile() {
        const fs = yield* FileSystem.FileSystem;
        const file = configLifecycle;
        const suite = searchAcceptanceSuites.find(({ id }) => id === 'commerce-search-unit');
        expect(suite?.requiredFiles).toEqual(
          expect.arrayContaining([facetsFile, 'configuration-policy.test.ts', projectionLifecycle, file]),
        );
        const result = yield* runSearchAcceptance({ ...defaultOptions, commerce: true, dryRun: true }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (name, options) =>
              fs
                .readDirectory(name, options)
                .pipe(Effect.map((files) => files.filter((candidate) => candidate !== file))),
          }),
        );
        const missing = result.rows.find((row) => row.status === blocked && row.reasonCode === missingFile);
        expect(missing).toMatchObject({ reasonCode: missingFile, status: blocked });
        expect(result.diagnostics.flatMap(missingPaths)).toContain(`tests/unit/${file}`);
      }),
    ),
  );

  it.effect('discovers focused Core integration files, and treats child status as suite-only', () =>
    runWithNode(
      Effect.gen(function* inspectChildFailure() {
        const env = { ...provisioned, ...(yield* recordingPnpm), ONTOS_RSTEST_JSON_REPORT: 'must-not-be-inherited' };
        const args = [scenarioFlag, coreSql];
        const bad = yield* invoke(args, { ...env, PNPM_TEST_EXIT: '7' });
        expect(bad.status, bad.stderr).toBe(1);
        const recorded = (yield* (yield* FileSystem.FileSystem).readFileString(env.RECORDED_ARGS))
          .trimEnd()
          .split('\n');
        expect(recorded).toContain(`tests/integration/${differentialFile}`);
        expect(recorded).toContain('tests/integration/search-persistence.test.ts');
        expect(recorded).toContain('tests/integration/search-generations.test.ts');
        expect(recorded).toContain('tests/integration/search-worker-snapshot.test.ts');
        expect(recorded).not.toContain('tests/integration/tenant-isolation.test.ts');
        const badOutput = yield* readOutput(bad.stdout);
        expect(badOutput.summaries).toContainEqual(suiteSummary(coreSqlSuite, fail));
        const exited127 = yield* invoke(args, { ...env, PNPM_TEST_EXIT: '127' });
        expect(exited127.status, exited127.stderr).toBe(1);
        const exited127Output = yield* readOutput(exited127.stdout);
        expect(exited127Output.summaries).toContainEqual(suiteSummary(coreSqlSuite, fail));
        const unavailable = yield* invoke(args, { ...env, PATH: '/usr/bin:/bin' });
        expect(unavailable.status, unavailable.stderr).toBe(1);
        const unavailableOutput = yield* readOutput(unavailable.stdout);
        expect(unavailableOutput.summaries).toContainEqual(suiteSummary(coreSqlSuite, blocked));
        expect(unavailableOutput.rows).toEqual(badOutput.rows);
        const good = yield* invoke(args, env);
        expect(good.status, good.stderr).toBe(0);
        const goodOutput = yield* readOutput(good.stdout);
        expect(goodOutput.rows.some(({ status }) => status === pass)).toBe(false);
        expect(goodOutput.summaries).toContainEqual(selectedSummary(notRun));
      }),
    ),
  );

  it.effect('rejects incompatible modes before input loading; informational dry runs do not pass', () =>
    runWithNode(
      Effect.gen(function* checkModes() {
        const args = [dryRun, scenarioFlag, h1Guest];
        const incompatible = yield* invoke([proof, ...args]);
        expect(incompatible.status).toBe(1);
        expect(incompatible.stdout).toBe('');

        const selection = yield* invoke(args);
        expect(selection.status, selection.stderr).toBe(0);
        const { rows, summaries } = yield* readOutput(selection.stdout);
        expect(rows.some(({ status }) => status === pass)).toBe(false);
        expect(summaries).toContainEqual(selectedSummary(notRun));
      }),
    ),
  );

  it.effect('rejects a manifest and row that agree on a stale checkout SHA', () =>
    runWithNode(
      Effect.gen(function* checkBuild() {
        const fixture = yield* proofFixture(h1Guest, { buildSha: '0123456789abcdef0123456789abcdef01234567' });
        const result = yield* invoke(fixture.args);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
      }),
    ),
  );

  it.effect('admits only evidence with the actual English fixture locale', () =>
    runWithNode(
      Effect.gen(function* checkLocale() {
        const entry = yield* inventoryEntry(englishRelevance);
        const { locale, ...withoutLocale } = entry.scopedFixtureRefs;
        expect(locale).toBe('en-US');
        const valid = yield* proofFixture(englishRelevance);
        const admitted = yield* invoke(valid.args);
        expect(admitted.status, admitted.stderr).toBe(0);
        yield* Effect.forEach([withoutLocale, { ...withoutLocale, locale: 'de-DE' }], (scope) =>
          Effect.gen(function* rejectWrongLocale() {
            const fixture = yield* proofFixture(englishRelevance, { scope });
            const result = yield* invoke(fixture.args);
            expect(result.status).toBe(1);
            expect(result.stdout).toBe('');
          }),
        );
      }),
    ),
  );

  it.effect('requires distinct proofs from the two populated H2 storefront scopes', () =>
    runWithNode(
      Effect.gen(function* checkBothScopes() {
        const { scopedFixtureRefs: scope } = yield* inventoryEntry(tenantAKey);
        const wrong = yield* proofFixture(tenantBKey, { scope });
        const rejected = yield* invoke(wrong.args);

        expect(rejected.stdout).toBe('');
        const fixture = yield* proofFixture(tenantAKey);
        const result = yield* invoke([...fixture.inputs, '--native']);
        expect(result.status).toBe(1);
        const { rows, summaries } = yield* readOutput(result.stdout);
        expect(rows.find((row) => searchEvidenceRowKey(row) === tenantAKey)?.status).toBe(pass);
        expect(rows.find((row) => searchEvidenceRowKey(row) === tenantBKey)?.status).toBe(notRun);
        expect(summaries).toContainEqual(selectedSummary(blocked));
      }),
    ),
  );

  it.effect('blocks H1-09 even after a successful focused suite, except for dry-run exit status', () =>
    runWithNode(
      Effect.gen(function* checkMandatoryPort() {
        const scenario = 'commerce/#1704/H1-09/d24/NATIVE_COMPOSITION';
        const env = { ...provisioned, ...(yield* recordingPnpm) };
        for (const flags of [[], [proof], [dryRun]]) {
          const result = yield* invoke([...flags, scenarioFlag, scenario], env);
          expect(result.status, result.stderr).toBe(flags.includes(dryRun) ? 0 : 1);
          const { rows, summaries } = yield* readOutput(result.stdout);
          const row = rows.find((item) => searchEvidenceRowKey(item) === scenario);
          expect(row).toMatchObject({
            dependencyIssue: 1694,
            dependencyOwner: 'Catalog / Category',
            reasonCode: missingOwner,
            status: blocked,
          });

          expect(summaries).toContainEqual(selectedSummary(blocked));
        }
        const injected = yield* proofFixture(scenario);
        const rejected = yield* invoke(injected.args);
        expect(rejected.status).toBe(1);
      }),
    ),
  );

  it.effect('keeps Category open and H1-09 blocked independently of D24 group discovery', () =>
    runWithNode(
      Effect.gen(function* checkCategoryOpen() {
        const groups = yield* proofFixture('commerce/#1704/H1-05/d24/NATIVE_COMPOSITION');
        const result = yield* invoke(groups.args);
        expect(result.status, result.stderr).toBe(0);
        const { rows } = yield* readOutput(result.stdout);
        expect(rows.find((row) => searchEvidenceRowKey(row) === groups.scenario)?.status).toBe(pass);
        for (const variant of ['H1-09/d24', 'H1-05/category']) {
          const key = `commerce/#1704/${variant}/NATIVE_COMPOSITION`;
          expect(rows.find((row) => searchEvidenceRowKey(row) === key)).toMatchObject({
            dependencyIssue: 1694,
            reasonCode: missingOwner,
            status: blocked,
          });
        }
      }),
    ),
  );

  it.effect('keeps unmodified-default and D25 browser proof separate from configured Products', () =>
    runWithNode(
      Effect.gen(function* checkDefaultGroups() {
        const configured = 'commerce/#1704/H1-06/d24-products-only/NATIVE_COMPOSITION';
        const defaultKey = 'commerce/#1704/H1-06/d24-default-groups/NATIVE_COMPOSITION';
        const fixture = yield* proofFixture(configured);
        const result = yield* invoke(fixture.args);
        expect(result.status, result.stderr).toBe(0);
        const { rows } = yield* readOutput(result.stdout);
        const defaults = rows.filter(({ variant }) => variant === 'd24-default-groups');
        expect(defaults.map(({ scenarioId }) => scenarioId)).toEqual(['H1-06', 'H3-12', 'H5-R08']);
        expect(defaults.map(({ status }) => status)).toEqual([notRun, blocked, notRun]);
        for (const variant of ['d24-default-groups', 'd24-products-only']) {
          expect(rows.find((row) => row.scenarioId === 'H3-12' && row.variant === variant)).toMatchObject({
            dependencyIssue: 1815,
            status: blocked,
          });
          expect(rows.find((row) => row.scenarioId === 'H5-R08' && row.variant === variant)).toMatchObject({
            status: notRun,
          });
        }
        const stale = yield* proofFixture(defaultKey, {
          inventoryRevision: searchAcceptanceInventoryRevision.replace(
            commerceAcceptanceInventoryHRevision,
            'd26-h-v9',
          ),
        });
        expect((yield* invoke(stale.args)).status).toBe(1);
        expect(rows.find(({ scenarioId, variant }) => variant === 'd25' && scenarioId === 'H1-06')).toMatchObject({
          dependencyOwner: 'D25 Storefront',
          status: blocked,
        });
        const relabelled = yield* proofFixture(defaultKey, { reportedKey: configured });
        const rejected = yield* invoke(relabelled.args);
        expect(rejected.status).toBe(1);
        expect(rejected.stdout).toBe('');
      }),
    ),
  );

  it.effect('admits only declared H4 observation codes', () =>
    runWithNode(
      Effect.gen(function* checkOutcomes() {
        const outcomes = [
          ['H4-02', 'INVALID'],
          ['H4-03', 'HEALTHY_EMPTY'],
          ['H4-06', 'UNAVAILABLE'],
          ['H4-06', 'DISABLED'],
        ] as const;
        yield* Effect.forEach(([id, outcomeCode]: readonly [string, string]) =>
          Effect.gen(function* admitOutcome() {
            const fixture = yield* proofFixture(`commerce/#1707/${id}/d24/NATIVE_COMPOSITION`, { outcomeCode });
            const result = yield* invoke(fixture.args);
            expect(result.status, result.stderr).toBe(0);
            const { rows } = yield* readOutput(result.stdout);
            expect(rows.find((row) => searchEvidenceRowKey(row) === fixture.scenario)).toMatchObject({
              observedSafeFields: { outcomeCode },
              status: pass,
            });
          }),
        )(outcomes);
        const wrong = yield* proofFixture('commerce/#1707/H4-02/d24/NATIVE_COMPOSITION', { outcomeCode: 'DISABLED' });
        const rejected = yield* invoke(wrong.args);
        expect(rejected.status).toBe(1);
        expect(rejected.stdout).toBe('');
      }),
    ),
  );

  it.effect('reports missing CI provisioning without starting SQL, but still admits imported SQL proof', () =>
    runWithNode(
      Effect.gen(function* checkProvisioning() {
        const env = { ...unprovisioned, ...(yield* recordingPnpm) };
        const result = yield* invoke([scenarioFlag, coreSql], env);
        expect(result.status).toBe(1);
        expect(yield* (yield* FileSystem.FileSystem).exists(env.RECORDED_ARGS)).toBe(false);
        const { rows, summaries } = yield* readOutput(result.stdout);
        const sql = rows.find((row) => searchEvidenceRowKey(row) === coreSql);
        expect(sql).toMatchObject({
          dependencyIssue: 1676,
          reasonCode: missingInfrastructure,
          status: blocked,
        });
        expect(sql?.status === blocked ? sql.dependencyOwner : undefined).toContain('CI infrastructure');

        expect(summaries).toContainEqual(suiteSummary(coreSqlSuite, blocked));
        expect(summaries).toContainEqual({ id: 'sql', kind: 'summary', status: blocked });
        expect(summaries).toContainEqual(selectedSummary(blocked));
        const fixture = yield* proofFixture(coreSql);
        const imported = yield* invoke(fixture.args, env);
        expect(imported.status, imported.stderr).toBe(0);
        expect(yield* (yield* FileSystem.FileSystem).exists(env.RECORDED_ARGS)).toBe(false);
        expect((yield* readOutput(imported.stdout)).summaries).toContainEqual(selectedSummary(pass));
      }),
    ),
  );

  it.effect('attributes Commerce restart and Core oracle prerequisites to their actual producers', () =>
    runWithNode(
      Effect.gen(function* inspectProducerFiles() {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const result = yield* runSearchAcceptance({ ...defaultOptions, scenario: restart }).pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(provisioned))),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (name) =>
              name.endsWith('commerce-search/tests/integration') ? Effect.succeed(false) : fs.exists(name),
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
            ...spawner,
            spawn: () => Effect.die('A missing integration project must not spawn a test child.'),
          }),
        );
        expect(result.exitCode).toBe(1);
        const restartRow = result.rows.find((row) => searchEvidenceRowKey(row) === restart);
        expect(restartRow).toMatchObject({
          dependencyOwner: 'Commerce Search',
          reasonCode: missingFile,
          status: blocked,
        });

        expect(result.diagnostics.find(({ id }) => id === commerceSqlSuite)).toMatchObject({
          command: [],
          status: blocked,
        });
        const scenario = oracleScenario;
        const fixture = yield* proofFixture(scenario);
        const oracleOptions = {
          ...defaultOptions,
          evidence: fixture.evidenceFile,
          manifest: fixture.manifestFile,
          proof: true,
          scenario,
        };
        const absence = yield* runSearchAcceptance(oracleOptions).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (name, options) =>
              fs.readDirectory(name, options).pipe(Effect.map((files) => files.filter((file) => file !== oracleFile))),
          }),
          Effect.flip,
        );
        expect(Predicate.isTagged(absence, 'SearchAcceptanceRejected')).toBe(true);
        const runOracle = yield* metricDiscovery();
        const ready = yield* runOracle(oracleOptions);
        expect(ready.exitCode).toBe(0);
        expect(ready.diagnostics.map(({ id }) => id)).toEqual([coreSqlSuite]);
        expect(ready.rows.find((row) => searchEvidenceRowKey(row) === scenario)?.status).toBe(pass);
      }),
    ),
  );

  it.effect('admits comparable metric SQL proof only at the Core oracle boundary', () =>
    runWithNode(
      Effect.gen(function* inspectMetricProof() {
        const oraclePresent = yield* metricDiscovery();
        const missingOracle = yield* metricDiscovery([differentialFile]);
        yield* Effect.forEach(['H3-09', 'H3-10'], (id) =>
          Effect.gen(function* inspectMetric() {
            const scenario = `commerce/#1706/${id}/differential/POSTGRESQL`;
            const native = `commerce/#1706/${id}/d24/NATIVE_COMPOSITION`;
            const fixture = yield* proofFixture(scenario);
            const options = { ...defaultOptions, proof: true, scenario };
            const importedOptions = { ...options, evidence: fixture.evidenceFile, manifest: fixture.manifestFile };
            const imported = yield* oraclePresent(importedOptions);
            expect(imported.exitCode).toBe(0);
            expect(imported.diagnostics.map(({ id: suiteId }) => suiteId)).toEqual([coreSqlSuite]);
            expect(imported.rows.filter(({ status }) => status === pass).map(searchEvidenceRowKey)).toEqual([scenario]);
            expect(imported.rows.find((row) => searchEvidenceRowKey(row) === native)).toMatchObject({
              dependencyIssue: 1696,
              status: blocked,
            });
            const absent = yield* missingOracle(options);
            expect(absent.exitCode).toBe(1);
            const absentRow = absent.rows.find((row) => searchEvidenceRowKey(row) === scenario);
            expect(absentRow).toMatchObject({
              reasonCode: missingFile,
              status: blocked,
            });

            const rejected = yield* missingOracle(importedOptions).pipe(Effect.flip);
            expect(Predicate.isTagged(rejected, 'SearchAcceptanceRejected')).toBe(true);
          }),
        );
      }),
    ),
  );

  it.effect('fails execution when the selected oracle file is absent even if the focused child succeeds', () =>
    runWithNode(
      Effect.gen(function* checkMissingOracleExecution() {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const result = yield* runSearchAcceptance({ ...defaultOptions, scenario: oracleScenario }).pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(provisioned))),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (name, options) =>
              fs.readDirectory(name, options).pipe(Effect.map((files) => files.filter((file) => file !== oracleFile))),
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
            ...spawner,
            spawn: () => spawner.spawn(ChildProcess.make('true', [], { stdout: 'pipe' })),
          }),
        );
        expect(result.diagnostics.find(({ id }) => id === coreSqlSuite)?.status).toBe('COMPLETED');
        expect(result.exitCode).toBe(1);
        const row = result.rows.find((candidate) => searchEvidenceRowKey(candidate) === oracleScenario);
        expect(row).toMatchObject({ dependencyOwner: 'Core Runtime', reasonCode: missingFile, status: blocked });
      }),
    ),
  );

  it.effect('reports a signalled suite as failed without changing scenario evidence', () =>
    runWithNode(
      Effect.gen(function* checkSignalledSuite() {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const run = (childCommand: string) =>
          runSearchAcceptance({ ...defaultOptions, scenario: oracleScenario }).pipe(
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(provisioned))),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
              ...spawner,
              spawn: () => spawner.spawn(ChildProcess.make('sh', ['-c', childCommand], { stdout: 'pipe' })),
            }),
          );
        const completed = yield* run('exit 0');
        const signalled = yield* run('kill -TERM $$');
        expect(completed.exitCode).toBe(0);
        expect(signalled.exitCode).toBe(1);
        const suite = signalled.diagnostics.find(({ id }) => id === coreSqlSuite);
        expect(suite).toMatchObject({ missing: [], status: fail });
        expect(suite?.prerequisite).toBeUndefined();
        expect(signalled.rows).toEqual(completed.rows);
      }),
    ),
  );

  it.effect('admits distinct Core oracle scope proofs without crediting unrelated variants or boundaries', () =>
    runWithNode(
      Effect.gen(function* checkOracleScopes() {
        const oraclePresent = yield* metricDiscovery();
        const sqlA = 'commerce/#1705/H2-03/runtime-role-tenant-a/POSTGRESQL';
        const sqlB = 'commerce/#1705/H2-03/runtime-role-tenant-b/POSTGRESQL';
        const englishSql = 'commerce/#1708/H5-R04/differential/POSTGRESQL';
        const runFixture = (fixture: Effect.Success<ReturnType<typeof proofFixture>>, scenario?: string) =>
          oraclePresent({
            ...defaultOptions,
            commerce: true,
            evidence: fixture.evidenceFile,
            integration: true,
            manifest: fixture.manifestFile,
            native: true,
            proof: true,
            scenario,
          });
        const first = yield* proofFixture(sqlA);
        const oneSide = yield* runFixture(first);
        expect(oneSide.exitCode).toBe(1);
        expect(oneSide.rows.find((row) => searchEvidenceRowKey(row) === sqlA)?.status).toBe(pass);
        expect(oneSide.rows.find((row) => searchEvidenceRowKey(row) === sqlB)?.status).toBe(notRun);
        const { scopedFixtureRefs: scope } = yield* inventoryEntry(sqlA);
        const wrong = yield* proofFixture(sqlB, { scope });
        const rejected = yield* runFixture(wrong, sqlB).pipe(Effect.flip);
        expect(Predicate.isTagged(rejected, 'SearchAcceptanceRejected')).toBe(true);
        const englishEntry = yield* inventoryEntry(englishSql);
        expect(englishEntry.scopedFixtureRefs.locale).toBe('en-US');
        const englishFixture = yield* proofFixture(englishSql);
        const englishResult = yield* runFixture(englishFixture);
        expect(englishResult.rows.find((row) => searchEvidenceRowKey(row) === englishSql)?.status).toBe(pass);
        expect(englishResult.rows.find((row) => searchEvidenceRowKey(row) === englishRelevance)?.status).toBe(notRun);
      }),
    ),
  );

  it.effect('reports operator and unavailable outcomes without blocking the independent Guest matrix slice', () =>
    runWithNode(
      Effect.gen(function* checkNativeEvidence() {
        const operatorKey = 'commerce/#1709/H6-04/native-sinks/NATIVE_COMPOSITION';
        const { scopedFixtureRefs: scope } = yield* inventoryEntry(operatorKey);
        expect(scope.subjectClass).toBe('operator');
        const operatorFixture = yield* proofFixture(operatorKey);
        const operatorResult = yield* invoke(operatorFixture.args);
        expect(operatorResult.status).toBe(0);
        const unavailableKey = 'commerce/#1708/H5-R09/d24/NATIVE_COMPOSITION';
        const unavailableFixture = yield* proofFixture(unavailableKey, { outcomeCode: 'UNAVAILABLE' });
        const unavailableResult = yield* invoke(unavailableFixture.args);
        expect(unavailableResult.status).toBe(0);
        const guestKey = 'commerce/#1705/H2-02/d24-guest-a/NATIVE_COMPOSITION';
        const guestFixture = yield* proofFixture(guestKey);
        const matrix = yield* invoke([...guestFixture.inputs, '--native']);
        expect(matrix.status).toBe(1);
        const { rows, summaries } = yield* readOutput(matrix.stdout);
        expect(rows.find((row) => searchEvidenceRowKey(row) === guestKey)?.status).toBe(pass);
        const required = rows.filter(({ scenarioId }) => scenarioId === 'H2-02');
        expect(required.filter((row) => row.status === blocked).map((row) => row.variant)).toEqual([
          'd24-retail',
          'd24-shared-fallback',
        ]);
        expect(summaries).toContainEqual(selectedSummary(blocked));
      }),
    ),
  );

  it.effect('rejects Core foundation proof when a constituent test is missing', () =>
    runWithNode(
      Effect.gen(function* checkCoreFoundationPrerequisite() {
        const fs = yield* FileSystem.FileSystem;
        const scenario = 'core/#1676/CORE-FOUNDATION/reference/UNIT_REFERENCE';
        const fixture = yield* proofFixture(scenario);
        const rejected = yield* runSearchAcceptance({
          ...defaultOptions,
          evidence: fixture.evidenceFile,
          manifest: fixture.manifestFile,
          proof: true,
          scenario,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (name, options) =>
              fs
                .readDirectory(name, options)
                .pipe(Effect.map((files) => files.filter((file) => file !== 'search-retrieval.test.ts'))),
          }),
          Effect.flip,
        );
        expect(Predicate.isTagged(rejected, 'SearchAcceptanceRejected')).toBe(true);
      }),
    ),
  );

  it.effect('retains independent PASS and FAIL alongside a missing lifecycle prerequisite', () =>
    runWithNode(
      Effect.gen(function* inspectIndependentEvidence() {
        const fs = yield* FileSystem.FileSystem;
        const missingLifecycle = {
          ...fs,
          readDirectory: (name: string, options?: { readonly recursive?: boolean }) =>
            fs
              .readDirectory(name, options)
              .pipe(Effect.map((files) => files.filter((file) => file !== configLifecycle))),
        };
        yield* Effect.forEach((status: typeof pass | typeof fail) =>
          Effect.gen(function* checkRetainedVerdict() {
            const fixture = yield* proofFixture(independentFacets, { status });
            const result = yield* runSearchAcceptance({
              ...defaultOptions,
              commerce: true,
              evidence: fixture.evidenceFile,
              manifest: fixture.manifestFile,
              proof: true,
            }).pipe(Effect.provideService(FileSystem.FileSystem, missingLifecycle));
            expect(result.rows.find((row) => searchEvidenceRowKey(row) === independentFacets)?.status).toBe(status);
            const affected = result.rows.find((row) => searchEvidenceRowKey(row) === affectedPolicy);
            expect(affected).toMatchObject({
              reasonCode: missingFile,
              status: blocked,
            });

            const suite = result.diagnostics.find(({ id }) => id === 'commerce-search-unit');
            expect(suite?.status).toBe(blocked);
            expect(suite?.missing).toContain(`tests/unit/${configLifecycle}`);
            expect(result.summaries).toContainEqual(
              expect.objectContaining({ id: businessAcceptance, status: status === fail ? fail : blocked }),
            );
          }),
        )([pass, fail] as const);
        const noProof = yield* runSearchAcceptance({
          ...defaultOptions,
          proof: true,
          scenario: independentFacets,
        }).pipe(Effect.provideService(FileSystem.FileSystem, missingLifecycle));
        expect(noProof.rows.find((row) => searchEvidenceRowKey(row) === independentFacets)).toMatchObject({
          reasonCode: missingEvidence,
          status: notRun,
        });
        expect(noProof.diagnostics[0]?.status).toBe(blocked);
        const contradiction = yield* proofFixture(affectedPolicy);
        const rejected = yield* runSearchAcceptance({
          ...defaultOptions,
          evidence: contradiction.evidenceFile,
          manifest: contradiction.manifestFile,
          proof: true,
          scenario: affectedPolicy,
        }).pipe(Effect.provideService(FileSystem.FileSystem, missingLifecycle), Effect.flip);
        expect(Predicate.isTagged(rejected, 'SearchAcceptanceRejected')).toBe(true);
      }),
    ),
  );
});
