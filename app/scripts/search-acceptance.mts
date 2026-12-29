#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import { loadConfig } from '@rstest/core';
import { createRstest } from '@rstest/core/api';
import {
  Array as EffectArray,
  Cause,
  Config,
  Console,
  Effect,
  Exit,
  FileSystem,
  ManagedRuntime,
  Option,
  Path,
  Schema,
  Stream,
} from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import {
  capacityBoundary,
  commerceAcceptanceInventoryHRevision,
  commerceAcceptanceScenariosH,
  commerceConsumer,
  commerceSqlSuite,
  commerceUnitFiles,
  commerceUnitSuite,
  configurationPostgres,
  coreAcceptanceScenariosH,
  coreConsumer,
  coreSqlFiles,
  coreSqlSuite,
  coreUnitFiles,
  coreUnitSuite,
  dryRunReason,
  missingEvidence,
  missingFile,
  missingInfrastructure,
  missingOwner,
  nativeBoundary,
  notSelected,
  projectionPostgres,
  sqlBoundary,
  unitBoundary,
} from './search-evidence/inventory-h.mts';
import type { AcceptanceBlocker } from './search-evidence/inventory-h.mts';
import { acceptanceInventoryJRevision, acceptanceScenariosJ } from './search-evidence/inventory-j.mts';
import { rollUpEvidence } from './search-evidence/rollup.mts';
import type { SearchEvidenceSelectedScenario } from './search-evidence/rollup.mts';
import {
  decodeSearchEvidenceFixtureManifest,
  decodeSearchEvidenceInventoryEntry,
  decodeSearchEvidenceLine,
  decodeSearchEvidenceRow,
  SearchEvidenceFixtureManifestSchema,
  SearchEvidenceOwnerContractVersionsSchema,
  SearchEvidenceRowSchema,
  SearchEvidenceRunIdSchema,
  searchEvidenceRowKey,
} from './search-evidence/schema.mts';
import type {
  SearchEvidenceFixtureManifest,
  SearchEvidenceRow,
  SearchEvidenceStatus,
} from './search-evidence/schema.mts';

export interface SearchSuite {
  readonly directory: string;
  readonly id: string;
  readonly packageName: string;
  readonly project: 'unit' | 'integration';
  readonly requiredFiles: readonly string[];
}

const coreRuntimePackage = '@app/core-runtime';
const commerceSearchPackage = '@app/commerce-search';

export const searchAcceptanceSuites: readonly SearchSuite[] = [
  {
    directory: 'packages/core-runtime',
    id: coreUnitSuite,
    packageName: coreRuntimePackage,
    project: 'unit',
    requiredFiles: coreUnitFiles,
  },
  {
    directory: 'verticals/commerce-search',
    id: commerceUnitSuite,
    packageName: commerceSearchPackage,
    project: 'unit',
    requiredFiles: commerceUnitFiles,
  },
  {
    directory: 'packages/core-runtime',
    id: coreSqlSuite,
    packageName: coreRuntimePackage,
    project: 'integration',
    requiredFiles: coreSqlFiles,
  },
  {
    directory: 'verticals/commerce-search',
    id: commerceSqlSuite,
    packageName: commerceSearchPackage,
    project: 'integration',
    requiredFiles: [projectionPostgres, configurationPostgres],
  },
];
export const searchSuiteCommand = (suite: SearchSuite, files: readonly string[]): readonly [string, ...string[]] => [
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

const failStatus = 'FAIL';
const blockedStatus = 'BLOCKED';

const executeSuite = (root: string, suite: SearchSuite, files: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* executeFocusedSearchSuite() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const [command, ...args] = searchSuiteCommand(suite, files);
      const child = yield* spawner
        .spawn(
          ChildProcess.make(command, args, {
            cwd: root,
            env: { ONTOS_RSTEST_JSON_REPORT: Option.getOrUndefined(Option.none()) },
            extendEnv: true,
            stderr: 'inherit',
            stdin: 'ignore',
            stdout: 'pipe',
          }),
        )
        .pipe(Effect.catchTag('PlatformError', () => Effect.succeed(null)));
      if (child === null) {
        return blockedStatus;
      }
      // Child diagnostics go to stderr; stdout remains one JSON object per runner record.
      return yield* Effect.all(
        [
          child.stdout.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) => Console.error(chunk)),
          ),
          child.exitCode,
        ],
        { concurrency: 2 },
      ).pipe(
        Effect.map(([, code]) => (code === 0 ? ('COMPLETED' as const) : failStatus)),
        Effect.catchTag('PlatformError', () => Effect.succeed(failStatus)),
      );
    }),
  );

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;
export const searchAcceptanceInventoryRevision =
  `${commerceAcceptanceInventoryHRevision}+${acceptanceInventoryJRevision}` as const;
const proofManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    basis: Schema.Struct({
      buildSha: Schema.String.check(Schema.isPattern(/^(?:[a-f\d]{40}|[a-f\d]{64})$/u)),
      configRevision: Schema.String,
      projectionRevision: Schema.String,
      runId: SearchEvidenceRunIdSchema,
    }).annotate(strict),
    fixtures: Schema.Array(SearchEvidenceFixtureManifestSchema),
    inventoryRevision: Schema.Literal(searchAcceptanceInventoryRevision),
    scenarios: Schema.Record(
      Schema.String,
      Schema.Struct({
        artifactRefs: Schema.Array(Schema.String),
        disabledFeatures: Schema.Array(
          Schema.Struct({
            feature: Schema.String,
            justificationRef: Schema.String,
          }).annotate(strict),
        ),
        ownerContractVersions: Schema.optionalKey(SearchEvidenceOwnerContractVersionsSchema),
      }).annotate(strict),
    ),
  }).annotate(strict),
);

class SearchAcceptanceRejected extends Schema.TaggedError<SearchAcceptanceRejected>()('SearchAcceptanceRejected', {
  message: Schema.String,
}) {}

const reject = (reason: string) => Effect.fail(new SearchAcceptanceRejected({ message: reason }));
const notRunStatus = 'NOT RUN';
const passStatus = 'PASS';
const inventory = [...coreAcceptanceScenariosH, ...commerceAcceptanceScenariosH, ...acceptanceScenariosJ];

type Scenario = Omit<(typeof inventory)[number], 'entry'> & Pick<SearchEvidenceSelectedScenario, 'entry'>;
interface AcceptanceOptions {
  readonly benchmark: boolean;
  readonly commerce: boolean;
  readonly dryRun: boolean;
  readonly evidence?: string | undefined;
  readonly integration: boolean;
  readonly manifest?: string | undefined;
  readonly native: boolean;
  readonly proof: boolean;
  readonly scenario?: string | undefined;
}

const selectedBy = ({ entry }: Scenario, options: AcceptanceOptions): boolean => {
  if (options.scenario !== undefined) {
    return searchEvidenceRowKey(entry) === options.scenario;
  }
  if (entry.boundary === nativeBoundary) {
    return options.native;
  }
  if (entry.boundary === capacityBoundary) {
    return options.benchmark;
  }
  return (
    (entry.consumer === coreConsumer || options.commerce) && (entry.boundary !== sqlBoundary || options.integration)
  );
};

const suiteFor = ({ proof }: Scenario) => searchAcceptanceSuites.find(({ id }) => id === proof?.suiteId);
const testDirectory = (suite: SearchSuite) => `tests/${suite.project}`;
const testFile = (suite: SearchSuite, name: string) => `${testDirectory(suite)}/${name}`;
const provisioningBlocker = {
  dependencyIssue: 1676,
  dependencyOwner: 'CI infrastructure / Core Runtime',
  reasonCode: missingInfrastructure,
  unblocksWhen:
    'Rerun the focused integration suite in provisioned CI PostgreSQL as the runtime role (CI=true, APP_ENV_PATH=/dev/null).',
};

