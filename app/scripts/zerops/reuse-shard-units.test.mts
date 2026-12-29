import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Config, Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';
import { parse } from 'yaml';

import { collectToolingProcess } from '../tests/tooling-process-fixture.mts';

const APP = path.resolve(import.meta.dirname, '../..');
const REUSE = 'scripts/zerops/reuse-shard-units.sh';
const RELEASE_WORKFLOW = path.resolve(APP, '../.github/workflows/zerops-stage.yml');
const GATES_WORKFLOW = path.resolve(APP, '../.github/workflows/ultramodern-workspace-gates.yml');
const DIGEST = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const IDENTITY_STEP = 'Write the unit identities';
const NATIVE_STEP = "Build and boot the Alpine release from this run's units";
const BUILD_STEP = "Build the shard's STABLE units";
const DOWNLOAD_STEP = "Download this run's STABLE bundles";
const UNITS_ARCHIVE = 'units.tar.zst';

const StepSchema = Schema.Struct({
  env: Schema.optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))),
  id: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
});
const JobSchema = Schema.Struct({
  env: Schema.optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))),
  if: Schema.optional(Schema.String),
  needs: Schema.optional(Schema.Array(Schema.String)),
  steps: Schema.Array(StepSchema),
});
const StepWithInputsSchema = Schema.Struct({
  ...StepSchema.fields,
  with: Schema.optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))),
});
const ReleaseSchema = Schema.Struct({
  env: Schema.Record(Schema.String, Schema.String),
  jobs: Schema.Struct({
    deliver: Schema.Struct({ ...JobSchema.fields, steps: Schema.Array(StepWithInputsSchema) }),
  }),
});
const GatesSchema = Schema.Struct({
  jobs: Schema.Struct({
    'ci-plan': Schema.Struct({ steps: Schema.Array(StepSchema) }),
    'stage-runtime': Schema.Struct({
      ...JobSchema.fields,
      steps: Schema.Array(StepWithInputsSchema),
      strategy: Schema.Struct({ matrix: Schema.Struct({ runtime: Schema.Array(Schema.String) }) }),
    }),
    'stage-units': Schema.Struct({
      ...JobSchema.fields,
      steps: Schema.Array(StepWithInputsSchema),
      strategy: Schema.Struct({ matrix: Schema.Struct({ shard: Schema.String }) }),
    }),
  }),
});

const release = Effect.gen(function* readRelease() {
  const fs = yield* FileSystem.FileSystem;
  return yield* Schema.decodeUnknownEffect(ReleaseSchema)(parse(yield* fs.readFileString(RELEASE_WORKFLOW)));
});
const gates = Effect.gen(function* readGates() {
  const fs = yield* FileSystem.FileSystem;
  return (yield* Schema.decodeUnknownEffect(GatesSchema)(parse(yield* fs.readFileString(GATES_WORKFLOW)))).jobs;
});
const stepRun = (job: typeof JobSchema.Type, name: string) =>
  Effect.gen(function* findStep() {
    const step = job.steps.find((candidate) => candidate.name === name);
    if (step?.run === undefined) {
      return yield* Effect.die(`no run script in step ${name}`);
    }
    return step.run;
  });

/** Runs a script the way GitHub runs a `run:` step: bash, errexit and pipefail, in the given directory. */
const runStep = (cwd: string, script: string, env: Readonly<Record<string, string>>) =>
  collectToolingProcess(
    ChildProcess.make('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      cwd,
      env,
      extendEnv: true,
    }),
  );
const runReuse = (cwd: string, args: readonly string[]) =>
  collectToolingProcess(ChildProcess.make('bash', [REUSE, ...args], { cwd, extendEnv: true }));

/** A working copy (app/ with the reuse script) and this commit's identity table: the Shell, `crm` and `tax`. */
const DIGESTS_FILE = 'digests.tsv';
const BUILD_APP = 'scripts/zerops/build-app.sh';

