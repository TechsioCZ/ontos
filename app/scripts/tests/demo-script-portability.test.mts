import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path, Stream } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { expect, it } from 'effect-rstest';

const app = new URL('../../', import.meta.url);
const demoScripts = 'scripts/demo';

it.live('cold startup retains Commerce, validates before Docker, and inherits the Docker context and TMPDIR', () =>
  Effect.gen(function* startWithoutMachineConfiguration() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-demo-portability-' });
    const bin = path.join(root, 'bin');
    for (const dir of [demoScripts, 'topology', 'bin', 'tmp']) {
      yield* fs.makeDirectory(path.join(root, dir), { recursive: true });
    }
    for (const file of ['scripts/demo/up.sh', '.env.example', 'topology/reference-topology.json']) {
      yield* fs.copyFile(yield* path.fromFileUrl(new URL(file, app)), path.join(root, file));
    }
    yield* fs.writeFileString(
      path.join(bin, 'mise'),
      `#!/bin/bash
if [[ "$1 $2 $3" == 'exec -- node' ]]; then shift 3; exec '${process.execPath}' "$@"; fi
if [[ "$*" == 'exec -- pnpm demo:reset --validate-only' ]]; then exit "$PREFLIGHT_STATUS"; fi
`,
      { mode: 0o700 },
    );
    yield* fs.writeFileString(
      path.join(bin, 'docker'),
      `#!/bin/bash
printf '%s\n' "$*" "$DOCKER_CONTEXT" "$TMPDIR" > docker-called
exit 1
`,
      { mode: 0o700 },
    );
    const tmp = path.join(root, 'tmp');
    const dockerTrace = path.join(root, 'docker-called');
    const up = (status: string) =>
      ChildProcess.make('/bin/bash', [path.join(root, demoScripts, 'up.sh')], {
        cwd: root,
        env: {
          DEMO_RESET: '0',
          DOCKER_CONTEXT: 'local-engine',
          PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
          PREFLIGHT_STATUS: status,
          TMPDIR: tmp,
        },
        extendEnv: false,
        stderr: 'pipe',
        stdout: 'pipe',
      });
    const run = (status: string) =>
      Effect.scoped(
        Effect.gen(function* runUp() {
          const process = yield* spawner.spawn(up(status));
          return yield* Effect.all(
            [
              process.exitCode,
              process.stdout.pipe(Stream.runDrain),
              process.stderr.pipe(Stream.decodeText, Stream.mkString),
            ],
            { concurrency: 'unbounded' },
          );
        }),
      );
    const [rejected, , error] = yield* run('23');
    expect(rejected).toBe(1);
    expect(error).toContain('demo-reset-validate failed');
    expect(yield* fs.exists(dockerTrace)).toBe(false);
    const environment = yield* fs.readFileString(path.join(root, '.env'));
    expect(environment).toMatch(/^ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=development$/mu);
    expect(environment).toMatch(/^POSTGRES_DB=siampark_demo$/mu);
    expect(environment).toMatch(/^DATABASE_URL=postgresql:\/\/ontos_runtime:[^@]+@localhost:5433\/siampark_demo$/mu);
    expect(environment).toMatch(/^BETTER_AUTH_SECRET=[0-9a-f]{48}$/mu);
    expect(yield* fs.readFileString(path.join(root, '.scratch/demo-verticals'))).toContain('commerce-customer-context');
    const [stoppedAtDocker] = yield* run('0');
    expect(stoppedAtDocker).toBe(1);
    expect(yield* fs.readFileString(dockerTrace)).toBe(
      `compose -f docker-compose.yml -f scripts/demo/compose.demo.yml up -d --wait\nlocal-engine\n${tmp}\n`,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