const discoverProjectFiles = (cwd: string, project: SearchSuite['project']) =>
  Effect.tryPromise(async () => {
    const config = await loadConfig({ cwd });
    const rstest = await createRstest({ config, cwd });
    if (!rstest.context.projects.some(({ name }) => name === project)) {
      return Option.none<ReadonlySet<string>>();
    }
    const listed = await rstest.listTests({ filesOnly: true, project: [project] });
    return Option.some(new Set(listed.flatMap((entry) => (entry.project === project ? [entry.testPath] : []))));
  }).pipe(Effect.orElseSucceed(Option.none));

const inspectSuite = (root: string, suite: SearchSuite, options: AcceptanceOptions, selected: readonly Scenario[]) =>
  Effect.gen(function* inspectFocusedSuite() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const packageRoot = path.join(root, suite.directory);
    const directory = testDirectory(suite);
    const absoluteDirectory = path.join(packageRoot, directory);
    const entries = (yield* fs.exists(absoluteDirectory))
      ? yield* fs.readDirectory(absoluteDirectory, { recursive: true })
      : [];
    const projectFiles = Option.getOrUndefined(yield* discoverProjectFiles(packageRoot, suite.project));
    const proofFiles = new Set(
      selected.flatMap((scenario) => (scenario.proof?.suiteId === suite.id ? scenario.proof.files : [])),
    );
    const candidates = entries.filter(
      (name) =>
        projectFiles?.has(path.join(absoluteDirectory, name)) === true &&
        name.endsWith('.test.ts') &&
        (suite.packageName === commerceSearchPackage ||
          path.basename(name).startsWith('search-') ||
          proofFiles.has(name)),
    );
    const regularFiles = yield* Effect.filter<string, never, never>((name) =>
      fs.lstat(path.join(absoluteDirectory, name)).pipe(
        Effect.map((info) => info.type === 'File'),
        Effect.orElseSucceed(() => false),
      ),
    )(candidates);
    const files = regularFiles.toSorted().map((name) => testFile(suite, name));
    const required = suite.requiredFiles.map((name) => testFile(suite, name));
    const discovered = new Set(files);
    const missing = required.filter((file) => !discovered.has(file));
    const missingProject = projectFiles === undefined ? `rstest.config.ts (${suite.project} project)` : undefined;
    const command = files.length === 0 ? [] : searchSuiteCommand(suite, files);
    const report = {
      command,
      id: suite.id,
      missing: [
        ...missing,
        ...(missingProject === undefined ? [] : [missingProject]),
        ...(files.length === 0 ? [directory] : []),
      ],
    };
    const needsProvisioning =
      !options.proof &&
      suite.project === 'integration' &&
      !(
        (yield* Config.Boolean('CI').pipe(Config.withDefault(false))) &&
        (yield* Config.String('APP_ENV_PATH').pipe(Config.withDefault(''))) === '/dev/null'
      );
    const prerequisite = needsProvisioning ? provisioningBlocker : undefined;
    if (report.missing.length > 0 || needsProvisioning) {
      return { ...report, discovered, missingProject, prerequisite, status: blockedStatus };
    }
    const status = options.dryRun || options.proof ? notRunStatus : yield* executeSuite(root, suite, files);
    return { ...report, discovered, missingProject, prerequisite, status };
  });

const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeRow = Schema.encodeEffect(Schema.fromJsonString(SearchEvidenceRowSchema));