const fixture = Effect.gen(function* makeFixture() {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'reuse-shard-units-' });
  const app = path.join(root, 'app');
  yield* fs.makeDirectory(path.join(app, 'scripts/zerops'), { recursive: true });
  yield* fs.copyFile(path.join(APP, REUSE), path.join(app, REUSE));
  const identities = path.join(root, 'identities');
  yield* fs.makeDirectory(identities);
  yield* fs.writeFileString(
    path.join(identities, DIGESTS_FILE),
    `shell-super-app\t${OTHER}\tf\tv\ncrm\t${DIGEST}\tf\tv\ntax\t${DIGEST}\tf\tv\n`,
  );
  return { app, archive: path.join(root, UNITS_ARCHIVE), identities, root };
});

const archiveEntries = (archive: string) =>
  Effect.gen(function* listArchive() {
    const listed = yield* collectToolingProcess(ChildProcess.make('tar', ['--list', '--zstd', '--file', archive]));
    expect(listed.status, listed.stderr).toBe(0);
    return listed.stdout
      .split('\n')
      .map((line) => line.replace(/\/$/u, ''))
      .filter((line) => line !== '')
      .toSorted();
  });

/** PATH stubs: `mise exec -- …` runs the command, `node` answers build-shard-units.mts with a fixed deal. */
const stubs = (root: string) =>
  Effect.gen(function* writeStubs() {
    const fs = yield* FileSystem.FileSystem;
    const bin = path.join(root, 'bin');
    yield* fs.makeDirectory(bin);
    yield* fs.writeFileString(
      path.join(bin, 'mise'),
      '#!/usr/bin/env bash\n[ "$1" = exec ] && shift\n[ "$1" = -- ] && shift\nexec "$@"\n',
    );
    yield* fs.writeFileString(
      path.join(bin, 'node'),
      '#!/usr/bin/env bash\ncase "$2" in 0) echo shell-super-app ;; 2) echo crm tax ;; *) echo "unit-$2" ;; esac\n',
    );
    yield* fs.chmod(path.join(bin, 'mise'), 0o700);
    yield* fs.chmod(path.join(bin, 'node'), 0o700);
    return bin;
  });

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    "runs the gates' STABLE unit build step: it builds the shard's units and packs them with the shared step",
    () =>
      Effect.gen(function* buildStep() {
        const fs = yield* FileSystem.FileSystem;
        const script = yield* stepRun((yield* gates)['stage-units'], BUILD_STEP);
        const { app, archive, root } = yield* fixture;
        const bin = yield* stubs(root);
        const searchPath = `${bin}:${yield* Config.String('PATH')}`;
        yield* fs.writeFileString(
          path.join(app, BUILD_APP),
          [
            'for unit in "$@"; do',
            '  mkdir -p "verticals/$unit/dist"',
            '  echo built >"verticals/$unit/dist/zerops-entry.mjs"',
            '  echo "{}" >"verticals/$unit/dist/index.js.map"',
            'done',
            '',
          ].join('\n'),
        );
        const result = yield* runStep(app, script, { PATH: searchPath, RUNNER_TEMP: root, SHARD: '2', SHARDS: '5' });
        expect(result.status, result.stderr).toBe(0);
        const entries = yield* archiveEntries(archive);
        expect(entries).toContain('verticals/crm/dist/zerops-entry.mjs');
        expect(entries).toContain('verticals/tax/dist/zerops-entry.mjs');
        // Source maps never ship.
        expect(entries.some((entry) => entry.endsWith('.map'))).toBe(false);
        // A failing build fails the shard, so a proof never carries a partial set.
        yield* fs.writeFileString(path.join(app, BUILD_APP), 'exit 4\n');
        expect(
          (yield* runStep(app, script, { PATH: searchPath, RUNNER_TEMP: root, SHARD: '2', SHARDS: '5' })).status,
        ).toBe(4);
      }),
  );

  suite.effect(
    "runs the release's identity step: the digest table from build-app.sh, and a failure fails the release",
    () =>
      Effect.gen(function* identityStep() {
        const fs = yield* FileSystem.FileSystem;
        const script = yield* stepRun((yield* release).jobs.deliver, IDENTITY_STEP);
        const { app, root } = yield* fixture;
        const bin = yield* stubs(root);
        const searchPath = `${bin}:${yield* Config.String('PATH')}`;
        yield* fs.writeFileString(
          path.join(app, BUILD_APP),
          `[ "$1" = --digests-only ] && printf 'crm\\t${DIGEST}\\tf\\tv\\n' >"$2"\n`,
        );
        const result = yield* runStep(app, script, { PATH: searchPath, RUNNER_TEMP: path.join(root, 'temp') });
        expect(result.status, result.stderr).toBe(0);
        expect(yield* fs.readFileString(path.join(root, 'temp/zerops-unit-identities', DIGESTS_FILE))).toBe(
          `crm\t${DIGEST}\tf\tv\n`,
        );
        yield* fs.writeFileString(path.join(app, BUILD_APP), 'exit 4\n');
        expect((yield* runStep(app, script, { PATH: searchPath, RUNNER_TEMP: path.join(root, 'temp2') })).status).toBe(
          4,
        );
      }),
  );
});

