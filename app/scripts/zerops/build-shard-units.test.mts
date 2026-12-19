import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

import {
  BUILD_LANES,
  buildShardUnits,
  MODULE_BUILD_SECONDS,
  moduleSeconds,
  readReleaseModules,
  SHELL_SHARD,
} from './build-shard-units.mts';
import { SHELL_ID } from './hosted-units.mts';

const StepSchema = Schema.Struct({
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(Schema.String),
  with: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
/** The gates workflow's STABLE unit builds, which a releasable proof runs and the STABLE release takes. */
const BuildWorkflowSchema = Schema.Struct({
  jobs: Schema.Struct({
    'ci-plan': Schema.Struct({ steps: Schema.Array(StepSchema) }),
    'stage-units': Schema.Struct({
      env: Schema.Struct({ SHARDS: Schema.Number }),
      steps: Schema.Array(StepSchema),
      strategy: Schema.Struct({ matrix: Schema.Struct({ shard: Schema.String }) }),
    }),
  }),
});

const MATRIX_SHARD = `\${{ matrix.shard }}`;

const readBuildJob = Effect.gen(function* readBuildJob() {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.readFileString(
    path.resolve(import.meta.dirname, '../../../.github/workflows/ultramodern-workspace-gates.yml'),
  );
  const { jobs } = yield* Schema.decodeUnknownEffect(BuildWorkflowSchema)(parse(source));
  const selection = jobs['ci-plan'].steps.find(({ id }) => id === 'stage-units')?.run ?? '';
  const shards = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Number)))(
    /shards='(?<list>\[[^']*\])'/u.exec(selection)?.groups?.['list'] ?? '',
  );
  return { job: jobs['stage-units'], shards };
});

it.effect('builds the Shell alone and every released module in exactly one other shard', () =>
  Effect.gen(function* shellAlone() {
    const modules = yield* readReleaseModules;
    const { job, shards: planned } = yield* readBuildJob;
    const shards = job.env.SHARDS;
    const dealt = buildShardUnits(modules, shards);
    // The plan lists exactly the shards SHARDS deals.
    expect(job.strategy.matrix.shard).toBe(`\${{ fromJSON(needs.ci-plan.outputs.stageUnits) }}`);
    expect(planned).toEqual(Array.from({ length: shards }, (_, shard) => shard));
    expect(dealt[SHELL_SHARD]).toEqual([SHELL_ID]);
    const built = dealt.flat().filter((unit) => unit !== SHELL_ID);
    expect(built.toSorted()).toEqual([...modules].toSorted());
  }).pipe(Effect.provide(NodeServices.layer)),
);

const NEW_MODULE = 'new-module';
const isMeasured = (unit: string) => MODULE_BUILD_SECONDS.has(unit);
const shardSeconds = (units: readonly string[]) => units.reduce((total, unit) => total + moduleSeconds(unit), 0);

it.effect('balances the module shards by measured build seconds, not by count', () =>
  Effect.gen(function* balancedShards() {
    const modules = yield* readReleaseModules;
    const shards = (yield* readBuildJob).job.env.SHARDS;
    const loads = buildShardUnits(modules, shards).slice(1).map(shardSeconds);
    const longest = Math.max(...modules.map(moduleSeconds));
    // Longest-first dealing ends every shard within one module's build of the others.
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(longest);
    // The gates' stage-units start with the plan and must end well before the slowest owner row (about +1100 s):
    // with two lanes a shard and real builds up to 1.6x the table, the slowest lane stays under 300 s.
    expect(Math.max(...loads) / BUILD_LANES).toBeLessThan(300);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('keeps measured release units stable on insertion and all units stable on append', () =>
  Effect.gen(function* stableShards() {
    const modules = yield* readReleaseModules;
    const shards = (yield* readBuildJob).job.env.SHARDS;
    for (const measured of MODULE_BUILD_SECONDS.keys()) {
      expect(modules, measured).toContain(measured);
    }
    const before = buildShardUnits(modules, shards);
    // Unmeasured modules are dealt in intent order, after all measured modules.
    const inserted = buildShardUnits([NEW_MODULE, ...modules], shards);
    const appended = buildShardUnits([...modules, NEW_MODULE], shards);
    for (const [shard, units] of before.entries()) {
      expect(inserted[shard]?.filter(isMeasured)).toEqual(units.filter(isMeasured));
      expect(appended[shard]?.filter((unit) => unit !== NEW_MODULE)).toEqual(units);
    }
    const expected = [SHELL_ID, ...modules, NEW_MODULE].toSorted();
    expect(inserted.flat().toSorted()).toEqual(expected);
    expect(appended.flat().toSorted()).toEqual(expected);
    expect(buildShardUnits(modules, shards)).toEqual(before);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('builds and uploads each shard under its own shard number, without a cache', () =>
  Effect.gen(function* shardWiring() {
    const { job } = yield* readBuildJob;
    const step = (name: string) => job.steps.find((candidate) => candidate.name === name);
    const build = step("Build the shard's STABLE units");
    expect(build?.env?.['SHARD']).toBe(MATRIX_SHARD);
    expect(build?.run).toContain('scripts/zerops/build-shard-units.mts "$SHARD" "$SHARDS"');
    expect(build?.run).not.toContain('node -e');
    // Built once per proven commit: no Actions cache, which never kept them (10 GiB repository limit).
    expect(job.steps.some(({ name }) => name?.includes('Restore') === true || name?.includes('Save') === true)).toBe(
      false,
    );
    // The release downloads every shard's archive by this name (zerops-stage.yml, pattern zerops-units-*).
    expect(step("Upload the shard's STABLE unit builds")?.with?.['name']).toBe(`zerops-units-${MATRIX_SHARD}`);
  }).pipe(Effect.provide(NodeServices.layer)),
);