const loadProof = (manifestPath: string, evidencePath: string) =>
  Effect.gen(function* loadProofFiles() {
    const fs = yield* FileSystem.FileSystem;
    const manifest = yield* fs.readFileString(manifestPath).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(proofManifestSchema, strict.parseOptions)),
      Effect.mapError(() => new SearchAcceptanceRejected({ message: 'Invalid or missing trusted run manifest.' })),
    );
    const fixtures = yield* Effect.forEach((fixture: SearchEvidenceFixtureManifest) =>
      decodeSearchEvidenceFixtureManifest(fixture),
    )(manifest.fixtures);
    const fixtureKeys = fixtures.map(({ fixtureId, fixtureRevision }) => `${fixtureId}@${fixtureRevision}`);
    if (new Set(fixtureKeys).size !== fixtureKeys.length) {
      return yield* reject('Duplicate fixture manifests.');
    }
    const input = yield* fs.readFileString(evidencePath);
    const lines = input.trimEnd().split(/\r?\n/u);
    const rows =
      input.length === 0 ? [] : yield* Effect.forEach((line: string) => decodeSearchEvidenceLine(line))(lines);
    if (
      rows.some(
        (row) =>
          (row.status === passStatus || row.status === failStatus) &&
          !fixtureKeys.includes(`${row.fixtureId}@${row.fixtureRevision}`),
      )
    ) {
      return yield* reject('Executed scenario is missing its approved fixture manifest.');
    }
    return { ...manifest, fixtures, rows };
  });

// A non-executed row has no projection claim, even when it shares a run's basis.
const unexecuted = (
  { blocker, entry }: Scenario,
  basis: { readonly buildSha: string; readonly configRevision: string; readonly runId: string },
  selected: boolean,
  dryRun: boolean,
  runtimeBlocker?: AcceptanceBlocker & { readonly reasonCode: string },
) => {
  const { outcomeCodes: _outcomeCodes, reasonCodes: _reasonCodes, ...identity } = entry;
  const selectedBlocker = selected ? runtimeBlocker : undefined;
  const prerequisite = blocker === undefined ? selectedBlocker : { ...blocker, reasonCode: missingOwner };
  const selectedReason = dryRun ? dryRunReason : missingEvidence;
  return decodeSearchEvidenceRow(
    prerequisite === undefined
      ? {
          ...identity,
          ...basis,
          reasonCode: selected ? selectedReason : notSelected,
          status: notRunStatus,
        }
      : {
          ...identity,
          ...basis,
          ...prerequisite,
          status: blockedStatus,
        },
  );
};

const checkoutSha = (root: string) =>
  Effect.gen(function* readCheckoutSha() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return (yield* spawner.string(ChildProcess.make('git', ['rev-parse', 'HEAD'], { cwd: root }))).trim();
  });

const acceptable = (status: SearchEvidenceStatus) => status === passStatus || status === 'N/A';
const summaryGroups = [
  {
    id: 'core-foundation',
    matches: (row: SearchEvidenceRow) => row.consumer === coreConsumer && row.boundary === unitBoundary,
  },
  { id: 'sql', matches: (row: SearchEvidenceRow) => row.boundary === sqlBoundary },
  {
    id: 'commerce-native',
    matches: (row: SearchEvidenceRow) => row.consumer === commerceConsumer && row.boundary === nativeBoundary,
  },
  {
    id: 'ontos-native',
    matches: (row: SearchEvidenceRow) => row.consumer === 'ontos' && row.boundary === nativeBoundary,
  },
  { id: 'benchmark', matches: (row: SearchEvidenceRow) => row.boundary === capacityBoundary },
  { id: 'implementation-blockers', matches: (row: SearchEvidenceRow) => row.status === blockedStatus },
  { id: 'business-acceptance', matches: (row: SearchEvidenceRow) => row.consumer !== coreConsumer },
];