it.layer(NodeServices.layer)((suite) => {
  // The release takes the units of exactly the run that proved its commit; both sides declare one build environment,
  // so a unit's identity there is its identity here. Only a releasable proof builds them, and the gates require them.
  suite.effect("builds the proving run's STABLE units in the environment the release computes", () =>
    Effect.gen(function* wiring() {
      const { env: releaseEnv, jobs } = yield* release;
      const { deliver } = jobs;
      const { 'stage-runtime': runtime, 'stage-units': stageUnits } = yield* gates;
      const identity = deliver.steps.find((candidate) => candidate.name === IDENTITY_STEP);
      const native = runtime.steps.find((candidate) => candidate.name === NATIVE_STEP);
      expect(native?.env).toEqual(stageUnits.env);
      for (const name of [
        'ONTOS_PUBLIC_ORIGIN',
        'ONTOS_SHOP_STOREFRONT_ORIGIN',
        'ONTOS_STOREFRONT_ORIGIN',
        'ULTRAMODERN_DEPLOYMENT_ENVIRONMENT',
      ]) {
        expect(identity?.env?.[name], name).toBe(stageUnits.env?.[name]);
      }
      expect(releaseEnv['ONTOS_INTERNAL_SYMMY_INGRESS']).toBe(stageUnits.env?.['ONTOS_INTERNAL_SYMMY_INGRESS']);
    }),
  );
  suite.effect('requires both STABLE runtime proofs and publishes only the native outputs from Alpine', () =>
    Effect.gen(function* runtimeWiring() {
      const { 'stage-runtime': runtime, 'stage-units': stageUnits } = yield* gates;
      expect(runtime.strategy.matrix.runtime.toSorted()).toEqual(['alpine', 'host']);
      const native = runtime.steps.find((step) => step.name === NATIVE_STEP);
      expect(native?.if).toBe("matrix.runtime == 'alpine'");
      for (const name of [
        'Import every packaged entry without excluded dependencies',
        'Render Sales customers and Symmy imports from the STABLE bundles',
      ]) {
        expect(runtime.steps.find((step) => step.name === name)?.if, name).toBe("matrix.runtime == 'host'");
      }
      for (const upload of ['Upload the proven Alpine release', 'Upload the proven Alpine dependency store']) {
        expect(runtime.steps.find((step) => step.name === upload)?.if, upload).toBe(native?.if);
      }
      // Both layers come from the runtime proof of the same shards.
      const download = runtime.steps.find((candidate) => candidate.name === DOWNLOAD_STEP);
      expect(runtime.needs).toContain('stage-units');
      expect(download?.if).toBeUndefined();
      expect(runtime.steps.find((step) => step.name === 'Upload the proven Alpine release')?.with?.['name']).toBe(
        'zerops-native',
      );
      expect(
        runtime.steps.find((step) => step.name === 'Upload the proven Alpine dependency store')?.with?.['name'],
      ).toBe('zerops-dependencies');
      const upload = stageUnits.steps.find((candidate) => candidate.name === "Upload the shard's STABLE unit builds");
      expect(
        path.matchesGlob(
          String(upload?.with?.['name']).replace(/\$\{\{[^}]*\}\}/u, '3'),
          String(download?.with?.['pattern']),
        ),
      ).toBe(true);
    }),
  );
});

