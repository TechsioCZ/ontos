import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Config, Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';
import { parse } from 'yaml';

import { DeliveryPlanSchema, MUTATION_MARKER, SERVICES } from '../zerops/delivery-plan.mts';
import { collectToolingProcess } from './tooling-process-fixture.mts';

const app = path.resolve(import.meta.dirname, '../..');
const HISTORY = 'scripts/zerops/read-delivery-history.sh';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const WORKFLOW = '.github/workflows/zerops-stage.yml';
const run = (id: number, number: number, conclusion: string | null, status = 'completed') => ({
  conclusion,
  event: 'push',
  head_branch: 'demo/sales-crm',
  head_repository: { id: 1 },
  head_sha: id === 10 ? BASE : 'c'.repeat(40),
  id,
  path: WORKFLOW,
  repository: { id: 1 },
  run_attempt: 1,
  run_number: number,
  status,
});
const jobs = (markerConclusion: string | null) => ({
  jobs: [
    {
      id: 1,
      steps: [
        { conclusion: 'success', name: 'Checkout', status: 'completed' },
        ...(markerConclusion === null
          ? []
          : [{ conclusion: markerConclusion, name: MUTATION_MARKER, status: 'completed' }]),
      ],
    },
  ],
  total_count: 1,
});

/**
 * A `gh api <path> [--jq <filter>]` that answers from fixture files named by the path; an unknown path fails like an
 * API error. The zip endpoint answers with the fixture zip's bytes.
 */