const summarize = (selection: Parameters<typeof rollUpEvidence>[0]) =>
  Effect.forEach(({ id, matches }: (typeof summaryGroups)[number]) =>
    Effect.gen(function* summarizeBoundary() {
      const rows = selection.rows.filter(matches);
      const keys = new Set(rows.map(searchEvidenceRowKey));
      const scenarios = selection.scenarios.filter(({ entry }) => keys.has(searchEvidenceRowKey(entry)));
      const verdict =
        scenarios.length === 0 ? { status: notRunStatus } : yield* rollUpEvidence({ ...selection, rows, scenarios });
      return { ...verdict, id, kind: 'summary' };
    }),
  )(summaryGroups);

const readProof = (options: AcceptanceOptions) =>
  Effect.gen(function* readRequestedProof() {
    if (options.proof && options.dryRun) {
      return yield* reject('Incompatible modes: --proof and --dry-run cannot be combined.');
    }
    const inputRequested = options.manifest !== undefined || options.evidence !== undefined;
    if (inputRequested && (!options.proof || options.manifest === undefined || options.evidence === undefined)) {
      return yield* reject('Evidence requires --proof, --manifest and --evidence together, without --dry-run.');
    }
    return options.manifest === undefined || options.evidence === undefined
      ? undefined
      : yield* loadProof(options.manifest, options.evidence);
  });

const resolveScenarioRow = (input: {
  readonly diagnostics: readonly Effect.Success<ReturnType<typeof inspectSuite>>[];
  readonly options: AcceptanceOptions;
  readonly scenario: Scenario;
  readonly selectedKeys: ReadonlySet<string>;
  readonly supplied: ReadonlyMap<string, SearchEvidenceRow>;
  readonly unexecutedBasis: Parameters<typeof unexecuted>[1];
}) =>
  Effect.gen(function* resolveRow() {
    const { diagnostics, options, scenario, selectedKeys, supplied, unexecutedBasis } = input;
    const key = searchEvidenceRowKey(scenario.entry);
    const row = supplied.get(key);
    const suite = suiteFor(scenario);
    const diagnostic = diagnostics.find(({ id }) => id === suite?.id);
    const unresolvedSuite = scenario.proof?.suiteId !== undefined && selectedKeys.has(key);
    const unavailableProject = unresolvedSuite ? [`${scenario.proof?.suiteId} project`] : [];
    const assertionMissing =
      suite === undefined || diagnostic === undefined
        ? unavailableProject
        : [
            ...(diagnostic.missingProject === undefined ? [] : [diagnostic.missingProject]),
            ...(diagnostic.discovered.size === 0 ? [testDirectory(suite)] : []),
            ...scenario.proof.files.flatMap((name) => {
              const file = testFile(suite, name);
              return diagnostic.discovered.has(file) ? [] : [file];
            }),
          ];
    const fileBlocker = (missing: readonly string[]) =>
      missing.length === 0
        ? undefined
        : {
            dependencyIssue: scenario.entry.issue,
            dependencyOwner: suite?.packageName === coreRuntimePackage ? 'Core Runtime' : 'Commerce Search',
            reasonCode: missingFile,
            unblocksWhen: `Provide and execute required tests in ${suite?.directory}: ${missing.join(', ')}.`,
          };
    if (row === undefined) {
      return yield* unexecuted(
        scenario,
        unexecutedBasis,
        selectedKeys.has(key),
        options.dryRun,
        fileBlocker(assertionMissing) ?? diagnostic?.prerequisite,
      );
    }
    if (scenario.blocker !== undefined || assertionMissing.length > 0) {
      if (row.status !== blockedStatus) {
        return yield* reject('Scenario evidence conflicts with a known missing prerequisite.');
      }
      return yield* unexecuted(scenario, unexecutedBasis, true, false, fileBlocker(assertionMissing));
    }
    return row;
  });

