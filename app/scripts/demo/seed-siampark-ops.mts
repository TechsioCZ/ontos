#!/usr/bin/env node
/**
 * `pnpm demo:seed:facility-operations`: (re)seeds every Facility operations agenda (facility.operations) for Nájempark 0021.
 * Runs verticals/facility-operations/scripts/reset-demo.mts with the validated local environment. Local only.
 */
import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Console, Effect, Exit, Path, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import type { DemoResetChildEnvironment } from '../siampark/reset-configuration.mts';
import { resetChildEnvironment, resetEnvironment, validateResetEnvironment } from '../siampark/reset-configuration.mts';

class SeedError extends Schema.TaggedError<SeedError>()('SeedError', { reason: Schema.String }) {}

const OWNER_SCRIPT = 'verticals/facility-operations/scripts/reset-demo.mts';

export const seedFacilityOperations = Effect.fn('Nájempark.seedFacilityOperations')(function* seedFacilityOperations(
  childEnvironment: DemoResetChildEnvironment,
  options: { readonly missingOnly: boolean; readonly salesDemo: boolean; readonly validateOnly: boolean },
) {
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL('../..', import.meta.url));
  yield* validateResetEnvironment(childEnvironment);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const args = [path.join(root, OWNER_SCRIPT)];
  if (options.salesDemo) {
    args.push('--sales-demo');
  }
  if (options.validateOnly) {
    args.push('--validate-only');
  }
  if (options.missingOnly) {
    args.push('--missing-only');
  }
  const env = { ...childEnvironment, DEMO_RESET_PROFILE: 'sales', MISE_ARGV0: '' };
  const code = yield* spawner.exitCode(
    ChildProcess.make(process.execPath, args, {
      cwd: root,
      env: options.missingOnly ? { ...env, FACILITY_OPERATIONS_SEED_ONLY: '' } : env,
      stderr: 'inherit',
      stdin: 'ignore',
      stdout: 'inherit',
    }),
  );
  if (code !== ChildProcessSpawner.ExitCode(0)) {
    return yield* new SeedError({ reason: `Seed failed: ${OWNER_SCRIPT}` });
  }
  return yield* Effect.void;
});

const command = Command.make(
  'seed-siampark-ops',
  {
    salesDemo: Flag.Boolean('sales-demo').pipe(Flag.withDefault(true)),
    validateOnly: Flag.Boolean('validate-only').pipe(Flag.withDefault(false)),
  },
  ({ salesDemo, validateOnly }) =>
    Effect.gen(function* seedFromEnvironment() {
      const path = yield* Path.Path;
      const root = yield* path.fromFileUrl(new URL('../..', import.meta.url));
      const fileProvider = yield* ConfigProvider.fromDotEnv({ path: path.join(root, '.env') });
      const provider = ConfigProvider.orElse(ConfigProvider.fromEnv(), fileProvider);
      const environment = resetChildEnvironment(yield* resetEnvironment.parse(provider));
      yield* seedFacilityOperations(environment, { missingOnly: false, salesDemo, validateOnly });
    }),
);
if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    Command.run(command, { version: '1.0.0' }).pipe(
      Effect.tapError((failure) => Console.error(`facility-operations seed failed (${failure._tag}).`)),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
