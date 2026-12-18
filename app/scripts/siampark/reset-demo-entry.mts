#!/usr/bin/env node
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Console, Effect, Exit, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import {
  DemoResetConfigurationError,
  resetChildEnvironment,
  resetEnvironment,
  validateResetEnvironment,
} from './reset-configuration.mts';
import type { DemoResetChildEnvironment } from './reset-configuration.mts';

const workspaceRoot = path.resolve(import.meta.dirname, '../..');
const ResetStepSchema = Schema.Literals(['migrate', 'scope', 'publish', 'reset', 'validate']);
type ResetStep = typeof ResetStepSchema.Type;
export const makeDemoResetCommand = (environment: DemoResetChildEnvironment, step: ResetStep) => {
  const options = {
    cwd: workspaceRoot,
    env: { ...environment, MISE_ARGV0: '' },
    extendEnv: true,
    stderr: 'inherit',
    stdin: 'ignore',
    stdout: 'inherit',
  } satisfies ChildProcess.CommandOptions;
  if (step === 'migrate') {
    return ChildProcess.make('pnpm', ['db:migrate'], options);
  }
  if (step === 'scope') {
    return ChildProcess.make(
      process.execPath,
      [path.join(workspaceRoot, 'scripts/siampark/bootstrap-demo-access-scope.mts')],
      options,
    );
  }
  if (step === 'publish') {
    // The local stack serves this build, so its access catalog is published (#2249) and untouched full-access roles
    // follow it before the reset writes Roles against it.
    return ChildProcess.make(
      process.execPath,
      [
        path.join(workspaceRoot, 'scripts/authorization-catalog-publish.mts'),
        '--keep-superseded',
        '--application-live',
      ],
      options,
    );
  }
  return ChildProcess.make(
    process.execPath,
    [path.join(workspaceRoot, 'scripts/siampark/reset-demo.mts'), ...(step === 'validate' ? ['--validate-only'] : [])],
    options,
  );
};
export const executeDemoReset = Effect.fn('NajemparkDemo.executeGuardedReset')(function* executeGuardedReset(
  environment: DemoResetChildEnvironment,
  validateOnly: boolean,
  execute: (step: ResetStep) => Effect.Effect<void, DemoResetConfigurationError>,
) {
  yield* validateResetEnvironment(environment);
  if (validateOnly) {
    return yield* execute('validate');
  }
  yield* execute('migrate');
  // A demo tenant older than Authorization v2 has no access scope yet; publication refuses a tenant without one.
  yield* execute('scope');
  yield* execute('publish');
  return yield* execute('reset');
});

const main = Effect.fn('NajemparkDemo.resetEntrypoint')(function* resetEntrypoint(validateOnly: boolean) {
  const file = yield* ConfigProvider.fromDotEnv({ path: path.join(workspaceRoot, '.env') });
  const configuration = yield* resetEnvironment
    .parse(ConfigProvider.orElse(ConfigProvider.fromEnv(), file))
    .pipe(
      Effect.mapError(
        () => new DemoResetConfigurationError({ reason: 'Required reset configuration is missing or invalid' }),
      ),
    );
  const environment = resetChildEnvironment(configuration);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* executeDemoReset(environment, validateOnly, (step) =>
    spawner.exitCode(makeDemoResetCommand(environment, step)).pipe(
      Effect.mapError(
        () => new DemoResetConfigurationError({ reason: `The validated ${step} subprocess could not start` }),
      ),
      Effect.flatMap((code) =>
        code === ChildProcessSpawner.ExitCode(0)
          ? Effect.void
          : new DemoResetConfigurationError({ reason: `The validated ${step} subprocess failed` }),
      ),
    ),
  );
});

const command = Command.make(
  'siampark-demo-reset',
  { validateOnly: Flag.Boolean('validate-only').pipe(Flag.withDefault(false)) },
  ({ validateOnly }) =>
    main(validateOnly).pipe(
      Effect.scoped,
      Effect.tapError((failure) =>
        Console.error(
          `Nájempark reset failed (${failure._tag}): ${Schema.is(DemoResetConfigurationError)(failure) ? failure.reason : 'Configuration could not be loaded'}; no configuration values are logged.`,
        ),
      ),
    ),
);

if (import.meta.main) {
  const runtimeLive = Layer.effectDiscard(Command.run(command, { version: '1.0.0' })).pipe(
    Layer.provide(NodeServices.layer),
  );
  const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(runtimeLive)));
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