export const runSearchAcceptance = (options: AcceptanceOptions) =>
  Effect.gen(function* runAcceptance() {
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL('..', import.meta.url));
    const proof = yield* readProof(options);
    const buildSha = yield* checkoutSha(root);
    if (proof !== undefined && proof.basis.buildSha !== buildSha) {
      return yield* reject('Rejected search evidence: STALE_ARTIFACT (manifest build does not match checkout).');
    }
    const decoded = yield* Effect.forEach((scenario: (typeof inventory)[number]) =>
      decodeSearchEvidenceInventoryEntry(scenario.entry).pipe(Effect.map((entry) => ({ ...scenario, entry }))),
    )(inventory);
    const selected = decoded.filter((scenario) => selectedBy(scenario, options));
    if (selected.length === 0) {
      return yield* reject('Empty scenario selection.');
    }
    const basis = proof?.basis ?? {
      buildSha,
      configRevision: 'unexecuted',
      projectionRevision: 'unexecuted',
      runId: 'selection-only',
    };
    const { projectionRevision: _projectionRevision, ...unexecutedBasis } = basis;
    const selectedKeys = new Set(selected.map(({ entry }) => searchEvidenceRowKey(entry)));
    const manifestKeys = Object.keys(proof?.scenarios ?? {});
    if (manifestKeys.some((key) => !selectedKeys.has(key))) {
      return yield* reject('Trusted manifest contains an unselected scenario.');
    }
    const scenarios: readonly SearchEvidenceSelectedScenario[] = selected.map(({ entry }) => {
      const scenario = proof?.scenarios[searchEvidenceRowKey(entry)];
      return { ...(scenario ?? { artifactRefs: [], disabledFeatures: [] }), entry };
    });
    const ingested = proof?.rows ?? [];
    yield* rollUpEvidence({ basis, fixtures: proof?.fixtures ?? [], rows: ingested, scenarios }).pipe(
      Effect.catchTag('SearchEvidenceRejected', ({ reason }) => reject(`Rejected search evidence: ${reason}.`)),
    );
    const suites = searchAcceptanceSuites.filter((suite) => selected.some((scenario) => suiteFor(scenario) === suite));
    const diagnostics = yield* Effect.forEach((suite: SearchSuite) => inspectSuite(root, suite, options, selected))(
      suites,
    );
    const supplied = new Map(ingested.map((row) => [searchEvidenceRowKey(row), row]));
    const rows = yield* Effect.forEach((scenario: Scenario) =>
      resolveScenarioRow({
        diagnostics,
        options,
        scenario,
        selectedKeys,
        supplied,
        unexecutedBasis,
      }),
    )(decoded);
    const fixtures = proof?.fixtures ?? [];
    const allScopes = decoded.map(
      ({ entry }) =>
        scenarios.find((scenario) => scenario.entry === entry) ?? {
          artifactRefs: [],
          disabledFeatures: [],
          entry,
        },
    );
    const summaries = yield* summarize({ basis, fixtures, rows, scenarios: allScopes });
    const proofRollup = yield* rollUpEvidence({
      basis,
      fixtures,
      rows: rows.filter((row) => selectedKeys.has(searchEvidenceRowKey(row))),
      scenarios,
    });
    const suiteFailed = diagnostics.some(({ status }) => status === failStatus || status === blockedStatus);
    const selectedPrerequisiteBlocked = rows.some(
      (row) =>
        row.status === blockedStatus &&
        selectedKeys.has(searchEvidenceRowKey(row)) &&
        (row.reasonCode === missingFile ||
          (options.scenario !== undefined && row.obligation === 'mandatory' && row.reasonCode === missingOwner)),
    );
    const executionFailed = options.proof
      ? !acceptable(proofRollup.status)
      : suiteFailed || selectedPrerequisiteBlocked;
    const exitCode = !options.dryRun && executionFailed ? 1 : 0;
    yield* Effect.forEach(rows, (row) => encodeRow(row).pipe(Effect.flatMap(Console.log)), { discard: true });
    yield* Effect.forEach(
      [
        ...summaries,
        ...diagnostics.map(({ discovered: _discovered, missingProject: _missingProject, ...suite }) => ({
          ...suite,
          kind: 'suite-execution',
        })),
        {
          ...proofRollup,
          exitCode,
          id: 'selected',
          kind: 'summary',
        },
      ],
      (record) => encodeRecord(record).pipe(Effect.flatMap(Console.log)),
      { discard: true },
    );
    return { diagnostics, exitCode, rows, summaries };
  });

