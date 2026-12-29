import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Array as EffectArray, Config, Effect, Order, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

import { SHELL_CART_TASKS, SHELL_CART_WORLDS, taskDirectory } from '../ci/ci-matrices-rules.mts';
import { parseCiMatrices } from '../ci/ci-matrices.mts';
import { filterPaths } from '../plan-ci-checks.mts';
import {
  allowsNativeScriptImport,
  importsNativeScriptTestRunner,
  validateNativeScriptRegistration,
} from '../../tools/oxlint/effect-native/shared/native-script-test-registration.ts';
import {
  nativeScriptTestGlobs,
  isNativeScriptTest,
} from '../../tools/oxlint/effect-native/shared/native-script-test-filenames.ts';

const APP_ROOT_URL = new URL('../../', import.meta.url);
const TriggerSchema = Schema.Struct({ 'paths-ignore': Schema.optional(Schema.Array(Schema.String)) });
const WorkflowSchema = Schema.Struct({
  on: Schema.Struct({
    merge_group: Schema.optional(Schema.Struct({ types: Schema.Array(Schema.String) })),
    pull_request: TriggerSchema,
    push: TriggerSchema,
  }),
});

const readWorkflow = (name: string) =>
  Schema.decodeUnknownSync(WorkflowSchema)(
    parse(readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), 'utf-8')),
  );

const GATES_WORKFLOW = 'ultramodern-workspace-gates.yml';
const GATES_WORKFLOW_URL = new URL(`../../../.github/workflows/${GATES_WORKFLOW}`, import.meta.url);
const GATES_WORKFLOW_PATH = '.github/workflows/ultramodern-workspace-gates.yml';
const LINT_SELECTION = fileURLToPath(new URL('../ci/lint-shard-files.sh', import.meta.url));
const APP_PACKAGE_PATH = 'app/package.json';
const EMPTY_MODULE_SOURCE = 'export {};\n';
const CI_PLAN_JOB = 'ci-plan';
const WORKSPACE_UNIT_JOB = 'workspace-unit';
const WORKSPACE_UNIT_ARTIFACTS_JOB = 'workspace-unit-artifacts';
const SERVICE_INTEGRATION_JOB = 'service-integration';
const BROWSER_INTEGRATION_JOB = 'browser-integration';
const OWNER_INTEGRATION_JOB = 'owner-integration';
const NODE_TOPOLOGY_PROOF_JOB = 'node-topology-proof';
/** Builds the STABLE units of a releasable proof (zerops-stage.yml takes them from the proving run). */
const STAGE_UNITS_JOB = 'stage-units';
const STAGE_RUNTIME_JOB = 'stage-runtime';
const WORKSPACE_GATE_JOB = 'workspace-gate';
const WEIGHTED_SHARD_SCRIPT = 'scripts/ci/rstest-weighted-shard.sh';
const WORKSPACE_GATES_JOB = 'workspace-gates';
const QUALITY_AUDIT_WORKFLOW = 'quality-audit.yml';
const LEFTHOOK_CONFIG = 'lefthook.yml';
/** The overlay the gates workflow binds (CI_MATRICES_OVERLAY of its env), so the tests plan from what the gates run. */
const MATRICES_OVERLAY = Schema.decodeUnknownSync(
  Schema.Struct({ env: Schema.Struct({ CI_MATRICES_OVERLAY: Schema.NonEmptyString }) }),
)(parse(readFileSync(GATES_WORKFLOW_URL, 'utf-8'))).env.CI_MATRICES_OVERLAY;
/** The matrices the gates plan from (scripts/ci/ci-matrices.mts). */
const MATRICES = Result.getOrThrow(
  parseCiMatrices(
    readFileSync(new URL('../ci-matrices.json', import.meta.url), 'utf-8'),
    readFileSync(new URL(`../../${MATRICES_OVERLAY}`, import.meta.url), 'utf-8'),
  ),
);

const MatrixRowsSchema = Schema.Array(Schema.Record(Schema.String, Schema.Unknown));
const MatricesFileSchema = Schema.Struct({
  integration: MatrixRowsSchema,
  source: MatrixRowsSchema,
  unit: MatrixRowsSchema,
});

