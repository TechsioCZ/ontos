import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import turboPackage from 'turbo/package.json' with { type: 'json' };

import type { CiWorkspacePackage } from './ci-impact.mts';
import { readWorkspace } from './plan-ci-checks.mts';
import { runQualityCli } from './quality-cli-lifecycle.mts';
import { workspaceConsumerClosure } from './workspace-consumer-closure.mts';

class WorktreeTestError extends Schema.TaggedError<WorktreeTestError>()('WorktreeTestError', {
  message: Schema.String,
}) {}

// The workspace has cycles. Flatten each dependency closure into independent,
// commandless source tasks so Turbo hashes each package once without a task cycle.
const unitTasks = (workspace: readonly CiWorkspacePackage[]) => {
  const members = workspace.filter(({ directory }) => directory !== '.');
  const names = new Set(members.map(({ name }) => name));
  const unknown = members.filter(
    (entry) =>
      entry.uncertain === true ||
      entry.dependencies.some((name) => !names.has(name)) ||
      (entry.contractProducer !== undefined && !names.has(entry.contractProducer)),
  );
  const uncached = workspaceConsumerClosure(
    members,
    unknown.map(({ name }) => name),
  );
  // Invert the CI planner's consumer relation, including contract ownership.
  const consumers = members.map(({ name }) => ({ affected: workspaceConsumerClosure(members, [name]), name }));
  const tasks: Record<string, { cache: boolean; dependsOn: string[] }> = {};
  for (const { name } of members) {
    const cache = names.size === members.length && !uncached.has(name);
    const dependencies = consumers.flatMap((source) =>
      source.name !== name && source.affected.has(name) ? [`${source.name}#worktree-source`] : [],
    );
    tasks[`${name}#test:unit`] = { cache, dependsOn: cache ? dependencies.toSorted() : [] };
  }
  return tasks;
};

export const worktreeConfig = (workspace: readonly CiWorkspacePackage[], remote = false) => ({
  globalDependencies: [
    '*.json',
    '*.ts',
    '.gitignore',
    '.mise.toml',
    '.mise.worktree.toml',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'patches/**',
    'scripts/**',
    'topology/**',
  ],
  globalEnv: [
    'ONTOS_UNIT_RUNTIME',
    'PNPM_CONFIG_PACKAGE_IMPORT_METHOD',
    'NODE_ENV',
    'NODE_OPTIONS',
    'TZ',
    'LANG',
    'LC_ALL',
  ],
  globalPassThroughEnv: ['NODE_COMPILE_CACHE', 'NODE_COMPILE_CACHE_PORTABLE', 'ONTOS_RSTEST_CACHE'],
  remoteCache: { enabled: remote, signature: remote },
  tasks: { 'test:unit': { cache: false }, 'worktree-source': {}, ...unitTasks(workspace) },
});

const cli = Command.make(
  'worktree-unit',
  {
    dryRun: Flag.Boolean('dry-run').pipe(Flag.withDefault(false)),
    filter: Flag.String('filter').pipe(Flag.optional),
    remote: Flag.Boolean('remote').pipe(Flag.withDefault(false)),
  },
  ({ dryRun, filter, remote }) =>
    Effect.gen(function* runUnitTasks() {
      for (const name of ['CI', 'GITHUB_ACTIONS', 'ONTOS_RSTEST_JSON_REPORT', 'NODE_V8_COVERAGE']) {
        if (Option.isSome(yield* Config.option(Config.String(name)))) {
          return yield* new WorktreeTestError({ message: `Use uncached pnpm test:unit when ${name} is set` });
        }
      }
      if (remote) {
        const endpoint = yield* Config.String('TURBO_API').pipe(Config.withDefault(''));
        if (!endpoint.startsWith('https://')) {
          return yield* new WorktreeTestError({ message: 'Set TURBO_API to a trusted HTTPS cache endpoint' });
        }
        for (const name of ['TURBO_TEAM', 'TURBO_TOKEN', 'TURBO_REMOTE_CACHE_SIGNATURE_KEY']) {
          if (Option.isNone(yield* Config.option(Config.Redacted(name)))) {
            return yield* new WorktreeTestError({ message: `Missing remote cache setting ${name}` });
          }
        }
      }
      const workspace = yield* readWorkspace;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const app = yield* path.fromFileUrl(new URL('..', import.meta.url));
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-turbo-' });
      const config = path.join(temp, 'turbo.json');
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
        worktreeConfig(workspace, remote),
      );
      yield* fs.writeFileString(config, encoded);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const common = yield* spawner.string(
        ChildProcess.make('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: app }),
      );
      const args = [
        'run',
        'test:unit',
        remote ? '--cache=local:rw,remote:rw' : '--cache=local:rw',
        `--cache-dir=${path.join(common.trim(), 'ontos-turbo')}`,
        `--root-turbo-json=${config}`,
        '--no-update-notifier',
      ];
      if (Option.isSome(filter)) {
        args.push(`--filter=${filter.value}`);
      }
      if (dryRun) {
        args.push('--dry=json');
      }
      const code = yield* spawner.exitCode(
        ChildProcess.make(turboPackage.name, args, {
          cwd: app,
          env: { ONTOS_UNIT_RUNTIME: [process.platform, process.arch, process.version].join('-') },
          extendEnv: true,
          stderr: 'inherit',
          stdout: 'inherit',
        }),
      );
      if (code === ChildProcessSpawner.ExitCode(0)) {
        return yield* Effect.void;
      }
      return yield* new WorktreeTestError({ message: `Unit tests failed with exit code ${code}` });
    }),
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  runQualityCli(Command.run(cli, { version: '1.0.0' }));
}