// Keep each scenario's manifest, checkout check and rollup independent while sharing one Node process.
const verifyNative = Command.make(
  'verify-native',
  {
    expected: Flag.Int('expected'),
    inputs: Argument.String('scenario manifest evidence').pipe(Argument.atLeast(3)),
  },
  ({ expected, inputs }) =>
    Effect.gen(function* verifyNativeProofs() {
      const triples = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
      )(EffectArray.chunksOf(inputs, 3));
      if (triples.length !== expected || new Set(triples.map(([scenario]) => scenario)).size !== expected) {
        return yield* reject(`Expected ${expected} distinct native proof scenarios.`);
      }
      const failures: string[] = [];
      for (const [scenario, manifest, evidence] of triples) {
        const result = yield* Effect.exit(
          runSearchAcceptance({
            benchmark: false,
            commerce: false,
            dryRun: false,
            evidence,
            integration: false,
            manifest,
            native: true,
            proof: true,
            scenario,
          }),
        );
        if (Exit.isFailure(result)) {
          failures.push(`${scenario}: ${String(Cause.squash(result.cause))}`);
        } else if (result.value.exitCode !== 0) {
          failures.push(`${scenario}: Required scenario proof failed.`);
        }
      }
      return yield* failures.length === 0 ? Effect.void : reject(failures.join('\n'));
    }),
);

const cli = Command.make(
  'search-acceptance',
  {
    benchmark: Flag.Boolean('benchmark').pipe(Flag.withDefault(false)),
    commerce: Flag.Boolean('commerce').pipe(Flag.withDefault(false)),
    dryRun: Flag.Boolean('dry-run').pipe(Flag.withDefault(false)),
    evidence: Flag.String('evidence').pipe(
      Flag.withDescription('JSON Lines of scenario results from the selected proof run'),
      Flag.optional,
    ),
    integration: Flag.Boolean('integration').pipe(Flag.withDefault(false)),
    manifest: Flag.String('manifest').pipe(
      Flag.withDescription(
        'Trusted run manifest: basis, inventory revision, approved fixtures and per-scenario artifacts and owner contract versions',
      ),
      Flag.optional,
    ),
    native: Flag.Boolean('native').pipe(
      Flag.withDescription('Select root native-composition evidence'),
      Flag.withDefault(false),
    ),
    proof: Flag.Boolean('proof').pipe(
      Flag.withDescription('Require admitted evidence for the selected scenarios, without rerunning tests'),
      Flag.withDefault(false),
    ),
    scenario: Flag.String('scenario').pipe(
      Flag.withDescription('Select exactly one consumer/#issue/scenario/variant/boundary key'),
      Flag.optional,
    ),
  },
  (options) =>
    runSearchAcceptance({
      ...options,
      evidence: Option.getOrUndefined(options.evidence),
      manifest: Option.getOrUndefined(options.manifest),
      scenario: Option.getOrUndefined(options.scenario),
    }).pipe(
      Effect.flatMap(({ exitCode }) =>
        exitCode === 0 ? Effect.void : reject('Required scenario proof or focused suite failed.'),
      ),
    ),
).pipe(Command.withSubcommands([verifyNative]));

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  // Set the exit code instead of exiting, so Node exits only after the record stream on stdout has drained.
  const exit = await ManagedRuntime.make(NodeServices.layer).runPromiseExit(
    Effect.scoped(Command.run(cli, { version: '2.0.0' })).pipe(
      Effect.tapError((issue) => Console.error(String(issue))),
    ),
  );
  process.exitCode = Exit.isSuccess(exit) ? 0 : 1;
}