const SHELL = 'shell-super-app';
const TAKE_UNITS = 'take-units';
interface EarlierScenario {
  readonly missing: readonly string[];
  readonly name: string;
  readonly shards: readonly (readonly string[])[];
  readonly units: Readonly<Record<string, string>>;
}

/** A proven run's unit artifacts: one archive per shard, as `pack` writes them, under <dir>/zerops-units-<n>/. */
const earlierArchives = (units: Readonly<Record<string, string>>, shards: readonly (readonly string[])[]) =>
  Effect.gen(function* makeEarlier() {
    const fs = yield* FileSystem.FileSystem;
    const { app, identities, root } = yield* fixture;
    const archives = path.join(root, 'earlier');
    for (const [unit, digest] of Object.entries(units)) {
      const dist = path.join(app, unit === SHELL ? `apps/${SHELL}` : `verticals/${unit}`, 'dist');
      yield* fs.makeDirectory(dist, { recursive: true });
      yield* fs.writeFileString(path.join(dist, 'zerops-entry.mjs'), 'export {};\n');
      yield* fs.writeFileString(path.join(dist, '.zerops-build-digest'), `${digest}\n`);
    }
    for (const [shard, members] of shards.entries()) {
      const directory = path.join(archives, `zerops-units-${String(shard)}`);
      yield* fs.makeDirectory(directory, { recursive: true });
      const packed = yield* runReuse(app, ['pack', path.join(directory, UNITS_ARCHIVE), ...members]);
      expect(packed.status, packed.stderr).toBe(0);
    }
    return { app, archives, identities, root };
  });

const EARLIER_SCENARIOS: readonly EarlierScenario[] = [
  {
    missing: [],
    name: 'every unit, once, with this commit identity',
    shards: [[SHELL], ['crm', 'tax']],
    units: { crm: DIGEST, [SHELL]: OTHER, tax: DIGEST },
  },
  {
    missing: ['tax'],
    name: 'a unit built for other inputs',
    shards: [[SHELL], ['crm', 'tax']],
    units: { crm: DIGEST, [SHELL]: OTHER, tax: OTHER },
  },
  {
    missing: ['tax'],
    name: 'a unit missing from every archive',
    shards: [[SHELL], ['crm']],
    units: { crm: DIGEST, [SHELL]: OTHER },
  },
  {
    missing: ['crm'],
    name: 'a unit in two archives',
    shards: [
      [SHELL, 'crm'],
      ['crm', 'tax'],
    ],
    units: { crm: DIGEST, [SHELL]: OTHER, tax: DIGEST },
  },
];

