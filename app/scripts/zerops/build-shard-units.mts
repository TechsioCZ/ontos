#!/usr/bin/env node
/**
 * The units one STABLE unit build shard builds (the gates workflow's `stage-units` job), printed space-separated.
 *
 * The push waits for the slowest shard, and a shard ends with its slowest build lane rather than with its total: with
 * BUILD_LANES = 2, a shard whose lanes hold 160 s each ends in 160 s, one that holds 250 s and 70 s ends in 250 s.
 * So the modules of topology/application-release-intent.json are dealt lane by lane, by their measured build seconds
 * (MODULE_BUILD_SECONDS), longest first, each to the lane with the least work so far. A module that has no measurement
 * yet is dealt after every measured one, at UNMEASURED_MODULE_SECONDS, so adding an unmeasured module moves no
 * measured module (only unmeasured modules dealt after it can move). Adding, changing or removing a measurement, or
 * removing a measured module, can move modules between shards; the release takes every unit by identity, whichever
 * shard built it.
 *
 *   node scripts/zerops/build-shard-units.mts <shard> <shards>
 *   node scripts/zerops/build-shard-units.mts all <shards>      every shard, one `<shard>\t<units>` line each
 */
import path from 'node:path';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Data, Effect, FileSystem, Schema } from 'effect';
import { Argument, Command } from 'effect/cli';

import { ReleaseIntentSchema, SHELL_ID, workspaceRoot } from './hosted-units.mts';

/** The Shell builds alone: 106–200 s across the four full runs below. */
export const SHELL_SHARD = 0;

/** `BUILD_JOBS=2` in the build job: every shard builds two units at a time, so every shard has two build lanes. */
export const BUILD_LANES = 2;

/**
 * Build seconds for scheduling only. Full STABLE runs 52579681663, 52595741004, 52600088084 and 52603479842
 * each built every module. Divide each `built <unit> in Ns` time by that run's mean module time, then average
 * each module's ratios and scale back to the four-run mean (56.8 s) before rounding. This gives each run the
 * same weight even when its runners were slower. The Shell is not in the module pool.
 */
export const MODULE_BUILD_SECONDS = new Map([
  ['assortment', 63],
  ['availability', 27],
  ['catalog', 88],
  ['channel-publication', 34],
  ['commerce-cart', 38],
  ['commerce-customer-context', 98],
  ['commerce-market-catalog', 60],
  ['commerce-order', 50],
  ['commerce-search', 38],
  ['commerce-storefront-api', 41],
  ['communications', 31],
  ['content', 49],
  ['crm', 78],
  ['crm-activities', 54],
  ['delivery', 71],
  ['facility-operations', 76],
  ['finance-billing', 77],
  ['inventory', 65],
  ['legal-agreements', 62],
  ['merchandise', 83],
  ['party-registry', 95],
  ['payment', 27],
  ['payment-term-catalog', 36],
  ['price-group-catalog', 31],
  ['pricing', 59],
  ['privacy', 65],
  ['projects', 53],
  ['promotion', 35],
  ['property-leasing', 66],
  ['property-portfolio', 59],
  ['sales-insights', 58],
  ['sales-pipeline', 60],
  ['storefront-registry', 24],
  ['symmy-integration', 92],
  ['tagging', 52],
  ['tax', 35],
  ['work-tasks', 71],
  ['workforce', 59],
]);

/** A module without a measurement counts as the median measured module. */
export const UNMEASURED_MODULE_SECONDS = 59;

export class BuildShardError extends Data.TaggedError('BuildShardError')<{ readonly message: string }> {}

/** A module's build seconds for dealing. */
export const moduleSeconds = (module: string): number => MODULE_BUILD_SECONDS.get(module) ?? UNMEASURED_MODULE_SECONDS;

/**
 * Every shard's units; shard 0 holds only the Shell. Dealt longest first to the lightest build lane, so the longest
 * build of a shard also comes first in its list and build-app.sh's `xargs -P 2` starts the shard with the long ones.
 * Ties go to the module named first and the first lane on each shard before any second lane. The same release
 * intent always deals the same shards. Spreading the longest builds across shards avoids pairing the
 * two heaviest units on a runner and balances the work when new modules land. A shard left without a unit list
 * fails its build job rather than deploying a partial app.
 */
export const buildShardUnits = (modules: readonly string[], shards: number): readonly (readonly string[])[] => {
  const dealt = Array.from({ length: shards }, (_, shard): string[] => (shard === SHELL_SHARD ? [SHELL_ID] : []));
  const moduleShards = shards - 1;
  const lanes = Array.from({ length: moduleShards * BUILD_LANES }, () => 0);
  const measured = modules
    .filter((module) => MODULE_BUILD_SECONDS.has(module))
    .toSorted((left, right) => moduleSeconds(right) - moduleSeconds(left) || left.localeCompare(right));
  const unmeasured = modules.filter((module) => !MODULE_BUILD_SECONDS.has(module));
  for (const module of [...measured, ...unmeasured]) {
    let lightest = 0;
    for (let lane = 1; lane < lanes.length; lane += 1) {
      if ((lanes[lane] ?? 0) < (lanes[lightest] ?? 0)) {
        lightest = lane;
      }
    }
    dealt[1 + (lightest % moduleShards)]?.push(module);
    lanes[lightest] = (lanes[lightest] ?? 0) + moduleSeconds(module);
  }
  return dealt;
};

/** The release intent's modules, in file order. */
export const readReleaseModules = Effect.gen(function* readReleaseModules() {
  const fs = yield* FileSystem.FileSystem;
  const intent = yield* Schema.decodeEffect(ReleaseIntentSchema)(
    yield* fs.readFileString(path.join(workspaceRoot, 'topology/application-release-intent.json')),
  );
  return intent.modules.map(({ appId }): string => appId);
});

/** `all` prints every shard of the deal in one process (the planning job's shard table), a number prints one shard. */
const command = Command.make(
  'build-shard-units',
  { shard: Argument.String('shard'), shards: Argument.Int('shards') },
  ({ shard, shards }) =>
    Effect.gen(function* printShardUnits() {
      const index = shard === 'all' ? 0 : Number(shard);
      if (shards < 2 || !Number.isInteger(index) || index < 0 || index >= shards || !/^(?:all|\d+)$/u.test(shard)) {
        return yield* new BuildShardError({ message: `No shard ${shard} of ${String(shards)}` });
      }
      const dealt = buildShardUnits(yield* readReleaseModules, shards);
      if (shard === 'all') {
        return yield* Console.log(dealt.map((units, number) => `${String(number)}\t${units.join(' ')}`).join('\n'));
      }
      return yield* Console.log((dealt[index] ?? []).join(' '));
    }),
);

if (import.meta.main) {
  NodeRuntime.runMain(Command.run(command, { version: '1.0.0' }).pipe(Effect.provide(NodeServices.layer)), {
    disableErrorReporting: false,
  });
}