const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
[ "$1" = api ] || exit 9
route="$2"
shift 2
filter='.'
if [ "\${1:-}" = --jq ]; then filter="$2"; fi
name="$(printf '%s' "$route" | tr -c 'A-Za-z0-9' '_')"
if [ -f "$FIXTURES/$name.zip" ]; then cat "$FIXTURES/$name.zip"; exit 0; fi
[ -f "$FIXTURES/$name.json" ] || { echo "no fixture for $route" >&2; exit 1; }
jq -c "$filter" "$FIXTURES/$name.json"
`;
const fixtureName = (route: string) => route.replaceAll(/[^A-Za-z0-9]/gu, '_');

// Enforce Linux's 128 KiB per-argument limit on macOS as well; only the argv path is restricted, not files or stdin.
const fakeJq = `#!/usr/bin/env bash
export LC_ALL=C
for arg in "$@"; do
  if ((\${#arg} >= 131072)); then echo 'jq argument exceeds 128 KiB' >&2; exit 126; fi
  if [[ "\${FAIL_HISTORY_WRITE:-}" == true && "$arg" == '{runs:'* ]]; then
    echo 'cannot serialize history' >&2
    exit 73
  fi
done
PATH="$REAL_JQ_PATH" exec jq "$@"
`;

const StageWorkflowSchema = Schema.Struct({
  concurrency: Schema.optionalKey(Schema.Unknown),
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      concurrency: Schema.optionalKey(Schema.Struct({ 'cancel-in-progress': Schema.Boolean, group: Schema.String })),
      if: Schema.optionalKey(Schema.String),
      needs: Schema.optionalKey(Schema.Array(Schema.String)),
      steps: Schema.Array(
        Schema.Struct({
          id: Schema.optionalKey(Schema.String),
          if: Schema.optionalKey(Schema.String),
          name: Schema.String,
          run: Schema.optionalKey(Schema.String),
          uses: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});
const readStageWorkflow = Effect.gen(function* readStage() {
  const fs = yield* FileSystem.FileSystem;
  return Schema.decodeUnknownSync(StageWorkflowSchema)(
    parse(yield* fs.readFileString(path.resolve(app, '..', WORKFLOW))),
  );
});

// One job releases one CI-proven commit. The proof already linted it and built its STABLE units, so no lint, plan or
// build job runs beside it, and only it takes the zerops-stage turn; no newer release cancels a running one.
it.effect('releases in one job that alone takes the zerops-stage turn, marks the attempt and delivers', () =>
  Effect.gen(function* oneReleaseJob() {
    const workflow = yield* readStageWorkflow;
    expect(workflow.concurrency).toBeUndefined();
    // The one delivery job, then the regression suite of the released commit, which changes nothing on stage.
    expect(Object.keys(workflow.jobs)).toEqual(['deliver', 'e2e']);
    const { deliver, e2e } = workflow.jobs;
    expect(e2e?.needs).toEqual(['deliver']);
    expect(e2e?.concurrency).toBeUndefined();
    expect(deliver?.needs).toBeUndefined();
    expect(deliver?.if).toBe("github.ref == 'refs/heads/demo/sales-crm'");
    expect(deliver?.concurrency).toEqual({ 'cancel-in-progress': false, group: 'zerops-stage' });
    const steps = deliver?.steps ?? [];
    for (const step of steps) {
      expect(step.run ?? '', step.name).not.toContain('ls-remote');
      expect(step.uses ?? '', step.name).not.toBe('./.github/actions/lint-app');
      expect(step.run ?? '', step.name).not.toContain('build-shard-units');
    }
    expect(steps.some((step) => step.name === MUTATION_MARKER)).toBe(true);
    expect(steps.some((step) => step.uses === './.github/actions/deliver-stage')).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

// The commit is chosen and proven before anything of it runs with stage secrets; the plan is retained before the marker.
it.effect('chooses a commit on the trunk, requires its full proof, plans, and only then marks a mutation', () =>
  Effect.gen(function* releaseOrder() {
    const steps = (yield* readStageWorkflow).jobs['deliver']?.steps ?? [];
    const index = (predicate: (step: (typeof steps)[number]) => boolean) => steps.findIndex(predicate);
    const release = index(({ id }) => id === 'release');
    const checkout = index(({ uses }) => uses?.startsWith('actions/checkout@') === true);
    const proof = index(({ run: command }) => command === 'bash app/scripts/ci/commit-proof.sh require-full');
    const plan = index(({ id }) => id === 'plan');
    const retained = index(({ name }) => name === 'Retain the delivery decision');
    const marker = index(({ name }) => name === MUTATION_MARKER);
    expect(release).toBe(0);
    const order = [release, checkout, proof, plan, retained, marker];
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((left, right) => left - right));
    // The release commit is validated by this workflow file itself, before any checkout of it.
    expect(steps[release]?.run).toContain('compare/$GITHUB_SHA...$sha');
    expect(steps[release]?.run).toContain('identical | behind) ;;');
    expect(steps[release]?.run).toContain('RELEASE_SHA=$sha');
  }).pipe(Effect.provide(NodeServices.layer)),
);

/** The API answers, as JSON text by route, and the services of each plan artifact, by its zip route. */
const runHistory = (
  fixtures: Readonly<Record<string, string>>,
  zips: Readonly<Record<string, Schema.Json>>,
  command = `bash ${HISTORY} comparison >"$RUNNER_TEMP/comparison.json"; bash ${HISTORY} complete "$RUNNER_TEMP/comparison.json"`,
) =>
  Effect.gen(function* runHistoryReader() {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const bin = path.join(directory, 'bin');
    const data = path.join(directory, 'fixtures');
    yield* fs.makeDirectory(bin);
    yield* fs.makeDirectory(data);
    yield* fs.writeFileString(path.join(bin, 'gh'), fakeGh);
    yield* fs.chmod(path.join(bin, 'gh'), 0o700);
    yield* fs.writeFileString(path.join(bin, 'jq'), fakeJq);
    yield* fs.chmod(path.join(bin, 'jq'), 0o700);
    for (const [route, body] of Object.entries(fixtures)) {
      yield* fs.writeFileString(path.join(data, `${fixtureName(route)}.json`), body);
    }
    for (const [route, services] of Object.entries(zips)) {
      const staging = path.join(directory, `zip-${fixtureName(route)}`);
      yield* fs.makeDirectory(staging);
      yield* fs.writeFileString(path.join(staging, 'plan.json'), JSON.stringify({ schemaVersion: 2, services }));
      const zipped = yield* collectToolingProcess(
        ChildProcess.make('zip', ['-q', path.join(data, `${fixtureName(route)}.zip`), 'plan.json'], { cwd: staging }),
      );
      expect(zipped.status, zipped.stderr).toBe(0);
    }
    const originalPath = yield* Config.String('PATH');
    return yield* collectToolingProcess(
      ChildProcess.make('bash', ['-e', '-c', command], {
        cwd: app,
        env: {
          FIXTURES: data,
          GITHUB_REPOSITORY: 'owner/repo',
          GITHUB_RUN_NUMBER: '20',
          PATH: `${bin}:${originalPath}`,
          REAL_JQ_PATH: originalPath,
          RELEASE_SHA: HEAD,
          RUNNER_TEMP: directory,
        },
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const readHistory = (fixtures: Readonly<Record<string, string>>, zips: Readonly<Record<string, Schema.Json>> = {}) =>
  runHistory(fixtures, zips).pipe(
    Effect.map(({ status, stderr, stdout }) => {
      expect(status, stderr).toBe(0);
      return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(stdout);
    }),
  );

const RUNS = 'repos/owner/repo/actions/workflows/zerops-stage.yml/runs?branch=demo%2Fsales-crm&per_page=50';
const runPage = (runs: readonly ReturnType<typeof run>[], total = runs.length) =>
  JSON.stringify({ total_count: total, workflow_runs: runs });
const greenPage = runPage([run(10, 10, 'success')]);
const failedAfterGreen = runPage([run(13, 13, 'failure'), run(10, 10, 'success')]);
const COMPARE = `repos/owner/repo/compare/${BASE}...${HEAD}?per_page=1`;
const jobsOf = (id: number) => `repos/owner/repo/actions/runs/${String(id)}/jobs?filter=all&per_page=100`;
const artifactsOf = (id: number) => `repos/owner/repo/actions/runs/${String(id)}/artifacts?name=zerops-delivery-plan`;

it.effect('reads the newest green run as the base, every later run that changed stage, and the comparison', () =>
  Effect.gen(function* historyRead() {
    const history = yield* readHistory(
      {
        [artifactsOf(13)]: JSON.stringify({ artifacts: [{ id: 77 }] }),
        [COMPARE]: JSON.stringify({
          files: [
            { filename: 'app/n1-storefront/src/a.ts', status: 'modified' },
            { filename: 'b.ts', previous_filename: 'a.ts', status: 'renamed' },
          ],
          status: 'ahead',
        }),
        [jobsOf(12)]: JSON.stringify(jobs(null)),
        [jobsOf(13)]: JSON.stringify(jobs('success')),
        [RUNS]: runPage([
          run(13, 13, 'failure'),
          run(12, 12, 'cancelled'),
          run(10, 10, 'success'),
          run(9, 9, 'failure'),
          { ...run(14, 14, 'success'), head_branch: 'other' },
          // Pull requests that name their branch like the stage branch and run their own copy of this workflow,
          // one from a fork: never a base, never a run that changed stage.
          { ...run(16, 16, 'success'), event: 'pull_request', head_repository: { id: 2 } },
          { ...run(15, 15, 'failure'), event: 'pull_request' },
        ]),
      },
      { 'repos/owner/repo/actions/artifacts/77/zip': ['storefront', 'shop'] },
    );
    // An array matches only with the same length: neither pull request is listed.
    expect(history).toMatchObject({ runs: [13, 12, 10, 9, 14].map((id) => ({ id })) });
    expect(history).toMatchObject({
      comparison: {
        ancestor: true,
        base: BASE,
        changedPaths: ['a.ts', 'app/n1-storefront/src/a.ts', 'b.ts'],
        truncated: false,
      },
      mutations: [
        { mutated: true, runId: 13, services: ['storefront', 'shop'] },
        { mutated: false, runId: 12, services: null },
      ],
    });
  }),
);

it.effect('reads past a full page of newer runs and does not trust a partial or moving run list', () =>
  Effect.gen(function* paginatedRuns() {
    const newer = Array.from({ length: 50 }, (_, index) => run(80 - index, 80 - index, 'failure'));
    const first = { [COMPARE]: JSON.stringify({ files: [], status: 'ahead' }), [RUNS]: runPage(newer, 51) };
    const next = `${RUNS}&page=2`;
    const complete = yield* readHistory({ ...first, [next]: runPage([run(10, 10, 'success')], 51) });
    expect(complete).toMatchObject({ comparison: { base: BASE }, mutations: [] });
    for (const partial of [
      first,
      { ...first, [next]: runPage([], 51) },
      { ...first, [next]: greenPage },
      { ...first, [next]: runPage([run(80, 80, 'success')], 51) },
    ]) {
      expect(yield* readHistory(partial)).toEqual({ comparison: null, mutations: [], runs: null });
    }
  }),
);

it.effect('keeps a paginated run history larger than Linux argv intact through both reader phases', () =>
  Effect.gen(function* largeHistory() {
    const newer = Array.from({ length: 650 }, (_, index) => run(670 - index, 670 - index, 'failure'));
    const all = [...newer, run(13, 13, 'failure'), run(10, 10, 'success')];
    const total = all.length;
    const pages = Object.fromEntries(
      Array.from({ length: Math.ceil(total / 50) }, (_, index) => [
        index === 0 ? RUNS : `${RUNS}&page=${String(index + 1)}`,
        runPage(all.slice(index * 50, (index + 1) * 50), total),
      ]),
    );
    const history = yield* readHistory({
      ...pages,
      [COMPARE]: JSON.stringify({ files: [], status: 'identical' }),
      [jobsOf(13)]: JSON.stringify(jobs(null)),
    });
    expect(history).toMatchObject({
      comparison: { ancestor: true, base: BASE, changedPaths: [], truncated: false },
      mutations: [{ mutated: false, runId: 13, services: null }],
      runs: all.map(({ id }) => ({ id })),
    });
    expect(Buffer.byteLength(JSON.stringify(history))).toBeGreaterThan(128 * 1024);
  }),
);

it.effect('reports serialization failures instead of succeeding without a history document', () =>
  Effect.gen(function* failedHistoryWrite() {
    const green = { [COMPARE]: JSON.stringify({ files: [], status: 'identical' }), [RUNS]: greenPage };
    const comparisonFixtures: readonly Readonly<Record<string, string>>[] = [
      {},
      { [RUNS]: runPage([run(13, 13, 'failure')]) },
      green,
    ];
    for (const fixtures of comparisonFixtures) {
      const { status, stderr, stdout } = yield* runHistory(
        fixtures,
        {},
        `FAIL_HISTORY_WRITE=true bash ${HISTORY} comparison`,
      );
      expect(status).toBe(73);
      expect(stdout).toBe('');
      expect(stderr).toContain('cannot serialize history');
    }
    const { status, stderr, stdout } = yield* runHistory(
      green,
      {},
      `bash ${HISTORY} comparison >"$RUNNER_TEMP/comparison.json"; FAIL_HISTORY_WRITE=true bash ${HISTORY} complete "$RUNNER_TEMP/comparison.json"`,
    );
    expect(status).toBe(73);
    expect(stdout).toBe('');
    expect(stderr).toContain('cannot serialize history');
  }),
);

it.effect('reads mutation markers beyond 100 jobs and treats incomplete attempts as unknown', () =>
  Effect.gen(function* paginatedMutations() {
    const first = {
      jobs: Array.from({ length: 100 }, (_, id) => ({ id, steps: [] })),
      total_count: 101,
    };
    const second = { jobs: [{ id: 100, steps: jobs('success').jobs[0]?.steps }], total_count: 101 };
    const common = {
      [artifactsOf(13)]: JSON.stringify({ artifacts: [{ id: 77 }] }),
      [COMPARE]: JSON.stringify({ files: [], status: 'identical' }),
      [jobsOf(13)]: JSON.stringify(first),
      [RUNS]: failedAfterGreen,
    };
    const history = yield* readHistory(
      { ...common, [`${jobsOf(13)}&page=2`]: JSON.stringify(second) },
      { 'repos/owner/repo/actions/artifacts/77/zip': ['app'] },
    );
    expect(history).toMatchObject({ mutations: [{ mutated: true, runId: 13, services: ['app'] }] });
    const untouched = yield* readHistory({
      ...common,
      [`${jobsOf(13)}&page=2`]: JSON.stringify({ jobs: [{ id: 100, steps: [] }], total_count: 101 }),
    });
    expect(untouched).toMatchObject({ mutations: [{ mutated: false, runId: 13, services: null }] });
    for (const page of [
      null,
      {},
      { jobs: [], total_count: 101 },
      { ...second, total_count: 102 },
      { jobs: [{ id: 100 }], total_count: 101 },
    ]) {
      const partial = yield* readHistory(
        page === null ? common : { ...common, [`${jobsOf(13)}&page=2`]: JSON.stringify(page) },
      );
      expect(partial).toMatchObject({ mutations: [{ mutated: null, runId: 13, services: null }] });
    }
    // Even a marker on the readable page cannot turn an unreadable remainder into a complete answer.
    const incomplete = yield* readHistory({
      ...common,
      [jobsOf(13)]: JSON.stringify({ jobs: jobs('success').jobs, total_count: 101 }),
    });
    expect(incomplete).toMatchObject({ mutations: [{ mutated: null, runId: 13, services: null }] });
    const duplicate = yield* readHistory({
      ...common,
      [`${jobsOf(13)}&page=2`]: JSON.stringify({ jobs: [{ id: 0, steps: [] }], total_count: 101 }),
    });
    expect(duplicate).toMatchObject({ mutations: [{ mutated: null, runId: 13, services: null }] });
  }),
);

it.effect('leaves every part it cannot read empty, so the plan deploys every service', () =>
  Effect.gen(function* unreadableHistory() {
    expect(yield* readHistory({})).toEqual({ comparison: null, mutations: [], runs: null });
    const partial = yield* readHistory({
      [COMPARE]: JSON.stringify({
        files: Array.from({ length: 300 }, (_, index) => ({ filename: `f${String(index)}`, status: 'added' })),
        status: 'ahead',
      }),
      [jobsOf(13)]: JSON.stringify(jobs('success')),
      [RUNS]: failedAfterGreen,
    });
    expect(partial).toMatchObject({
      comparison: { truncated: true },
      mutations: [{ mutated: true, runId: 13, services: null }],
    });
    const diverged = yield* readHistory({
      [COMPARE]: JSON.stringify({ files: [], status: 'diverged' }),
      [RUNS]: greenPage,
    });
    expect(diverged).toMatchObject({ comparison: { ancestor: false } });
  }),
);

/** Runs the real planner on this checkout's HEAD; its CLI decodes the reader's untrusted history. */
const planWith = (history: Schema.Json) =>
  Effect.gen(function* realPlanner() {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(path.join(directory, 'history.json'), JSON.stringify(history));
    const head = (yield* collectToolingProcess(
      ChildProcess.make('git', ['rev-parse', 'HEAD'], { cwd: app }),
    )).stdout.trim();
    const result = yield* collectToolingProcess(
      ChildProcess.make('node', ['scripts/zerops/delivery-plan-cli.mts', 'plan', directory], {
        cwd: app,
        env: {
          GITHUB_EVENT_NAME: 'push',
          GITHUB_OUTPUT: path.join(directory, 'outputs'),
          GITHUB_RUN_ATTEMPT: '1',
          GITHUB_RUN_NUMBER: '20',
          RELEASE_SHA: head,
        },
        extendEnv: true,
      }),
    );
    expect(result.status, result.stderr).toBe(0);
    const plan = yield* Schema.decodeEffect(Schema.fromJsonString(DeliveryPlanSchema))(
      yield* fs.readFileString(path.join(directory, 'plan.json')),
    );
    return { outputs: yield* fs.readFileString(path.join(directory, 'outputs')), plan };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
const greenBase = { mutations: [], runs: [run(10, 10, 'success')] };
const changing = (changedPaths: readonly string[]) => ({
  ...greenBase,
  comparison: { ancestor: true, base: BASE, changedPaths, truncated: false },
});

it.live('executes the real planner: an unreadable comparison deploys every service', () =>
  Effect.gen(function* unreadableComparison() {
    const { outputs, plan } = yield* planWith({ ...greenBase, comparison: null });
    expect(plan.base).toBe(BASE);
    expect(plan.full).toBe(true);
    for (const service of ['app', 'storefront', 'shop', 'n1', 'full']) {
      expect(outputs).toContain(`${service}=true\n`);
    }
  }),
);

it.live("executes the real planner over this commit's reference graph: CI-only changes deploy nothing", () =>
  Effect.gen(function* ciOnly() {
    // A test beside the delivery scripts is no delivery script: no service reads it.
    const { outputs, plan } = yield* planWith(
      changing([
        '.github/workflows/ultramodern-workspace-gates.yml',
        'app/scripts/tests/ci-workflows.test.mts',
        'app/scripts/zerops/app-boot-stages.test.mts',
      ]),
    );
    expect(plan.full).toBe(false);
    expect(plan.services).toEqual([]);
    expect(outputs).toContain('any=false\n');
  }),
);

it.live("executes the real planner over this commit's reference graph: what stage runs deploys every service", () =>
  Effect.gen(function* deliveredInputs() {
    // stage-warmup.mts left this list with the proofs (6c6620eafb): stage no longer runs it.
    for (const changed of [
      WORKFLOW,
      'app/scripts/zerops/app-host.mts',
      'app/scripts/run-zerops-migrator.mjs',
      'app/scripts/zerops/push-service.sh',
    ]) {
      const { plan } = yield* planWith(changing([changed]));
      expect(plan.full, changed).toBe(true);
    }
  }),
);

it.effect('leaves malformed comparison file records unknown rather than granting partial or empty proof', () =>
  Effect.gen(function* malformedComparison() {
    for (const files of [
      null,
      {},
      [null],
      [{}],
      [{ filename: '' }],
      [{ filename: 'valid.ts', status: 'modified' }, {}],
      [{ filename: 'new.txt' }],
      [{ filename: 'new.txt', status: null }],
      [{ filename: 'new.txt', status: '' }],
      [{ filename: 'new.txt', status: 'unknown' }],
      [{ filename: 'new.txt', status: 1 }],
      [{ filename: 'new.ts', previous_filename: null, status: 'copied' }],
      [{ filename: 'new.ts', previous_filename: '', status: 'copied' }],
      [{ filename: 'new.ts', status: 'renamed' }],
      [{ filename: 'new.ts', previous_filename: '', status: 'renamed' }],
      [{ filename: 'new.ts', previous_filename: null, status: 'renamed' }],
    ]) {
      const history = yield* readHistory({
        [COMPARE]: JSON.stringify({ files, status: 'identical' }),
        [RUNS]: greenPage,
      });
      expect(history).toMatchObject({ comparison: null });
    }
  }),
);

it.effect('accepts every documented GitHub file status and preserves supplied copy origins', () =>
  Effect.gen(function* documentedStatuses() {
    for (const status of ['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']) {
      const origin = status === 'renamed' || status === 'copied';
      const history = yield* readHistory({
        [COMPARE]: JSON.stringify({
          files: [
            origin ? { filename: 'new.txt', previous_filename: 'old.txt', status } : { filename: 'new.txt', status },
          ],
          status: 'ahead',
        }),
        [RUNS]: greenPage,
      });
      expect(history).toMatchObject({
        comparison: { changedPaths: origin ? ['new.txt', 'old.txt'] : ['new.txt'], truncated: false },
      });
    }
    // GitHub's diff-entry schema does not require previous_filename for copies.
    expect(
      yield* readHistory({
        [COMPARE]: JSON.stringify({ files: [{ filename: 'copy.txt', status: 'copied' }], status: 'ahead' }),
        [RUNS]: greenPage,
      }),
    ).toMatchObject({ comparison: { changedPaths: ['copy.txt'] } });
  }),
);

it.effect('retains both names when a renamed configuration makes unchanged files lint differently', () =>
  Effect.gen(function* renamedConfiguration() {
    const history = yield* readHistory({
      [COMPARE]: JSON.stringify({
        files: [{ filename: 'notes/old-config.txt', previous_filename: '.editorconfig', status: 'renamed' }],
        status: 'ahead',
      }),
      [RUNS]: greenPage,
    });
    expect(history).toMatchObject({
      comparison: { changedPaths: ['.editorconfig', 'notes/old-config.txt'], truncated: false },
    });
  }),
);

it.effect('keeps unknown marker outcomes unknown unless another attempt proves mutation', () =>
  Effect.gen(function* unknownMarker() {
    for (const outcome of [
      { conclusion: null, status: 'completed' },
      { status: 'completed' },
      { status: 'queued' },
      { conclusion: 'unrecognized', status: 'completed' },
      { conclusion: null, status: 'unrecognized' },
      { conclusion: 'failure', status: 'unrecognized' },
    ]) {
      const unknown = { id: 2, steps: [{ ...outcome, name: MUTATION_MARKER }] };
      for (const proved of [false, true]) {
        const allJobs = proved ? [unknown, ...jobs('success').jobs] : [unknown];
        const history = yield* readHistory({
          [COMPARE]: JSON.stringify({ files: [], status: 'identical' }),
          [jobsOf(13)]: JSON.stringify({ jobs: allJobs, total_count: allJobs.length }),
          [RUNS]: failedAfterGreen,
        });
        expect(history).toMatchObject({ mutations: [{ mutated: proved ? true : null, runId: 13, services: null }] });
      }
    }
  }),
);

it.live('recovers every service for unknown markers on Markdown-only changes, but not known unstarted markers', () =>
  Effect.gen(function* markerRecovery() {
    for (const { conclusion, full, status } of [
      { conclusion: 'unrecognized', full: true, status: 'completed' },
      { conclusion: 'failure', full: true, status: 'unrecognized' },
      { conclusion: 'skipped', full: false, status: 'completed' },
      { conclusion: 'failure', full: false, status: 'completed' },
      { conclusion: null, full: false, status: 'queued' },
      { full: true, status: 'queued' },
    ]) {
      const history = yield* readHistory({
        [COMPARE]: JSON.stringify({ files: [{ filename: 'README.md', status: 'modified' }], status: 'ahead' }),
        [jobsOf(13)]: JSON.stringify({
          jobs: [{ id: 1, steps: [{ conclusion, name: MUTATION_MARKER, status }] }],
          total_count: 1,
        }),
        [RUNS]: failedAfterGreen,
      });
      expect(history).toMatchObject({ mutations: [{ mutated: full ? null : false, runId: 13, services: null }] });
      const { outputs, plan } = yield* planWith(history);
      expect(plan.base).toBe(BASE);
      expect(plan.changedPaths).toEqual(['README.md']);
      expect(plan.full).toBe(full);
      expect(plan.services).toEqual(full ? SERVICES : []);
      expect(plan.reasons).toEqual(full ? ['whether run 13 changed stage could not be read'] : []);
      expect(outputs).toContain(`any=${String(full)}\n`);
    }
  }),
);

it.live('recovers every service for empty or malformed mutated plans, but retains a valid service subset', () =>
  Effect.gen(function* mutatedPlanRecovery() {
    for (const services of [[], null, {}, 'app', [null], ['app', 'unrecognized'], ['storefront']]) {
      const full = !Array.isArray(services) || services[0] !== 'storefront';
      const history = yield* readHistory(
        {
          [artifactsOf(13)]: JSON.stringify({ artifacts: [{ id: 77 }] }),
          [COMPARE]: JSON.stringify({ files: [{ filename: 'README.md', status: 'modified' }], status: 'ahead' }),
          [jobsOf(13)]: JSON.stringify(jobs('success')),
          [RUNS]: failedAfterGreen,
        },
        { 'repos/owner/repo/actions/artifacts/77/zip': services },
      );
      expect(history).toMatchObject({ mutations: [{ mutated: true, runId: 13, services: full ? null : services }] });
      const { outputs, plan } = yield* planWith(history);
      expect(plan.base).toBe(BASE);
      expect(plan.changedPaths).toEqual(['README.md']);
      expect(plan.full).toBe(full);
      expect(plan.services).toEqual(full ? SERVICES : ['storefront']);
      expect(plan.reasons).toEqual([
        full
          ? 'run 13 changed stage and its plan could not be read'
          : 'run 13 changed storefront without being verified',
      ]);
      expect(plan.unverifiedRuns).toEqual([13]);
      expect(outputs).toContain('any=true\n');
    }
  }),
);

it.effect('preserves STABLE for explicit dispatch and starts DEV for every demo push, including documentation', () =>
  Effect.gen(function* environmentTriggers() {
    const fs = yield* FileSystem.FileSystem;
    const stable = Schema.decodeUnknownSync(Schema.Struct({ on: Schema.Record(Schema.String, Schema.Unknown) }))(
      parse(yield* fs.readFileString(path.resolve(app, '..', WORKFLOW))),
    );
    expect(Object.keys(stable.on)).toEqual(['workflow_dispatch']);
    const dev = Schema.decodeUnknownSync(
      Schema.Struct({
        on: Schema.Struct({
          push: Schema.Record(Schema.String, Schema.Unknown),
        }),
      }),
    )(parse(yield* fs.readFileString(path.resolve(app, '..', '.github/workflows/zerops-dev.yml'))));
    expect(dev.on.push).toEqual({ branches: ['demo/sales-crm'] });
  }).pipe(Effect.provide(NodeServices.layer)),
);
