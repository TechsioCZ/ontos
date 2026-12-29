import { parseEnv } from 'node:util';
import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path, Schema, Stream } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { expect, it } from 'effect-rstest';

import topology from '../../topology/reference-topology.json' with { type: 'json' };
import { ownerPlans } from '../demo/local-stack-config.mts';

const app = new URL('../../', import.meta.url);
const dockerContext = 'local-engine';
const commerce = 'commerce-customer-context';

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'cold startup retains Commerce, validates before Docker, and inherits the Docker context and TMPDIR',
    () =>
      Effect.gen(function* startWithoutMachineConfiguration() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-demo-portability-' });
        const bin = path.join(root, 'bin');
        for (const dir of ['topology', 'bin', 'tmp']) {
          yield* fs.makeDirectory(path.join(root, dir), { recursive: true });
        }
        for (const file of ['.env.example', 'topology/reference-topology.json']) {
          yield* fs.copyFile(yield* path.fromFileUrl(new URL(file, app)), path.join(root, file));
        }
        const { modules } = yield* ownerPlans(root, [commerce]);
        expect(modules).toEqual([
          {
            directory: `verticals/${commerce}`,
            id: commerce,
            manifest: '/.well-known/ontos-module-manifest.json',
            port: 4101,
          },
        ]);
        yield* fs.writeFileString(
          path.join(bin, 'pnpm'),
          `#!/bin/bash
if [[ "$*" == 'demo:reset --validate-only' && "$PREFLIGHT_STATUS" != 0 ]]; then
  echo 'Nájempark reset failed (DemoResetConfigurationError): DATABASE_URL must use loopback' >&2
  echo 'unrelated subprocess output' >&2
  exit "$PREFLIGHT_STATUS"
fi
`,
          { mode: 0o700 },
        );
        yield* fs.writeFileString(
          path.join(bin, 'docker'),
          `#!/bin/bash
printf '%s\n' "$@" "$DOCKER_CONTEXT" "$TMPDIR" > docker-called
if [[ "$*" == *' stop' ]]; then exit 0; fi
exit 1
`,
          { mode: 0o700 },
        );
        const tmp = path.join(root, 'tmp');
        const dockerTrace = path.join(root, 'docker-called');
        const launch = (args: readonly string[], status = '0') =>
          ChildProcess.make(process.execPath, [new URL('scripts/demo/local-stack.mts', app).pathname, ...args], {
            cwd: root,
            env: {
              DEMO_RESET: '0',
              DOCKER_CONTEXT: dockerContext,
              PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
              PREFLIGHT_STATUS: status,
              TMPDIR: tmp,
            },
            extendEnv: false,
            stderr: 'pipe',
            stdout: 'pipe',
          });
        const run = (args: readonly string[], status?: string) =>
          Effect.scoped(
            Effect.gen(function* runUp() {
              const process = yield* spawner.spawn(launch(args, status));
              return yield* Effect.all([process.exitCode, process.all.pipe(Stream.decodeText, Stream.mkString)], {
                concurrency: 'unbounded',
              });
            }),
          );
        const [rejected] = yield* run(['up'], '23');
        expect(rejected).toBe(1);

        expect(yield* fs.exists(dockerTrace)).toBe(false);
        const environment = parseEnv(yield* fs.readFileString(path.join(root, '.env')));
        expect(environment).toMatchObject({
          POSTGRES_DB: 'siampark_demo',
          ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'development',
        });
        const database = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(environment['DATABASE_URL']);
        expect([database.protocol, database.username, database.host, database.pathname]).toEqual([
          'postgresql:',
          'ontos_runtime',
          'localhost:5433',
          '/siampark_demo',
        ]);
        expect(database.password.length).toBeGreaterThan(0);
        expect(environment['BETTER_AUTH_SECRET']).toMatch(/^[0-9a-f]{48}$/u);
        const [stoppedAtDocker] = yield* run(['up']);
        expect(stoppedAtDocker).toBe(1);
        const selected = (yield* fs.readFileString(path.join(root, '.scratch/demo-verticals'))).trim().split(' ');
        expect(selected).toEqual(topology.verticals.map(({ id }) => id));
        expect((yield* fs.readFileString(dockerTrace)).trimEnd().split('\n')).toEqual([
          'compose',
          '-f',
          'docker-compose.yml',
          '-f',
          'scripts/demo/compose.demo.yml',
          'up',
          '-d',
          '--wait',
          dockerContext,
          tmp,
        ]);
        yield* fs.remove(dockerTrace);
        const [stopped] = yield* run(['down']);
        expect(stopped).toBe(0);
        expect(yield* fs.exists(dockerTrace)).toBe(false);
        const [containersStopped] = yield* run(['down', '--containers']);
        expect(containersStopped).toBe(0);
        expect((yield* fs.readFileString(dockerTrace)).trimEnd().split('\n')).toEqual([
          'compose',
          '-f',
          'docker-compose.yml',
          '-f',
          'scripts/demo/compose.demo.yml',
          'stop',
          dockerContext,
          tmp,
        ]);
      }),
  );
});
