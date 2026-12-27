import { pathToFileURL } from 'node:url';
import { emitNodeStagedReleaseEnvelope } from '@modern-js/app-tools-extensions/release-envelope/framework-output';
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Effect, FileSystem, Schema } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import topology from '../topology/reference-topology.json' with { type: 'json' };
import { readOutboxWorkerReleaseMembership } from './generate-outbox-worker-deployment.mjs';
import { normalizeAndSealNodeRuntime } from './materialize-node-runtime-envelope.mts';
import { OUTBOX_WORKER_BUNDLE, OUTBOX_WORKER_HOST } from './outbox-worker-delivery.mjs';
import { stageHttpShutdown } from './zerops/stage-http-shutdown.mts';
import { withoutTelemetryEnvironment } from './zerops/telemetry-environment.mts';

class DemoBuildError extends Schema.TaggedError<DemoBuildError>()('DemoBuildError', { message: Schema.String }) {}

export const demoBuildPlan = Effect.fn('Demo.buildPlan')(function* demoBuildPlan(origin: string, revision: string) {
  const url = URL.parse(origin);
  if (url?.protocol !== 'https:' || url.origin !== origin) {
    return yield* new DemoBuildError({
      message: 'ONTOS_PUBLIC_ORIGIN must be the public HTTPS origin without a trailing slash',
    });
  }
  if (!/^[a-f0-9]{40}$/u.test(revision)) {
    return yield* new DemoBuildError({ message: 'Expected a 40-character source SHA in ../.revision' });
  }
  const { moduleAppIds } = yield* readOutboxWorkerReleaseMembership(process.cwd());
  const verticals = new Map(topology.verticals.map((unit) => [unit.id, unit]));
  const modules = [];
  for (const id of moduleAppIds) {
    const unit = verticals.get(id);
    if (unit === undefined) {
      return yield* new DemoBuildError({ message: `Unknown demo module: ${id}` });
    }
    modules.push(unit);
  }
  return [topology.shell, ...modules].map((unit) => ({
    env: {
      MODERN_ASSET_PREFIX: unit.kind === 'shell' ? '/' : `${origin}/_m/${unit.id}/`,
      ULTRAMODERN_SOURCE_REVISION: revision,
      [unit.cloudflare.publicUrlEnv]: origin,
    },
    unit,
  }));
});

const manifestSchema = Schema.fromJsonString(Schema.Struct({ metaData: Schema.Struct({ publicPath: Schema.String }) }));

export const verifyDemoManifest = Effect.fn('Demo.verifyManifest')(function* verifyDemoManifest(
  runtime: string,
  expectedPrefix: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const manifest = yield* Schema.decodeUnknownEffect(manifestSchema)(
    yield* fs.readFileString(`${runtime}/mf-manifest.json`),
  );
  if (manifest.metaData.publicPath !== expectedPrefix) {
    yield* new DemoBuildError({ message: `${runtime}: expected federation publicPath ${expectedPrefix}` });
  }
});

const run = Effect.fn('Demo.run')(function* run(
  command: 'pnpm' | 'cp',
  args: string[],
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make(command, args, {
      env: { ...env, ...withoutTelemetryEnvironment },
      extendEnv: true,
      stderr: 'inherit',
      stdin: 'ignore',
      stdout: 'inherit',
    }),
  );
  if (code !== 0) {
    yield* new DemoBuildError({ message: `${command} ${args.join(' ')} exited with ${String(code)}` });
  }
});

// Rspack folds import.meta.url into a build-machine path in ESM API bundles.
// Keep the generated JSON lookup relative to the deployed unit, never the CI filesystem.
export const portableDemoApi = (source: string, directory: string) => {
  const metadata = pathToFileURL(`${directory}/dist/shared/ultramodern-build.js`);
  return source.replaceAll(
    `__rspack_createRequire("${metadata.href}")`,
    '__rspack_createRequire(new URL("../shared/ultramodern-build.js", import.meta.url))',
  );
};

const buildDemo = Effect.gen(function* buildDemo() {
  const fs = yield* FileSystem.FileSystem;
  const revision = (yield* fs.readFileString('../.revision')).trim();
  const plan = yield* demoBuildPlan(yield* Config.String('ONTOS_PUBLIC_ORIGIN'), revision);
  yield* run(
    'pnpm',
    ['run', 'zerops:materialize', '--app', OUTBOX_WORKER_HOST.id, '--package', 'app', '--package-dir', '.', '--worker'],
    { ULTRAMODERN_SOURCE_REVISION: revision },
  );
  yield* fs.access(`.zerops/runtime/${OUTBOX_WORKER_HOST.id}/${OUTBOX_WORKER_BUNDLE}`);
  yield* Effect.forEach(
    plan,
    ({ env, unit }) =>
      Effect.gen(function* buildUnit() {
        yield* run('pnpm', ['--filter', unit.package, 'run', 'build'], env);
        const runtime = `.zerops/runtime/${unit.id}`;
        // Preserve the framework's relative package links when relocating the output.
        yield* fs.remove(runtime, { force: true, recursive: true });
        yield* run('cp', ['-a', `${unit.path}/.output`, runtime]);
        if (unit.moduleFederation === undefined) {
          const entry = `${runtime}/api/index.js`;
          const source = yield* fs.readFileString(entry);
          const relocated = portableDemoApi(source, unit.path);
          const shutdownInstalled = yield* stageHttpShutdown(runtime);
          if (source !== relocated) {
            yield* fs.writeFileString(entry, relocated);
          }
          if (shutdownInstalled || source !== relocated) {
            const staged = yield* Effect.tryPromise({
              catch: () => new DemoBuildError({ message: `Failed to seal ${unit.id}` }),
              try: async () =>
                await emitNodeStagedReleaseEnvelope({ distDirectory: `${unit.path}/dist`, outputDirectory: runtime }),
            });
            if (staged?.identity.sourceRevision !== revision) {
              yield* new DemoBuildError({ message: `Wrong build identity for ${unit.id}` });
            }
          }
        } else {
          // Browser entries reference the build machine's renderer.
          yield* normalizeAndSealNodeRuntime({
            packageDir: unit.path,
            packageName: unit.package,
            runtimeDir: runtime,
            sourceRevision: revision,
            workspaceRoot: process.cwd(),
          });
        }
        yield* fs.copyFile('topology/reference-topology.json', `${runtime}/topology.json`);
        yield* fs.copyFile('topology/local-overlays/development.json', `${runtime}/local-overlay.json`);
        const contract = unit.kind === 'shell' ? 'ontos-shell-runtime' : 'ontos-module-manifest';
        yield* fs.access(`${runtime}/public/.well-known/${contract}.json`);
        if (unit.moduleFederation !== undefined) {
          yield* verifyDemoManifest(runtime, env.MODERN_ASSET_PREFIX);
        }
      }),
    { concurrency: 2, discard: true },
  );
});

if (import.meta.main) {
  NodeRuntime.runMain(buildDemo.pipe(Effect.provide(NodeServices.layer)));
}
