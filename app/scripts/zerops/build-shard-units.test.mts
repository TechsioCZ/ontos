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

const readBuildJob = Effect.gen(function* readBuildJob() {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.readFileString(
    path.resolve(import.meta.dirname, '../../../.github/workflows/ultramodern-workspace-gates.yml'),
  );
  const { jobs } = yield* Schema.decodeUnknownEffect(BuildWorkflowSchema)(parse(source));
  const selection = jobs['ci-plan'].steps.find(({ id }) => id === 'stage-units')?.run ?? '';
  const shards = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Number)))(
    /shards='(?<list>\[[^']*\])'/u.exec(selection)?.groups?.['list'] ?? '',
  );
  return { job: jobs['stage-units'], shards };
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('builds the Shell alone and every released module in exactly one other shard', () =>
    Effect.gen(function* shellAlone() {
      const modules = yield* readReleaseModules;
      const { job, shards: planned } = yield* readBuildJob;
      const shards = job.env.SHARDS;
      const dealt = buildShardUnits(modules, shards);
      // The plan lists exactly the shards SHARDS deals.
      expect(planned).toEqual(Array.from({ length: shards }, (_, shard) => shard));
      expect(dealt[SHELL_SHARD]).toEqual([SHELL_ID]);
      for (const units of dealt) {
        expect(units.length).toBeGreaterThan(0);
      }
      const built = dealt.flat().filter((unit) => unit !== SHELL_ID);
      expect(built.toSorted()).toEqual([...modules].toSorted());
    }),
  );
});

it.effect('starts one long build on each module runner before filling second lanes', () =>
  Effect.sync(() => {
    const modules = ['catalog', 'commerce-customer-context', 'party-registry', 'privacy'];
    const runners = buildShardUnits(modules, 3).slice(1);
    expect(runners.map((units) => units[0])).toEqual(['commerce-customer-context', 'party-registry']);
    expect(runners.map((units) => units.length)).toEqual([2, 2]);
  }),
);

const NEW_MODULE = 'new-module';
const isMeasured = (unit: string) => MODULE_BUILD_SECONDS.has(unit);
const shardSeconds = (units: readonly string[]) => units.reduce((total, unit) => total + moduleSeconds(unit), 0);

// Replay the shard's actual xargs order: each next build starts on the first lane to finish.
const slowestLaneSeconds = (units: readonly string[]) => {
  const lanes = Array.from({ length: BUILD_LANES }, () => 0);
  for (const unit of units) {
    const firstFree = Math.min(...lanes);
    lanes[lanes.indexOf(firstFree)] = firstFree + moduleSeconds(unit);
  }
  return Math.max(...lanes);
};

it.layer(NodeServices.layer)((suite) => {
  suite.effect('balances the module shards by measured build seconds, not by count', () =>
    Effect.gen(function* balancedShards() {
      const modules = yield* readReleaseModules;
      const shards = (yield* readBuildJob).job.env.SHARDS;
      const runners = buildShardUnits(modules, shards).slice(1);
      const loads = runners.map(shardSeconds);
      const longest = Math.max(...modules.map(moduleSeconds));
      // Longest-first dealing ends every shard within one module's build of the others.
      expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(longest);
      // An average hides a long final build. Include new, unmeasured modules in the full lane budget.
      expect(Math.max(...runners.map(slowestLaneSeconds))).toBeLessThan(300);
      // The measured work alone should land within one short build of its best possible split.
      const measured = modules.filter(isMeasured);
      const ideal = Math.max(shardSeconds(measured) / (runners.length * BUILD_LANES), ...measured.map(moduleSeconds));
      const peak = Math.max(...runners.map((units) => slowestLaneSeconds(units.filter(isMeasured))));
      expect(peak - ideal).toBeLessThanOrEqual(Math.min(...measured.map(moduleSeconds)));
    }),
  );

  suite.effect('keeps measured release units stable on insertion and all units stable on append', () =>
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
    }),
  );
});