/** Runs take-units over the earlier archives; returns the units laid out and the units written as missing. */
const takeUnits = (app: string, identities: string, archives: string) =>
  Effect.gen(function* runTakeUnits() {
    const fs = yield* FileSystem.FileSystem;
    const out = yield* fs.makeTempDirectoryScoped({ prefix: 'take-units-' });
    const dists = path.join(out, 'dists');
    const missingFile = path.join(out, 'missing.txt');
    const result = yield* runReuse(app, [TAKE_UNITS, identities, archives, dists, missingFile]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const taken = [];
    for (const unit of [SHELL, 'crm', 'tax']) {
      const dir = unit === SHELL ? `apps/${SHELL}` : `verticals/${unit}`;
      if (yield* fs.exists(path.join(dists, dir, 'dist/zerops-entry.mjs'))) {
        taken.push(unit);
      }
    }
    const missing = (yield* fs.readFileString(missingFile)).split('\n').filter((line) => line.length > 0);
    return { missing, result, taken };
  });

for (const scenario of EARLIER_SCENARIOS) {
  it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
    suite.effect(`lends earlier unit builds unit by unit for ${scenario.name}`, () =>
      Effect.gen(function* takeEarlier() {
        const { app, archives, identities } = yield* earlierArchives(scenario.units, scenario.shards);
        const { missing, taken } = yield* takeUnits(app, identities, archives);
        expect(missing).toEqual(scenario.missing);
        expect(taken.toSorted()).toEqual(
          [SHELL, 'crm', 'tax'].filter((unit) => !scenario.missing.includes(unit)).toSorted(),
        );
      }),
    );
  });
}

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect('lends units from the packed archive an earlier delivery pushed, which has no directory entries', () =>
    Effect.gen(function* takePushed() {
      const fs = yield* FileSystem.FileSystem;
      const { app, archives, identities, root } = yield* earlierArchives(
        { crm: DIGEST, [SHELL]: OTHER, tax: DIGEST },
        [],
      );
      const pushed = path.join(archives, 'zerops-units-0');
      yield* fs.makeDirectory(pushed, { recursive: true });
      const dists = path.join(root, 'laid-out');
      for (const dir of [`apps/${SHELL}/dist`, 'verticals/crm/dist']) {
        yield* fs.makeDirectory(path.dirname(path.join(dists, dir)), { recursive: true });
        yield* fs.copy(path.join(app, dir), path.join(dists, dir));
      }
      const packed = yield* collectToolingProcess(
        ChildProcess.make('sh', [
          path.join(APP, 'scripts/zerops/pack-prebuilt-units.sh'),
          dists,
          path.join(pushed, UNITS_ARCHIVE),
        ]),
      );
      expect(packed.status, packed.stderr).toBe(0);
      const { missing, taken } = yield* takeUnits(app, identities, archives);
      expect(missing).toEqual(['tax']);
      expect(taken.toSorted()).toEqual(['crm', SHELL]);
    }),
  );

  suite.effect('lends nothing when there are no earlier archives or one is unreadable', () =>
    Effect.gen(function* noEarlier() {
      const fs = yield* FileSystem.FileSystem;
      const { app, identities, root } = yield* fixture;
      const empty = path.join(root, 'none');
      expect((yield* takeUnits(app, identities, empty)).missing).toEqual([SHELL, 'crm', 'tax']);
      yield* fs.makeDirectory(path.join(empty, 'zerops-units-0'), { recursive: true });
      yield* fs.writeFileString(path.join(empty, 'zerops-units-0/units.tar.zst'), 'not an archive');
      const unreadable = yield* takeUnits(app, identities, empty);
      expect(unreadable.missing).toEqual([SHELL, 'crm', 'tax']);
      expect(unreadable.result.stdout).toContain('is unreadable');
    }),
  );

  suite.effect(
    'writes the identity table of a real build and builds nothing (build-app.sh --digests-only)',
    () =>
      Effect.gen(function* realDigests() {
        const fs = yield* FileSystem.FileSystem;
        const temp = yield* fs.makeTempDirectoryScoped({ prefix: 'unit-digests-' });
        const table = path.join(temp, DIGESTS_FILE);
        const result = yield* collectToolingProcess(
          ChildProcess.make('sh', [BUILD_APP, '--digests-only', table], {
            cwd: APP,
            env: {
              BUILD_LOG_DIR: path.join(temp, 'logs'),
              ONTOS_PUBLIC_ORIGIN: 'https://ontos-stage.web-revolution.cz',
              ONTOS_SHOP_STOREFRONT_ORIGIN: 'https://ontos-stage-shop.web-revolution.cz',
              ONTOS_STOREFRONT_ORIGIN: 'https://ontos-stage-akros.web-revolution.cz',
              UNIT_CACHE_DIR: path.join(temp, 'cache'),
            },
            extendEnv: true,
          }),
        );
        expect(result.status, result.stderr).toBe(0);
        const rows = (yield* fs.readFileString(table)).trim().split('\n');
        expect(rows.map((row) => row.split('\t')[0])).toContain('shell-super-app');
        expect(rows.every((row) => /^[a-z-]+\t[a-f0-9]{64}\t/u.test(row))).toBe(true);
        expect(result.stdout).toContain(`wrote the identities of ${String(rows.length)} units to ${table}`);
        expect(result.stdout).not.toMatch(/\bbuilt\b|kept /u);
      }),
    120_000,
  );
});