const outputFields = (file: string) =>
  Object.fromEntries(
    readFileSync(file, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
const matrixReference = (value: string) => {
  const expression = value.trim();
  if (!expression.startsWith('${{') || !expression.endsWith('}}')) {
    throw new Error('Expected an Actions expression');
  }
  const call = expression.slice(3, -2).trim();
  const open = call.indexOf('(');
  if (open < 1 || !call.endsWith(')')) {
    throw new Error('Expected a matrix decoder');
  }
  return {
    decoder: call.slice(0, open).trim().toLowerCase(),
    path: call
      .slice(open + 1, -1)
      .trim()
      .split('.'),
  };
};
const planReference = (key: string) => ({ decoder: 'fromjson', path: ['needs', 'ci-plan', 'outputs', key] });

/** Expand only matrix references for the full-run contract tests; separately test the actual planner. */
const readGateWorkflow = () => {
  const record = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
  const workflow = record(parse(readFileSync(GATES_WORKFLOW_URL, 'utf-8')));
  const jobs = { ...record(workflow['jobs']) };
  const matrices = Schema.decodeUnknownSync(MatricesFileSchema)(MATRICES);
  // The planner hands each matrix job only its own rows (scripts/plan-ci-checks.mts).
  for (const [job, key, rows] of [
    [WORKSPACE_GATE_JOB, 'source', matrices.source],
    [WORKSPACE_UNIT_JOB, 'unit', matrices.unit.filter((row) => row['node-artifacts'] !== true)],
    [WORKSPACE_UNIT_ARTIFACTS_JOB, 'unit-artifacts', matrices.unit.filter((row) => row['node-artifacts'] === true)],
    [SERVICE_INTEGRATION_JOB, 'integration', [{ name: 'Prepare integration database', suite: 'database' }]],
    [OWNER_INTEGRATION_JOB, 'integrationOwners', matrices.integration.filter((row) => row['suite'] === 'integration')],
    [BROWSER_INTEGRATION_JOB, 'integrationBrowser', matrices.integration.filter((row) => row['suite'] === 'browser')],
    [
      NODE_TOPOLOGY_PROOF_JOB,
      'integrationTopology',
      matrices.integration.filter((row) => row['suite'] === 'bootstrap'),
    ],
  ] as const) {
    const entry = record(jobs[job]);
    const strategy = record(entry['strategy']);
    const matrix = record(strategy['matrix']);
    expect(matrixReference(Schema.decodeUnknownSync(Schema.String)(matrix['include']))).toEqual(planReference(key));
    jobs[job] = { ...entry, strategy: { ...strategy, matrix: { ...matrix, include: rows } } };
  }
  // A releasable proof builds the STABLE units in its shards; any other plan builds none.
  const stageUnits = record(jobs[STAGE_UNITS_JOB]);
  const stageStrategy = record(stageUnits['strategy']);
  const stageMatrix = record(stageStrategy['matrix']);
  expect(matrixReference(Schema.decodeUnknownSync(Schema.String)(stageMatrix['shard']))).toEqual(
    planReference('stageUnits'),
  );
  const stageCount = Schema.decodeUnknownSync(Schema.Int)(record(stageUnits['env'])['SHARDS']);
  jobs[STAGE_UNITS_JOB] = {
    ...stageUnits,
    strategy: {
      ...stageStrategy,
      matrix: { ...stageMatrix, shard: Array.from({ length: stageCount }, (_, index) => index) },
    },
  };
  // Lint always runs the same three whole-tree slices, independent of the package plan.
  const lint = record(jobs['format-and-lint']);
  expect(record(record(lint['strategy'])['matrix'])['shard']).toEqual([1, 2, 3]);
  return { ...workflow, jobs };
};
/** The fixed system PATH a workflow step script runs with in these tests. */
const STEP_PATH = '/usr/bin:/bin';
const NATIVE_GIT = '/usr/bin/git';

const skipsGates = (changedPaths: readonly string[], ignored: readonly string[]) =>
  changedPaths.every((changedPath) => ignored.some((pattern) => path.matchesGlob(changedPath, pattern)));

const ROOT_DOCUMENTATION_TRIGGERS = [
  readWorkflow(GATES_WORKFLOW).on.push,
  readWorkflow(QUALITY_AUDIT_WORKFLOW).on.push,
  readWorkflow(QUALITY_AUDIT_WORKFLOW).on.pull_request,
];

it('deploys nothing and audits nothing for changes to repository-root documentation only', () => {
  for (const trigger of ROOT_DOCUMENTATION_TRIGGERS) {
    const ignored = trigger['paths-ignore'] ?? [];
    expect(skipsGates(['docs/contexts/tax/CONTEXT.md', 'CONTEXT-MAP.md', 'README.md', 'AGENTS.md'], ignored)).toBe(
      true,
    );
    for (const gatedPath of [
      'app/tools/oxlint/effect-native/rules/index.mts',
      'app/docs/architecture/DEPLOYMENT.md',
      'app/AGENTS.md',
      GATES_WORKFLOW_PATH,
      LEFTHOOK_CONFIG,
    ]) {
      expect(skipsGates(['docs/index.md', gatedPath], ignored)).toBe(false);
    }
  }
});

it('reports the required Workspace gates check on every pull request and merge group', () => {
  const workflow = readWorkflow(GATES_WORKFLOW);
  // A filtered pull request would never report the check the main ruleset requires, and could never merge.
  expect(workflow.on.pull_request['paths-ignore']).toBeUndefined();
  expect(workflow.on.merge_group?.types).toContain('checks_requested');
});

/** A GitHub Actions `${{ … }}` expression, written without JavaScript template placeholders. */
const expression = (body: string) => `\${{ ${body} }}`;
const WorkflowStepSchema = Schema.Struct({
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  id: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  name: Schema.String,
  run: Schema.optional(Schema.String),
  'timeout-minutes': Schema.optional(Schema.Number),
});

const QUEUE_PROOF_JOB = 'queue-proof';
const NODE_ARTIFACT_BUILD_JOB = 'node-artifact-build';
/** The integration matrix row that proves the deployment bootstrap and the built topology of every delivery unit. */
const BOOTSTRAP_SUITE = 'bootstrap';
const NATIVE_ARTIFACTS_STEP_ID = 'native-artifacts';
const FORMAT_AND_LINT_JOB = 'format-and-lint';
const STATIC_CONTRACTS_JOB = 'static-contracts';
/** The gates the plan decides, each one job: its expected result is `success` or `skipped`. */
const ROOT_GATE_JOBS = [
  WORKSPACE_GATE_JOB,
  WORKSPACE_UNIT_JOB,
  WORKSPACE_UNIT_ARTIFACTS_JOB,
  STATIC_CONTRACTS_JOB,
  FORMAT_AND_LINT_JOB,
  SERVICE_INTEGRATION_JOB,
  NODE_ARTIFACT_BUILD_JOB,
] as const;
/** The jobs that run a planned list of integration rows, with the plan output that lists them. */
const PLANNED_ROW_JOBS = [
  [BROWSER_INTEGRATION_JOB, 'integrationBrowser'],
  [OWNER_INTEGRATION_JOB, 'integrationOwners'],
  [NODE_TOPOLOGY_PROOF_JOB, 'integrationTopology'],
  [STAGE_UNITS_JOB, 'stageUnits'],
] as const;
/** The ci-plan outputs the gate aggregator reads. */
interface PlanOutputs {
  expected: string;
  integrationBrowser?: string | undefined;
  integrationOwners?: string | undefined;
  integrationTopology?: string | undefined;
  mode: string;
  stageUnits?: string | undefined;
}
/** Every job the required check reads, in the order it needs them. */
const GATE_JOBS = [
  ...ROOT_GATE_JOBS.slice(0, 6),
  BROWSER_INTEGRATION_JOB,
  OWNER_INTEGRATION_JOB,
  NODE_ARTIFACT_BUILD_JOB,
  NODE_TOPOLOGY_PROOF_JOB,
  STAGE_UNITS_JOB,
  STAGE_RUNTIME_JOB,
  'storefront-build',
  'whole-repo-typecheck',
] as const;
const GatedJobsSchema = Schema.Struct({
  env: Schema.Record(Schema.String, Schema.String),
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      if: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
      needs: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});

const stepPasses = (script: string, environment: Readonly<Record<string, string>>) => {
  try {
    execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', script], {
      env: { PATH: STEP_PATH, ...environment },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
};

it('requires the exact CI plan and rejects missing, failed or unplanned skipped gates', () => {
  const script = readFileSync(new URL('../check-ci-gates.sh', import.meta.url), 'utf-8');
  /** A plan whose row lists are filled exactly when the plan runs integration, and every job's result. */
  const needs = (mode: string, results: readonly string[], proof = 'skipped', proven?: string) => {
    const rows = JSON.stringify(['docs', 'proven'].includes(mode) ? [] : [{ name: 'row' }]);
    const outputs: PlanOutputs = {
      expected: JSON.stringify(
        Object.fromEntries(
          ROOT_GATE_JOBS.map((gate) => [gate, ['docs', 'proven'].includes(mode) ? 'skipped' : 'success']),
        ),
      ),
      integrationBrowser: rows,
      integrationOwners: rows,
      integrationTopology: rows,
      mode,
      stageUnits: rows,
    };
    return {
      [CI_PLAN_JOB]: { outputs, result: 'success' },
      [QUEUE_PROOF_JOB]: { outputs: proven === undefined ? {} : { proven }, result: proof },
      ...Object.fromEntries(GATE_JOBS.map((gate, index) => [gate, { result: results[index] }])),
    };
  };
  const passed = GATE_JOBS.map(() => 'success');
  const skipped = GATE_JOBS.map(() => 'skipped');
  const passes = (
    value: Readonly<
      Record<
        string,
        {
          // Serialized as Actions serializes job results; a job without outputs has none.
          readonly outputs?: object;
          readonly result: string;
        }
      >
    >,
  ) => stepPasses(script, { NEEDS_JSON: JSON.stringify(value) });
  expect(passes(needs('full', passed))).toBe(true);
  expect(passes(needs('docs', skipped))).toBe(true);
  expect(passes(needs('proven', skipped, 'success', 'true'))).toBe(true);
  expect(passes(needs('proven', skipped))).toBe(false);
  expect(passes(needs('full', skipped))).toBe(false);
  expect(passes(needs('full', ['failure', ...passed.slice(1)]))).toBe(false);
  expect(passes(needs('full', ['cancelled', ...passed.slice(1)]))).toBe(false);
  expect(passes(needs('full', passed, 'failure'))).toBe(false);
  const affected = needs('affected', passed);
  expect(passes(affected)).toBe(true);
  for (const job of [STAGE_RUNTIME_JOB, 'storefront-build', 'whole-repo-typecheck']) {
    expect(passes({ ...affected, [job]: { result: 'failure' } }), job).toBe(false);
    expect(passes({ ...affected, [job]: { result: 'skipped' } }), job).toBe(false);
  }
  // A job that runs a planned row list passes only as planned: run and green with rows, skipped without.
  for (const [job, output] of PLANNED_ROW_JOBS) {
    expect(passes({ ...affected, [job]: { result: 'skipped' } }), job).toBe(false);
    expect(passes({ ...affected, [job]: { result: 'failure' } }), job).toBe(false);
    const empty = needs('affected', passed);
    empty[CI_PLAN_JOB].outputs[output] = '[]';
    if (job === STAGE_UNITS_JOB) {
      expect(passes({ ...empty, [job]: { result: 'skipped' } })).toBe(false);
      Object.assign(empty, { [STAGE_RUNTIME_JOB]: { result: 'skipped' } });
    }
    expect(passes({ ...empty, [job]: { result: 'skipped' } }), job).toBe(true);
    expect(passes(empty), job).toBe(false);
    const missingRows = needs('affected', passed);
    const plannedOutputs = Object.entries(missingRows[CI_PLAN_JOB].outputs).filter(([key]) => key !== output);
    expect(
      passes({ ...missingRows, [CI_PLAN_JOB]: { outputs: Object.fromEntries(plannedOutputs), result: 'success' } }),
      job,
    ).toBe(false);
  }
  // An affected plan may leave test matrices without rows, but never every unit row or the builds.
  const testMatrices: readonly string[] = [WORKSPACE_UNIT_JOB, WORKSPACE_UNIT_ARTIFACTS_JOB, SERVICE_INTEGRATION_JOB];
  const rowJobs: readonly string[] = PLANNED_ROW_JOBS.map(([job]) => job);
  const planned = (skippedGates: readonly string[]) => {
    const value = needs('affected', passed);
    value[CI_PLAN_JOB].outputs.expected = JSON.stringify(
      Object.fromEntries(ROOT_GATE_JOBS.map((gate) => [gate, skippedGates.includes(gate) ? 'skipped' : 'success'])),
    );
    for (const [job, output] of PLANNED_ROW_JOBS) {
      if (skippedGates.includes(job)) {
        value[CI_PLAN_JOB].outputs[output] = '[]';
      }
    }
    return {
      ...value,
      ...Object.fromEntries(skippedGates.map((gate) => [gate, { result: 'skipped' }])),
    };
  };
  expect(passes(planned([SERVICE_INTEGRATION_JOB, OWNER_INTEGRATION_JOB]))).toBe(true);
  expect(passes(planned([WORKSPACE_UNIT_JOB, BROWSER_INTEGRATION_JOB]))).toBe(true);
  expect(passes(planned([...testMatrices, ...rowJobs]))).toBe(false);
  expect(passes(planned([NODE_ARTIFACT_BUILD_JOB]))).toBe(false);
  expect(passes(needs('affected', skipped))).toBe(false);
  // A scoped plan builds nothing and starts no service, but its source rows, static contracts and lint always run.
  const scoped = (skippedGates: readonly string[]) => {
    const value = planned(skippedGates);
    value[CI_PLAN_JOB].outputs.mode = 'scoped';
    return value;
  };
  const unbuilt = [...testMatrices, ...rowJobs, NODE_ARTIFACT_BUILD_JOB, STAGE_RUNTIME_JOB];
  expect(passes(scoped(unbuilt))).toBe(true);
  expect(passes(scoped(unbuilt.filter((gate) => gate !== WORKSPACE_UNIT_JOB)))).toBe(true);
  for (const required of [WORKSPACE_GATE_JOB, STATIC_CONTRACTS_JOB, FORMAT_AND_LINT_JOB]) {
    expect(passes(scoped([...unbuilt, required])), required).toBe(false);
  }
  expect(passes(needs('scoped', passed, 'success', 'true'))).toBe(false);
  expect(passes(needs('invented', passed))).toBe(false);
  const missing = needs('docs', skipped);
  missing[CI_PLAN_JOB].outputs.expected = '{}';
  expect(passes(missing)).toBe(false);
  const broken = needs('docs', skipped);
  broken[CI_PLAN_JOB].result = 'failure';
  expect(passes(broken)).toBe(false);
});

it('runs every job after the gates even when a merge-queue-proven run skipped them', () => {
  const { jobs } = Schema.decodeUnknownSync(GatedJobsSchema)(readGateWorkflow());
  const ancestors = (job: string): ReadonlySet<string> =>
    new Set((jobs[job]?.needs ?? []).flatMap((parent) => [parent, ...ancestors(parent)]));
  // A skipped ancestor skips a job whose `if` relies on the implicit success(), so every job that the
  // skipped gates precede must decide with !cancelled() (or always()) and check its own needs' results.
  const afterGates = Object.keys(jobs).filter((job) => GATE_JOBS.some((gate) => ancestors(job).has(gate)));
  expect(afterGates).toContain(WORKSPACE_GATES_JOB);
  for (const job of afterGates) {
    const condition = jobs[job]?.if?.trim() ?? '';
    const body = condition.startsWith('${{') && condition.endsWith('}}') ? condition.slice(3, -2) : condition;
    const predicate = body.split('&&')[0]?.trim() ?? '';
    const negated = predicate.startsWith('!');
    const call = negated ? predicate.slice(1).trim() : predicate;
    const statusFunction = call.endsWith('()') ? call.slice(0, -2).trim().toLowerCase() : undefined;
    const skipped = { always: true, cancelled: false };
    expect(
      statusFunction === 'always' || statusFunction === 'cancelled' ? skipped[statusFunction] !== negated : false,
      job,
    ).toBe(true);
  }
});

const ArtifactStepSchema = Schema.Struct({
  'continue-on-error': Schema.optional(Schema.Boolean),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  id: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  name: Schema.String,
  run: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const ArtifactBuildJobSchema = Schema.Struct({
  env: Schema.Record(Schema.String, Schema.String),
  name: Schema.String,
  needs: Schema.Array(Schema.String),
  permissions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  services: Schema.optional(Schema.Unknown),
  steps: Schema.Array(ArtifactStepSchema),
  strategy: Schema.Struct({
    matrix: Schema.Struct({
      include: Schema.Array(Schema.Struct({ shard: Schema.Number, units: Schema.String })),
      shard: Schema.Array(Schema.Number),
    }),
  }),
  'timeout-minutes': Schema.Number,
});
const ArtifactProofJobSchema = Schema.Struct({
  needs: Schema.Array(Schema.String),
  steps: Schema.Array(Schema.Struct({ ...ArtifactStepSchema.fields, wait: Schema.optional(Schema.String) })),
});
const ArtifactBuildWorkflowSchema = Schema.Struct({
  jobs: Schema.Struct({
    [NODE_ARTIFACT_BUILD_JOB]: ArtifactBuildJobSchema,
    [NODE_TOPOLOGY_PROOF_JOB]: ArtifactProofJobSchema,
  }),
});
const TopologyUnitsSchema = Schema.Struct({
  shell: Schema.Struct({ id: Schema.String, path: Schema.String }),
  verticals: Schema.Array(Schema.Struct({ id: Schema.String, path: Schema.String })),
});

const sorted = (values: readonly string[]) => EffectArray.sort(values, Order.String);
const readArtifactBuildJobs = () => Schema.decodeUnknownSync(ArtifactBuildWorkflowSchema)(readGateWorkflow()).jobs;
it('builds every delivery unit of the topology in exactly one build shard', () => {
  const { strategy } = readArtifactBuildJobs()[NODE_ARTIFACT_BUILD_JOB];
  const topology = Schema.decodeUnknownSync(TopologyUnitsSchema)(
    JSON.parse(readFileSync(new URL('../../topology/reference-topology.json', import.meta.url), 'utf-8')),
  );
  const units = [topology.shell, ...topology.verticals].map((unit) => unit.path);
  expect(strategy.matrix.include.map(({ shard }) => shard)).toEqual(strategy.matrix.shard);
  const built = strategy.matrix.include.flatMap(({ units: shardUnits }) => shardUnits.split(/\s+/u).filter(Boolean));
  expect(sorted(built)).toEqual(sorted(units));
  // A shard with no unit would only pay a runner's setup.
  expect(strategy.matrix.include.filter(({ units: shardUnits }) => shardUnits.trim() === '')).toEqual([]);
});

/** Runs the weighted shard runner with a `pnpm` whose `rstest list` reports these files, and records the run. */
const weightedShard = (shard: string, files: readonly string[]) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-weighted-shard-'));
  try {
    const pnpm = path.join(directory, 'pnpm');
    writeFileSync(
      pnpm,
      [
        '#!/bin/bash',
        // The listing file is the last argument; an unset status is 0 in shell arithmetic.
        'if [ "$3" = list ]; then for last; do :; done; printf %s "$FAKE_LIST" >"$last"; exit "$((FAKE_LIST_STATUS))"; fi',
        String.raw`printf "%s\n" "$@" >"$RUN_ARGUMENTS"`,
        '',
      ].join('\n'),
    );
    chmodSync(pnpm, 0o755);
    const runArguments = path.join(directory, 'run');
    execFileSync(
      '/bin/bash',
      [fileURLToPath(new URL('../ci/rstest-weighted-shard.sh', import.meta.url)), shard, 'unit'],
      {
        env: {
          CI_MATRICES_OVERLAY: MATRICES_OVERLAY,
          FAKE_LIST: JSON.stringify(files.map((file) => ({ file, type: 'file' }))),
          PATH: `${directory}:${STEP_PATH}`,
          RUN_ARGUMENTS: runArguments,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    try {
      return readFileSync(runArguments, 'utf-8')
        .split('\n')
        .filter((line) => line.startsWith('/'));
    } catch {
      return [];
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

it('deals the files of a split giant test family over the weighted shards and runs every file exactly once', () => {
  const family = ['consumption', 'expiry', 'identity', 'order', 'reconciliation', 'scope'].map(
    (group) => `/w/tests/integration/purchase-approval-fresh-proof-postgres-${group}.test.ts`,
  );
  const files = [...Array.from({ length: 12 }, (_, index) => `/w/tests/integration/file-${index}.test.ts`), ...family];
  const shards = ['1/6', '2/6', '3/6', '4/6', '5/6', '6/6'].map((shard) => weightedShard(shard, files));
  expect(sorted(shards.flat())).toEqual(sorted(files));
  // Rstest's own --shard would keep the alphabetically adjacent parts together; the weighted deal spreads them.
  for (const shard of shards) {
    expect(shard.filter((file) => family.includes(file))).toHaveLength(1);
  }
  expect(() => weightedShard('7/6', files)).toThrow();
  expect(() => weightedShard('1/2', [])).toThrow();
});

const GateCommandStepSchema = Schema.Struct({
  ...WorkflowStepSchema.fields,
  uses: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  'working-directory': Schema.optional(Schema.String),
});

const GateCommandsWorkflowSchema = Schema.Struct({
  jobs: Schema.Struct({
    [FORMAT_AND_LINT_JOB]: Schema.Struct({
      'continue-on-error': Schema.optional(Schema.Union([Schema.Boolean, Schema.String])),
      steps: Schema.Array(
        Schema.Struct({
          ...GateCommandStepSchema.fields,
          'continue-on-error': Schema.optional(Schema.Union([Schema.Boolean, Schema.String])),
          env: Schema.optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))),
        }),
      ),
      strategy: Schema.Struct({ matrix: Schema.Struct({ shard: Schema.Array(Schema.Number) }) }),
    }),
    'static-contracts': Schema.Struct({
      steps: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          parallel: Schema.optional(Schema.Array(Schema.Struct({ run: Schema.String }))),
          run: Schema.optional(Schema.String),
        }),
      ),
    }),
    [WORKSPACE_GATE_JOB]: Schema.Struct({
      steps: Schema.Array(GateCommandStepSchema),
      strategy: Schema.Struct({
        matrix: Schema.Struct({
          include: Schema.Array(
            Schema.Struct({
              commands: Schema.String,
              name: Schema.String,
              'node-artifacts': Schema.optional(Schema.Boolean),
            }),
          ),
        }),
      }),
    }),
    [WORKSPACE_UNIT_ARTIFACTS_JOB]: Schema.Struct({
      steps: Schema.Array(GateCommandStepSchema),
      strategy: Schema.Struct({
        matrix: Schema.Struct({
          include: Schema.Array(
            Schema.Struct({
              commands: Schema.String,
              name: Schema.String,
              'node-artifacts': Schema.optional(Schema.Boolean),
            }),
          ),
        }),
      }),
    }),
    [WORKSPACE_UNIT_JOB]: Schema.Struct({
      steps: Schema.Array(GateCommandStepSchema),
      strategy: Schema.Struct({
        matrix: Schema.Struct({
          include: Schema.Array(
            Schema.Struct({
              commands: Schema.String,
              name: Schema.String,
              'node-artifacts': Schema.optional(Schema.Boolean),
            }),
          ),
        }),
      }),
    }),
  }),
});
const RootScriptsSchema = Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) });
/** A workspace package manifest, whose scripts a package may omit entirely. */
const PackageScriptsSchema = Schema.Struct({
  scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const readRootScripts = () =>
  Schema.decodeUnknownSync(RootScriptsSchema)(
    JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')),
  );

const readGateCommandJobs = () => Schema.decodeUnknownSync(GateCommandsWorkflowSchema)(readGateWorkflow()).jobs;
const gateCommands = () => {
  const jobs = readGateCommandJobs();
  return ([WORKSPACE_GATE_JOB, WORKSPACE_UNIT_JOB, WORKSPACE_UNIT_ARTIFACTS_JOB] as const).flatMap((job) =>
    jobs[job].strategy.matrix.include.map(({ commands }) => commands.split('\n').filter(Boolean)),
  );
};

it('runs only root scripts that exist, and deals the tooling shards as 1/N to N/N', () => {
  const { scripts } = readRootScripts();
  const pnpmBuiltins = new Set(['add', 'dlx', 'exec', 'install', 'list', 'remove', 'run', 'store']);
  for (const command of gateCommands().flat()) {
    const name = /(?:^|\s)pnpm\s+(?<name>[a-z][\w:.-]*)/u.exec(command)?.groups?.['name'];
    if (name !== undefined && !pnpmBuiltins.has(name)) {
      expect(scripts[name], command).toBeDefined();
    }
  }
  const dealt = readGateCommandJobs()[WORKSPACE_GATE_JOB].strategy.matrix.include.flatMap((entry) => {
    const command = entry.commands.trim();
    const shard = command.includes(`${WEIGHTED_SHARD_SCRIPT} `) ? / (?<shard>\d+\/\d+) scripts /u.exec(command) : null;
    return shard?.groups?.['shard'] === undefined ? [] : [shard.groups['shard']];
  });
  const count = Number(dealt[0]?.split('/')[1]);
  expect(count).toBeGreaterThan(0);
  expect(sorted(dealt)).toEqual(sorted(Array.from({ length: count }, (_, index) => `${index + 1}/${count}`)));
});

it('executes every native Node tooling test once in CI and never collects it as an empty Rstest suite', () => {
  const workspace = fileURLToPath(new URL('../../', import.meta.url));
  const files = globSync(nativeScriptTestGlobs, { cwd: workspace }).filter(
    (file) =>
      isNativeScriptTest(file) &&
      importsNativeScriptTestRunner(file, readFileSync(path.join(workspace, file), 'utf-8')),
  );
  const registration = validateNativeScriptRegistration(workspace);
  expect(registration.errors).toEqual([]);
  expect(sorted(registration.files)).toEqual(sorted(files));
  for (const file of files) {
    expect(allowsNativeScriptImport(registration, path.join(workspace, file), 'node:test'), file).toBe(true);
    expect(allowsNativeScriptImport(registration, path.join(workspace, file), 'node:assert/strict'), file).toBe(true);
  }
  for (const scope of MATRICES.scopes) {
    for (const file of files) {
      expect(
        MATRICES.source.filter(
          ({ commands, name }) => scope.source.includes(name) && commands.split(/\s+/u).includes(file),
        ),
        `${scope.name}: ${file}`,
      ).toHaveLength(1);
    }
  }
});

it('requires the checkout browser in exactly the tooling shard that collects the checkout test', () => {
  const { steps, strategy } = readGateCommandJobs()[WORKSPACE_GATE_JOB];
  const selector = steps.find(({ id }) => id === 'checkout-browser');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-checkout-shard-'));
  try {
    writeFileSync(path.join(directory, 'mise'), '#!/bin/bash\nshift 2\nexec "$@"\n', { mode: 0o755 });
    writeFileSync(
      path.join(directory, 'pnpm'),
      '#!/bin/bash\nfor last; do :; done\nprintf %s "$FAKE_LIST" >"$last"\nexit "$((FAKE_LIST_STATUS))"\n',
      { mode: 0o755 },
    );
    const probe = '/w/scripts/tests/stage-n1-checkout.test.mts';
    const rows = strategy.matrix.include.filter(({ name }) => name.startsWith('Repository Tooling Tests ('));
    for (const size of [3, 4]) {
      const files = [...Array.from({ length: size }, (_, index) => `/w/scripts/tests/file-${index}.test.mts`), probe];
      const owners = rows.filter(({ commands }) => {
        const output = path.join(directory, 'output');
        writeFileSync(output, '');
        execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', selector?.run ?? 'exit 99'], {
          cwd: fileURLToPath(new URL('../..', import.meta.url)),
          env: {
            CI_MATRICES_OVERLAY: MATRICES_OVERLAY,
            COMMANDS: commands,
            FAKE_LIST: JSON.stringify(files.map((file) => ({ file, type: 'file' }))),
            GITHUB_OUTPUT: output,
            PATH: `${directory}:${STEP_PATH}`,
          },
        });
        const required = outputFields(output)['required'] === 'true';
        const shard = /\s(?<shard>\d+\/\d+)\s+scripts/u.exec(commands)?.groups?.['shard'] ?? 'missing';
        expect(required, commands).toBe(weightedShard(shard, files).includes(probe));
        return required;
      });
      expect(owners).toHaveLength(1);
    }
    expect(() =>
      execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', selector?.run ?? 'exit 99'], {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        env: {
          COMMANDS: rows[0]?.commands ?? '',
          FAKE_LIST_STATUS: '1',
          PATH: `${directory}:${STEP_PATH}`,
        },
      }),
    ).toThrow();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('records failed unit files without bailing on sibling packages or running root scripts', () => {
  for (const command of MATRICES.unit.flatMap(({ commands }) => commands.split('\n').filter(Boolean))) {
    expect(command).toContain('--config "$PWD/scripts/ci/gate.mts"');
    const selectors = filterPaths(command);
    if (selectors.every(({ exclude }) => exclude)) {
      expect(selectors, command).toContainEqual({ exclude: true, path: '.' });
    }
    if (selectors.length > 1) {
      expect(command).toContain('--no-bail');
    }
  }
});

const IntegrationRunnerSchema = Schema.Struct({
  env: Schema.optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))),
  needs: Schema.Array(Schema.String),
  steps: Schema.Array(
    Schema.Struct({
      ...WorkflowStepSchema.fields,
      background: Schema.optional(Schema.Boolean),
      'continue-on-error': Schema.optional(Schema.Boolean),
      uses: Schema.optional(Schema.String),
      wait: Schema.optional(Schema.String),
      with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
  strategy: Schema.Struct({
    matrix: Schema.Struct({
      include: Schema.Array(
        Schema.Struct({
          lanes: Schema.optional(Schema.Literals([1, 2, 4])),
          name: Schema.String,
          'native-composition': Schema.optional(Schema.Boolean),
          'proof-packages': Schema.optional(Schema.Array(Schema.String)),
          suite: Schema.Literals([BOOTSTRAP_SUITE, 'integration', 'browser', 'database']),
          tasks: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    }),
  }),
});
const IntegrationShardsWorkflowSchema = Schema.Struct({
  jobs: Schema.Struct({
    [BROWSER_INTEGRATION_JOB]: IntegrationRunnerSchema,
    [NODE_TOPOLOGY_PROOF_JOB]: IntegrationRunnerSchema,
    [OWNER_INTEGRATION_JOB]: IntegrationRunnerSchema,
    [SERVICE_INTEGRATION_JOB]: IntegrationRunnerSchema,
  }),
});
const readIntegrationJobs = () => Schema.decodeUnknownSync(IntegrationShardsWorkflowSchema)(readGateWorkflow()).jobs;

type IntegrationShard = (typeof IntegrationRunnerSchema.Type)['strategy']['matrix']['include'][number];

/** The workspace packages whose integration files a row's tasks run. */
const shardFilters = (shard: Pick<IntegrationShard, 'tasks'>) => [
  ...new Set(
    (shard.tasks ?? []).flatMap((task) => {
      const directory = taskDirectory(task);
      return directory === undefined ? [] : [`./${directory}`];
    }),
  ),
];
/** Every owner row of the complete plan. */
const integrationRows = () =>
  readIntegrationJobs()[OWNER_INTEGRATION_JOB].strategy.matrix.include.filter(({ suite }) => suite === 'integration');

it("never spends the repository's REST request limit on this run's own artifacts", () => {
  // Every owner row downloads seven artifacts, so two REST requests each stop all rows once a few runs share an hour.
  const sources = [
    'workflows/ultramodern-workspace-gates.yml',
    'actions/install-app/action.yml',
    'actions/restore-integration-database/action.yml',
    'actions/restore-node-units/action.yml',
  ].map((file) => readFileSync(new URL(`../../../.github/${file}`, import.meta.url), 'utf-8'));
  const commands = sources.flatMap((source) => source.split('\n').filter((line) => !line.trimStart().startsWith('#')));
  expect(commands.filter((line) => line.includes('gh run download'))).toEqual([]);
  // A token makes the action list and download through the REST API; only the seed, another run's artifact, needs one.
  expect(commands.filter((line) => line.trimStart().startsWith('github-token:'))).toHaveLength(1);
  const { steps } = readIntegrationJobs()[OWNER_INTEGRATION_JOB];
  expect(
    steps
      .filter(({ uses }) => uses?.startsWith('./.github/actions/restore-') === true)
      .map(({ background, id }) => [id, background]),
  ).toEqual([
    [NATIVE_ARTIFACTS_STEP_ID, true],
    ['integration-workers', true],
  ]);
  for (const id of [NATIVE_ARTIFACTS_STEP_ID, 'integration-workers']) {
    expect(
      steps.some(({ wait }) => wait === id),
      id,
    ).toBe(true);
  }
});

const ConcurrencyStepSchema = Schema.Struct({
  background: Schema.optional(Schema.Boolean),
  id: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  wait: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  'wait-all': Schema.optional(Schema.Unknown),
});
const ConcurrencyWorkflowSchema = Schema.Struct({
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      steps: Schema.optional(
        Schema.Array(
          Schema.Struct({
            ...ConcurrencyStepSchema.fields,
            parallel: Schema.optional(Schema.Array(ConcurrencyStepSchema)),
          }),
        ),
      ),
    }),
  ),
});
const CompositeActionSchema = Schema.Struct({
  runs: Schema.Struct({
    steps: Schema.optional(Schema.Array(Schema.Struct({ uses: Schema.optional(Schema.String) }))),
  }),
});

/** The repository actions the runner fetches only when a step using this local composite action starts. */
const lateFetchedActions = (uses: string | undefined): readonly string[] => {
  if (uses?.startsWith('./') !== true) {
    return [];
  }
  const { runs } = Schema.decodeUnknownSync(CompositeActionSchema)(
    parse(readFileSync(new URL(`../../../${uses.slice(2)}/action.yml`, import.meta.url), 'utf-8')),
  );
  return (runs.steps ?? []).flatMap((step) => {
    if (step.uses === undefined) {
      return [];
    }
    return step.uses.startsWith('./') ? lateFetchedActions(step.uses) : [step.uses];
  });
};

it('never lets two concurrent steps fetch the same action', () => {
  // The runner deletes and unpacks an action its "Set up job" did not fetch in the step that first needs it, with no
  // lock: concurrent local composite actions that share one break each other (run 52638695134). Set up job fetches
  // every `uses:` written in the job itself, whatever its `if`.
  const workflows = new URL('../../../.github/workflows/', import.meta.url);
  const races = readdirSync(workflows)
    .filter((file) => file.endsWith('.yml'))
    .flatMap((file) => {
      const { jobs } = Schema.decodeUnknownSync(ConcurrencyWorkflowSchema)(
        parse(readFileSync(new URL(file, workflows), 'utf-8')),
      );
      return Object.entries(jobs).flatMap(([job, { steps = [] }]) => {
        const fetchedInSetUp = new Set(
          steps.flatMap((step) => [step, ...(step.parallel ?? [])]).map(({ uses }) => uses),
        );
        const background = new Map<string, readonly string[]>();
        const shared = new Set<string>();
        for (const [index, step] of steps.entries()) {
          if (step['wait-all'] !== undefined) {
            background.clear();
          }
          for (const id of [step.wait ?? []].flat()) {
            background.delete(id);
          }
          const busy = [...background.values()].flat();
          const starting = (step.parallel ?? [step]).map(({ uses }) => [...new Set(lateFetchedActions(uses))]);
          for (const [position, actions] of starting.entries()) {
            const others = new Set([...busy, ...starting.slice(0, position).flat()]);
            for (const action of actions.filter((each) => others.has(each) && !fetchedInSetUp.has(each))) {
              shared.add(`${file} ${job}: ${action}`);
            }
          }
          if (step.background === true) {
            background.set(step.id ?? String(index), starting.flat());
          }
        }
        return [...shared];
      });
    });
  expect(races).toEqual([]);
});

/** Every file below an app directory with this suffix, relative to the app root. */
const integrationFiles = (directory: string, suffix: string): readonly string[] =>
  readdirSync(new URL(directory, APP_ROOT_URL), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => path.relative(fileURLToPath(APP_ROOT_URL), path.join(entry.parentPath, entry.name)));
/** Whole-owner files excluded from their family's shards, which run alone as whole tasks. */
const WHOLE_FILES = {
  './apps/shell-super-app': [
    'apps/shell-super-app/tests/integration/channel-publication-sitemap.test.ts',
    'apps/shell-super-app/tests/integration/agent-entities-replay.test.ts',
    'apps/shell-super-app/tests/integration/agent-entities-replay-authority.test.ts',
    'apps/shell-super-app/tests/integration/agent-entities-replay-targets.test.ts',
    'apps/shell-super-app/tests/integration/agent-entities-replay-withdrawal.test.ts',
    ...SHELL_CART_WORLDS.map((world) => `apps/shell-super-app/tests/integration/${world}.test.ts`),
    'apps/shell-super-app/tests/integration/reviewed-people-apply.test.ts',
    'apps/shell-super-app/tests/integration/server-owner-relay-native.test.ts',
    'apps/shell-super-app/tests/integration/crm-party-intake-workload-native.test.ts',
  ],
  './packages/core-runtime': [
    'packages/core-runtime/tests/integration/action-authority-v2-migration.test.ts',
    'packages/core-runtime/tests/integration/application-composition-authority-migration.test.ts',
    'packages/core-runtime/tests/integration/application-composition-durable-work-migration.test.ts',
    'packages/core-runtime/tests/integration/auth-namespace-migration.test.ts',
    'packages/core-runtime/tests/integration/contacts-identity-migration.test.ts',
    'packages/core-runtime/tests/integration/search-v2-cutover-migration.test.ts',
  ],
  './verticals/commerce-customer-context': [
    'verticals/commerce-customer-context/tests/integration/organization-profile-ico-migration-postgres.test.ts',
    'verticals/commerce-customer-context/tests/integration/stage-recovery-lane15-lifecycle.test.ts',
  ],
  './verticals/party-registry': [
    'verticals/party-registry/tests/integration/party-identity-runtime.test.ts',
    'verticals/party-registry/tests/integration/retail-customer-profile-atomicity.test.ts',
    'verticals/party-registry/tests/integration/official-identifier-original-input-migration.test.ts',
    'verticals/party-registry/tests/integration/verification-removal-migration.test.ts',
  ],
  './verticals/pricing': ['verticals/pricing/tests/integration/market-revision-whole-current-pricing-postgres.test.ts'],
  './verticals/privacy': ['verticals/privacy/tests/integration/privacy-composition-drain.test.ts'],
  root: [
    'scripts/integration/organization-source-customer-owner-conformance.test.mts',
    'scripts/integration/organization-source-customer-identity-conformance.test.mts',
    'scripts/integration/symmy-c14-customer-owner-conformance.test.mts',
    'scripts/integration/symmy-c14-customer-roundtrip-conformance.test.mts',
    'scripts/integration/symmy-c14-pricing-routes-conformance.test.mts',
    'scripts/integration/commerce-search-metrics.test.mts',
    'scripts/integration/migrator-runtime-owner-access.test.mts',
    'scripts/integration/stage-recovery-lifecycle.test.mts',
    'scripts/integration/vat-deploy-sequence.test.mts',
  ],
} satisfies Readonly<Record<string, readonly string[]>>;
/** Root integration files that run in another rstest project of app/rstest.config.ts: operator and owned-cluster tests. */
const ROOT_FILES_ELSEWHERE = [
  'scripts/integration/siampark-demo-http.test.mts',
  'scripts/integration/migration-equivalence.test.mts',
];
/**
 * Root integration files no demo row runs. The D23 Content acceptance needs the Core Media object store emulator,
 * which demo's CI does not provision (main runs it as whole:content-acceptance), and none of its cases skips. The
 * two Symmy import benchmarks are opt-in local measurements (default tens of thousands of records, hours of work),
 * run through rstest's `benchmarks` project.
 */
const ROOT_FILES_NOT_RUN = [
  'scripts/integration/content-acceptance.test.mts',
  'scripts/integration/symmy-customer-import-benchmark.test.mts',
  'scripts/integration/symmy-product-import-benchmark.test.mts',
];
/** Integration files a sharded family runs, minus the files its whole-owner tasks run alone. */
const familyFiles = (family: string) =>
  (family === 'root'
    ? integrationFiles('scripts/integration', '.test.mts').filter(
        (file) => !ROOT_FILES_ELSEWHERE.includes(file) && !ROOT_FILES_NOT_RUN.includes(file),
      )
    : integrationFiles(`${family.slice(2)}/tests/integration`, '.test.ts')
  ).filter((file) => !Object.entries(WHOLE_FILES).some(([owner, files]) => owner === family && files.includes(file)));
const NATIVE_TOPOLOGY_PROOFS = [
  'whole:organization',
  'whole:organization-identity',
  'whole:customer-readback',
  'whole:customer-roundtrip',
  'whole:pricing-routes',
  'whole:privacy',
  'whole:privacy-recovery',
  'whole:pricing',
  'whole:preproposal-basis',
  'whole:preproposal-approval',
] as const;
/** The migration and recovery proofs, each alone on a freshly reset lane database (scripts/plan-ci-checks.mts). */
const MIGRATION_PROOFS = [
  'whole:migrator-owner-access',
  'whole:stage-recovery',
  'whole:vat-deploy-sequence',
  'whole:core-runtime-migrations',
  'whole:customer-context-migrations',
  'whole:party-migrations',
];
const WHOLE_PROOFS = [
  ...NATIVE_TOPOLOGY_PROOFS,
  ...MIGRATION_PROOFS,
  'whole:storefront-sitemap',
  'whole:party-worker',
  'whole:retail-profile-atomicity',
  'whole:shell-agent-entities-replay',
  ...SHELL_CART_TASKS.map((task) => `whole:${task}`),
  'whole:shell-hosted-native',
  'whole:reviewed-people-apply',
  'whole:retail-search-metrics',
  'whole:retail-search-metrics-rest',
];
/** These tasks start `serve-units` on the checked-in topology ports and cannot share a runner with each other. */
const HOSTED_PORT_PROOFS = new Set([
  ...NATIVE_TOPOLOGY_PROOFS,
  'whole:shell-hosted-native',
  'whole:vat-deploy-sequence',
]);
/** Each sharded family's `k/n` shards, keyed by `root` or the package selector. */
const shardFamilies = (tasks: readonly string[]) => {
  const families = new Map<string, string[]>();
  for (const task of tasks) {
    const shard = /^(?<family>\.\/[a-z0-9/-]+)#(?<shard>\d+\/\d+)$/u.exec(task)?.groups;
    if (shard !== undefined) {
      families.set(shard['family'] ?? '', [...(families.get(shard['family'] ?? '') ?? []), shard['shard'] ?? '']);
    }
  }
  return families;
};

it('restores, starts and uses exactly the worker count each owner schedules', () => {
  const owner = readIntegrationJobs()[OWNER_INTEGRATION_JOB];
  const workers = expression('matrix.lanes');
  for (const row of owner.strategy.matrix.include) {
    expect(row.lanes, row.name).toBeDefined();
  }
  // The restore action passes its input to restore-integration-workers.sh.
  const restore = owner.steps.find(({ uses }) => uses === './.github/actions/restore-integration-database');
  expect(restore?.with?.['workers']).toBe(workers);
  for (const script of ['start-integration-workers.sh', 'run-integration-suites.sh']) {
    const step = owner.steps.find((entry) => entry.run?.includes(`scripts/ci/${script}`) === true);
    expect(step?.env?.['ONTOS_CI_ISOLATED_WORKERS'], script).toBe(workers);
  }
  const run = owner.steps.find((entry) => entry.run?.includes('scripts/ci/run-integration-suites.sh') === true);
  expect(run?.env?.['INTEGRATION_LANES']).toBe(workers);
});

// Rstest sorts a family's files by hash and gives shard k of n its k-th slice. A row list that misses a
// k, repeats one or names more shards than files would silently skip or fail files, so every family's
// shards across the owner rows must be exactly 1..n with n no larger than its file count.
it('covers every integration file exactly once across the owner rows', () => {
  for (const file of [...Object.values(WHOLE_FILES).flat(), ...ROOT_FILES_ELSEWHERE, ...ROOT_FILES_NOT_RUN]) {
    expect(existsSync(new URL(file, APP_ROOT_URL)), file).toBe(true);
  }
  const tasks = integrationRows().flatMap((row) => row.tasks ?? []);
  expect(new Set(tasks).size).toBe(tasks.length);
  const families = shardFamilies(tasks);
  for (const [family, shards] of families) {
    const count = Number(shards[0]?.split('/')[1]);
    expect(sorted(shards), family).toEqual(
      sorted(Array.from({ length: count }, (_, index) => `${index + 1}/${count}`)),
    );
    expect(count, family).toBeLessThanOrEqual(familyFiles(family).length);
    if (family === 'root') {
      // One file per root task, so a root file never shares a task with another as files are added.
      expect(count).toBe(familyFiles(family).length);
    }
  }
  // Every whole-owner proof and unsharded package runs once, and no package runs both whole and sharded.
  for (const whole of WHOLE_PROOFS) {
    expect(tasks).toContain(whole);
  }
  for (const task of tasks.filter((candidate) => taskDirectory(candidate) !== undefined && !candidate.includes('#'))) {
    expect(families.has(task), task).toBe(false);
  }
});

it('names every package integration suite and runs no two native topology proofs on one runner', () => {
  const rows = integrationRows();
  // Every package whose own manifest defines an integration suite is named by some row.
  const namedPackages = [...new Set(rows.flatMap(shardFilters))];
  const tested = (['apps', 'packages', 'verticals'] as const).flatMap((group) =>
    readdirSync(new URL(`../../${group}`, import.meta.url), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const manifest = new URL(`../../${group}/${entry.name}/package.json`, import.meta.url);
        if (!existsSync(manifest)) {
          return [];
        }
        const { scripts: own } = Schema.decodeUnknownSync(PackageScriptsSchema)(
          JSON.parse(readFileSync(manifest, 'utf-8')),
        );
        return own?.['test:integration'] === undefined ? [] : [`./${group}/${entry.name}`];
      }),
  );
  expect(sorted(tested)).toEqual(sorted(namedPackages));
  // A row never runs two native topology proofs side by side.
  for (const row of rows) {
    const native = (row.tasks ?? []).filter((task) => NATIVE_TOPOLOGY_PROOFS.some((proof) => proof === task));
    expect(native.length, row.name).toBeLessThanOrEqual(1);
    const fixedPorts = (row.tasks ?? []).filter((task) => HOSTED_PORT_PROOFS.has(task));
    expect(fixedPorts.length, row.name).toBeLessThanOrEqual(1);
  }
});

