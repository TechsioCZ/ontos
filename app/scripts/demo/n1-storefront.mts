import path from 'node:path';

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

export const n1StorefrontCommand = (app: string, storefront: Readonly<Record<string, string>>, revision: string) =>
  ChildProcess.make(
    process.execPath,
    ['node_modules/next/dist/bin/next', 'dev', '--webpack', '--hostname', '127.0.0.1', '--port', '3071'],
    {
      cwd: path.join(app, 'n1-storefront'),
      env: {
        ...storefront,
        GITHUB_SHA: revision,
        NEXT_TELEMETRY_DISABLED: '1',
        ONTOS_STOREFRONT_API_URL: 'http://127.0.0.1:4134',
        PORT: '3071',
      },
      extendEnv: true,
      stderr: 'inherit',
      stdin: 'inherit',
      stdout: 'inherit',
    },
  );

const program = Effect.gen(function* startN1Storefront() {
  const app = process.cwd();
  const file = yield* N1StorefrontEnvPath.parse(ConfigProvider.fromEnv());
  const storefront = yield* readN1StorefrontEnvironment(app, file);
  const revision = yield* readN1SourceRevision(app);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(n1StorefrontCommand(app, storefront, revision));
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
