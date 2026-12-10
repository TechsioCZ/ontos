import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { ConfigProvider, Effect } from 'effect';
import { Command } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import {
  N1StorefrontEnvPath,
  readN1SourceRevision,
  readN1StorefrontEnvironment,
  StackStartupError,
} from './local-stack-config.mts';

const program = Effect.gen(function* startN1Storefront() {
  const app = process.cwd();
  const file = yield* N1StorefrontEnvPath.parse(ConfigProvider.fromEnv());
  const storefront = yield* readN1StorefrontEnvironment(app, file);
  const revision = yield* readN1SourceRevision(app);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      process.execPath,
      [
        'n1-storefront/node_modules/next/dist/bin/next',
        'dev',
        'n1-storefront',
        '--webpack',
        '--hostname',
        '127.0.0.1',
        '--port',
        '3071',
      ],
      {
        cwd: app,
        env: { ...storefront, GITHUB_SHA: revision, NEXT_TELEMETRY_DISABLED: '1', PORT: '3071' },
        extendEnv: true,
        stderr: 'inherit',
        stdin: 'inherit',
        stdout: 'inherit',
      },
    ),
  );
  const code = yield* child.exitCode;
  if (code !== 0) {
    return yield* new StackStartupError({ message: `N1 frontend exited with ${code}` });
  }
  return yield* Effect.void;
});

const command = Command.make('n1-local-storefront', {}, () => program);

if (import.meta.main) {
  NodeRuntime.runMain(
    Command.run(command, { version: '1.0.0' }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
}