it('publishes a downloaded Node build set only when every shard is complete and safe', () => {
  const producer = readArtifactBuildJobs()[NODE_ARTIFACT_BUILD_JOB].strategy.matrix.shard;
  expect(producer).toEqual([1, 2, 3, 4, 5, 6]);
  execFileSync('/bin/bash', [fileURLToPath(new URL('../ci/test-unpack-unit-build-outputs.sh', import.meta.url))], {
    encoding: 'utf-8',
    timeout: 60_000,
  });
});

it('prints all failing hook chunks and later fixes without changing the index', () => {
  execFileSync('/bin/bash', [fileURLToPath(new URL('../ci/test-lint-files.sh', import.meta.url))], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    encoding: 'utf-8',
    timeout: 60_000,
  });
  execFileSync('/bin/bash', [fileURLToPath(new URL('../ci/test-lint-regressions.sh', import.meta.url))], {
    encoding: 'utf-8',
    timeout: 60_000,
  });
});

it('refuses to select files for any lint shard that does not exist', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-lint-proof-'));
  try {
    execFileSync(NATIVE_GIT, ['init', '--quiet', directory]);
    // The stage-only docs and proof rows went with stage lint.
    for (const shard of ['proof', 'docs', 'unknown']) {
      expect(
        () => execFileSync('/bin/bash', [LINT_SELECTION, shard], { cwd: directory, stdio: 'pipe' }),
        shard,
      ).toThrow();
    }
    expect(() => execFileSync('/bin/bash', [LINT_SELECTION], { cwd: directory, stdio: 'pipe' })).toThrow();
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('formats and lints every tracked file in exactly one pre-commit hook shard', () => {
  const shards = 3;
  const select = `bash "${LINT_SELECTION}" "$SHARD" >"$RUNNER_TEMP/shard-files"`;
  const sourceRepository = fileURLToPath(new URL('../../../', import.meta.url));
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-lint-shards-'));
  const repository = path.join(directory, 'repository');
  try {
    mkdirSync(repository);
    execFileSync(NATIVE_GIT, ['init', '--quiet', repository], { env: { PATH: STEP_PATH } });
    const sourcePaths = [
      GATES_WORKFLOW_PATH,
      'README.md',
      'app/apps/shell-super-app/package.json',
      APP_PACKAGE_PATH,
      'app/packages/core-runtime/package.json',
      'app/scripts/check.mts',
      'app/scripts/zerops/build-app.sh',
      'app/verticals/catalog/package.json',
      LEFTHOOK_CONFIG,
    ];
    for (const file of sourcePaths) {
      const destination = path.join(repository, file);
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, readFileSync(path.join(sourceRepository, file)));
    }
    const specialPaths = [
      'app/source/with spaces.ts',
      'app/source/with\nnewline.ts',
      'app/source/žluťoučký.ts',
      'app/source/star*.ts',
    ];
    const fixturePaths = [
      ...Array.from({ length: shards * 2 + 1 }, (_, index) => `app/source/file-${index}.ts`),
      ...['akros-storefront', 'n1-storefront'].flatMap((storefront) =>
        ['src/pages/index.tsx', 'tools/build.mts', 'tests/catalog.test.ts'].map((file) => `app/${storefront}/${file}`),
      ),
      ...specialPaths,
    ];
    for (const file of fixturePaths) {
      const destination = path.join(repository, file);
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, EMPTY_MODULE_SOURCE);
    }
    execFileSync(NATIVE_GIT, ['-C', repository, 'add', '--all'], { env: { PATH: STEP_PATH } });
    const untrackedPath = 'app/source/untracked-negative.ts';
    writeFileSync(path.join(repository, untrackedPath), EMPTY_MODULE_SOURCE);
    const selected = Array.from({ length: shards }, (_, index) => {
      execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', select], {
        cwd: repository,
        env: { PATH: STEP_PATH, RUNNER_TEMP: directory, SHARD: String(index + 1), SHARDS: String(shards) },
      });
      return readFileSync(path.join(directory, 'shard-files'), 'utf-8').split('\0').filter(Boolean);
    });
    const tracked = execFileSync(NATIVE_GIT, ['ls-files', '-z'], {
      cwd: repository,
      encoding: 'utf-8',
      maxBuffer: 8 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean);
    expect(tracked).toHaveLength(sourcePaths.length + fixturePaths.length);
    for (const file of specialPaths) {
      expect(tracked).toContain(file);
    }
    expect(tracked).not.toContain(untrackedPath);
    expect(sorted(selected.flat())).toEqual(sorted(tracked));
    // Each shard is one contiguous slice in `git ls-files` order, so it loads only the type programs of its packages.
    expect(selected.flat()).toEqual(tracked);
    expect(shards).toBeGreaterThan(1);
    for (const files of selected) {
      expect(files.length).toBeGreaterThan(0);
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('exports the built Composition path to native tests only after its derivation succeeds', () => {
  const { steps } = Schema.decodeUnknownSync(IntegrationShardsWorkflowSchema)(readGateWorkflow()).jobs[
    SERVICE_INTEGRATION_JOB
  ];
  const derive = steps.find((step) => step.if === 'matrix.native-composition == true' && step.run !== undefined);
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-native-composition-step-'));
  try {
    for (const exitCode of [0, 37]) {
      const temporary = path.join(directory, String(exitCode));
      mkdirSync(temporary);
      const executable = path.join(temporary, 'mise');
      // This executable checks only the workflow's CLI boundary, not the derivation codec.
      writeFileSync(
        executable,
        `#!/bin/bash
set -euo pipefail
if [[ "$DERIVATION_EXIT_CODE" != 0 ]]; then exit "$DERIVATION_EXIT_CODE"; fi
while [[ $# -gt 0 ]]; do
  if [[ "$1" == --snapshot-output ]]; then printf '%s' '{"derived":true}' > "$2"; fi
  shift
done
`,
      );
      chmodSync(executable, 0o755);
      const environmentFile = path.join(temporary, 'environment');
      writeFileSync(environmentFile, '');
      const passed = stepPasses(derive?.run ?? 'exit 1', {
        DERIVATION_EXIT_CODE: String(exitCode),
        GITHUB_ENV: environmentFile,
        PATH: `${temporary}:${STEP_PATH}`,
        RUNNER_TEMP: temporary,
      });
      const snapshot = path.join(temporary, 'native-composition-snapshot.json');
      expect(passed).toBe(exitCode === 0);
      expect(outputFields(environmentFile)).toEqual(
        exitCode === 0 ? { NATIVE_1290_COMPOSITION_SNAPSHOT_PATH: snapshot } : {},
      );
      if (exitCode === 0) {
        expect(JSON.parse(readFileSync(snapshot, 'utf-8'))).toEqual({ derived: true });
      }
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('ships a runnable fresh-database proof for the actual app artifact without overwriting existing contents', () => {
  const scriptUrl = new URL('../prove-zerops-migrator-artifact.sh', import.meta.url);
  const script = fileURLToPath(scriptUrl);
  expect(spawnSync('/bin/sh', ['-n', script]).status).toBe(0);
  const artifact = mkdtempSync(path.join(os.tmpdir(), 'ontos-existing-migrator-artifact-'));
  const marker = path.join(artifact, 'preserved-owner-data');
  try {
    const original = Buffer.from([0, 1, 255]);
    writeFileSync(marker, original);
    expect(spawnSync('/bin/sh', [script, artifact]).status).toBe(1);
    expect(readFileSync(marker)).toEqual(original);
  } finally {
    rmSync(artifact, { force: true, recursive: true });
  }
});

it('refuses root native integration when the same-run build archives are missing', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-native-artifact-step-'));
  try {
    expect(
      spawnSync(
        '/bin/bash',
        [fileURLToPath(new URL('../unpack-unit-build-outputs.sh', import.meta.url)), directory, '.output'],
        { env: { PATH: STEP_PATH }, stdio: ['ignore', 'pipe', 'pipe'] },
      ).status,
    ).toBe(1);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

const AnyStepSchema = Schema.Struct({
  env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  id: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  'timeout-minutes': Schema.optional(Schema.Number),
  uses: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const InstallActionSchema = Schema.Struct({
  runs: Schema.Struct({ steps: Schema.Array(AnyStepSchema) }),
});
const readInstallAction = () =>
  Schema.decodeUnknownSync(InstallActionSchema)(
    parse(readFileSync(new URL('../../../.github/actions/install-app/action.yml', import.meta.url), 'utf-8')),
  ).runs.steps;

const LOCKFILE_RECORD = 'lockfile-verified.jsonl';
/** Runs one lockfile-verdict step of the install action with bash, as the composite step does. */
const runVerdictStep = (mode: 'locate' | 'reuse' | 'publish', env: Readonly<Record<string, string>>) => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'install-app-verdict-output-'));
  const output = path.join(scratch, 'github-output');
  writeFileSync(output, '');
  try {
    const matches = readInstallAction().filter((step) =>
      mode === 'locate'
        ? step.id === 'verdict'
        : step.env?.['RECORD'] === expression('steps.verdict.outputs.record') &&
          step.env['STAGING'] === expression('steps.verdict.outputs.staging') &&
          step.if?.includes(`inputs.lockfile-verdict == '${mode}'`) === true,
    );
    expect(matches).toHaveLength(1);
    const run = Schema.decodeUnknownSync(Schema.String)(matches[0]?.run);
    const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run], {
      env: { GITHUB_OUTPUT: output, PATH: STEP_PATH, ...env },
    });
    return { outputs: outputFields(output), status: result.status };
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
};

// pnpm reads and writes its record in ${XDG_CACHE_HOME:-$HOME/.cache}/pnpm on Linux; a record put anywhere else,
// or a publish that uploads nothing, would silently bring the supply-chain check back to every job.
it('moves only pnpm’s lockfile record between pnpm’s cache directory and the artifact', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'install-app-verdict-'));
  try {
    const temp = path.join(home, 'runner-temp');
    const locate = (mode: string, xdg?: string) => {
      const env = { HOME: home, MODE: mode, RUNNER_TEMP: temp };
      return runVerdictStep('locate', xdg === undefined ? env : { ...env, XDG_CACHE_HOME: xdg });
    };
    expect(locate('reuse', path.join(home, 'xdg')).outputs['record']).toBe(
      path.join(home, 'xdg/pnpm', LOCKFILE_RECORD),
    );
    expect(locate('publish').status).toBe(0);
    expect(locate('save').status).not.toBe(0);
    const { record = '', staging = '' } = locate('reuse').outputs;
    expect(record).toBe(path.join(home, '.cache/pnpm', LOCKFILE_RECORD));
    expect(staging).toBe(path.join(temp, 'pnpm-lockfile-verdict'));
    const env = { HOME: home, RECORD: record, STAGING: staging };

    // Nothing published in this attempt: no record, and pnpm runs its check.
    expect(runVerdictStep('reuse', env).status).toBe(0);
    expect(existsSync(record)).toBe(false);
    // A publisher whose pnpm wrote no record fails instead of uploading nothing.
    expect(runVerdictStep('publish', env).status).toBe(1);
    expect(existsSync(staging)).toBe(false);

    mkdirSync(path.dirname(record), { recursive: true });
    writeFileSync(record, '{"lockfile":{"hash":"published"}}\n');
    expect(runVerdictStep('publish', env).status).toBe(0);
    expect(readdirSync(staging)).toEqual([LOCKFILE_RECORD]);
    rmSync(path.join(home, '.cache'), { force: true, recursive: true });

    // The downloaded artifact may hold more than the record; only the record reaches pnpm's cache directory.
    mkdirSync(path.join(staging, 'v12/metadata'), { recursive: true });
    writeFileSync(path.join(staging, 'v12/metadata/forged.json'), '{}');
    expect(runVerdictStep('reuse', env).status).toBe(0);
    expect(JSON.parse(readFileSync(record, 'utf-8'))).toEqual({ lockfile: { hash: 'published' } });
    expect(readdirSync(path.dirname(record))).toEqual([LOCKFILE_RECORD]);
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});

const workspaceManifest = (name: string, dependencies: Readonly<Record<string, string>>) =>
  JSON.stringify({ dependencies, name, private: true, version: '1.0.0' });

const lookup = (script: string) => execFileSync('/bin/sh', ['-c', script], { encoding: 'utf-8' }).trim();

it('uses a restored workspace only when pnpm would run in it without installing', () => {
  const verify = readInstallAction().find(({ id }) => id === 'restored')?.run ?? 'exit 1';
  // The step needs mapfile, which bash has since version 4 and macOS's /bin/bash (3.2) lacks, so take the
  // first bash on PATH that has it instead of the first bash. An empty or relative entry is read from the
  // current directory, as the shell reads it, and printed absolute because the fixture runs elsewhere.
  const bash = lookup(
    [
      'entries="$PATH:"; IFS=:; set -f',
      'for d in $entries; do',
      '  case "$d" in /*) ;; *) d="$PWD/$d" ;; esac',
      '  if "$d/bash" -c "type mapfile" >/dev/null 2>&1; then echo "$d/bash"; break; fi',
      'done',
    ].join('\n'),
  );
  expect(bash).not.toBe('');
  const pnpm = lookup('command -v pnpm');
  const node = lookup('command -v node');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-restored-workspace-'));
  const bin = path.join(directory, 'bin');
  const workspace = path.join(directory, 'app');
  const bareModules = path.join(workspace, 'packages/bare/node_modules');
  const linkedModules = path.join(workspace, 'packages/linked/node_modules');
  const env = { CI: 'true', HOME: directory, PATH: `${bin}:${path.dirname(pnpm)}:${path.dirname(node)}:${STEP_PATH}` };
  const usable = () => {
    const output = path.join(directory, 'output');
    writeFileSync(output, '');
    execFileSync(bash, ['--noprofile', '--norc', '-eo', 'pipefail', '-c', verify], {
      cwd: workspace,
      env: { ...env, GITHUB_OUTPUT: output, PACKAGES: 'packages/bare\npackages/linked', RESTORED: 'true' },
      stdio: 'pipe',
    });
    return outputFields(output)['usable'];
  };
  try {
    mkdirSync(bin);
    // Only mise is substituted; the dependency check runs the real pnpm against the installed fixture.
    writeFileSync(path.join(bin, 'mise'), '#!/bin/sh\n[ "$1 $2" = "exec --" ] || exit 2\nshift 2\nexec "$@"\n');
    chmodSync(path.join(bin, 'mise'), 0o755);
    for (const [member, dependencies] of [
      ['bare', {}],
      ['linked', { bare: 'workspace:*' }],
    ] as const) {
      mkdirSync(path.join(workspace, 'packages', member), { recursive: true });
      writeFileSync(path.join(workspace, 'packages', member, 'package.json'), workspaceManifest(member, dependencies));
    }
    writeFileSync(path.join(workspace, 'package.json'), workspaceManifest('workspace', {}));
    writeFileSync(path.join(workspace, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    execFileSync(pnpm, ['install', '--offline', '--no-frozen-lockfile'], { cwd: workspace, env, stdio: 'pipe' });
    // The action's own install is frozen; the restored tree is the one that install leaves.
    execFileSync(pnpm, ['install', '--offline', '--frozen-lockfile'], { cwd: workspace, env, stdio: 'pipe' });
    // A package without dependencies gets no node_modules, and a complete tree is still used.
    expect(existsSync(bareModules)).toBe(false);
    expect(existsSync(linkedModules)).toBe(true);
    expect(usable()).toBe('true');
    // A package that declares dependencies but lost its node_modules: pnpm refuses to run, so it is a clean miss.
    rmSync(linkedModules, { force: true, recursive: true });
    expect(usable()).toBe('false');
    expect(existsSync(path.join(workspace, 'node_modules'))).toBe(false);
    expect(existsSync(bareModules)).toBe(false);
    expect(existsSync(linkedModules)).toBe(false);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('proves the pinned formatter and linter configuration inputs on unchanged files', () => {
  execFileSync('/bin/bash', [fileURLToPath(new URL('../ci/test-lint-configuration.sh', import.meta.url))], {
    encoding: 'utf-8',
  });
});

it.effect('executes the composite lint action itself and reports findings for every selectable shard', () =>
  Effect.gen(function* compositeLintAction() {
    const toolsPath = yield* Config.String('PATH');
    const home = yield* Config.String('HOME');
    const ciDirectory = 'app/scripts/ci';
    const sourceRepository = fileURLToPath(new URL('../../../', import.meta.url));
    const action = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        runs: Schema.Struct({
          steps: Schema.Array(
            Schema.Struct({
              env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
              if: Schema.optionalKey(Schema.String),
              run: Schema.String,
              shell: Schema.String,
            }),
          ),
        }),
      }),
    )(parse(readFileSync(path.join(sourceRepository, '.github/actions/lint-app/action.yml'), 'utf-8')));
    const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-composite-lint-'));
    try {
      execFileSync(NATIVE_GIT, ['init', '--quiet', directory]);
      const files = [
        'app/apps/fixture.ts',
        'app/scripts/fixture.ts',
        'app/verticals/inventory/fixture.ts',
        'app/docs/README.md',
      ];
      for (const file of files) {
        mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        writeFileSync(path.join(directory, file), EMPTY_MODULE_SOURCE);
      }
      mkdirSync(path.join(directory, ciDirectory), { recursive: true });
      for (const script of ['lint-files.sh', 'lint-shard-files.sh']) {
        writeFileSync(
          path.join(directory, ciDirectory, script),
          readFileSync(path.join(sourceRepository, ciDirectory, script)),
        );
      }
      writeFileSync(
        path.join(directory, LEFTHOOK_CONFIG),
        `pre-commit:
  jobs:
    - name: global
      root: app/
      run: printf x >> ../count-$SHARD_MARKER; exit 1
    - name: lint
      root: app/
      run: printf '%s\\n' {staged_files} > ../files-$SHARD_MARKER; exit 1
`,
      );
      execFileSync(NATIVE_GIT, ['add', '.'], { cwd: directory });
      execFileSync(
        NATIVE_GIT,
        [
          '-c',
          'user.name=Lint fixture',
          '-c',
          'user.email=lint@example.invalid',
          'commit',
          '--quiet',
          '-m',
          'Create action fixture',
        ],
        { cwd: directory },
      );
      mkdirSync(path.join(directory, 'app/node_modules/.bin'), { recursive: true });
      symlinkSync(
        path.join(sourceRepository, 'app/node_modules/.bin/lefthook'),
        path.join(directory, 'app/node_modules/.bin/lefthook'),
      );
      for (const shard of ['1', '2', '3']) {
        let output = '';
        let status = 0;
        for (const step of action.runs.steps) {
          const environment = Object.fromEntries(
            Object.entries(step.env ?? {}).map(([key, value]) => [
              key,
              value.replaceAll(expression('inputs.shard'), shard),
            ]),
          );
          const result = spawnSync('/bin/bash', ['-e', '-o', 'pipefail', '-c', step.run], {
            cwd: directory,
            encoding: 'utf-8',
            env: { ...environment, HOME: home, PATH: toolsPath, RUNNER_TEMP: directory, SHARD_MARKER: shard },
          });
          output += result.stdout + result.stderr;
          status = result.status ?? -1;
          if (status !== 0) {
            break;
          }
        }
        expect(status, `shard ${shard}: ${output}`).toBe(1);
        expect(readFileSync(path.join(directory, `count-${shard}`))).toHaveLength(1);
        expect(existsSync(path.join(directory, `files-${shard}`))).toBe(true);
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }),
);
