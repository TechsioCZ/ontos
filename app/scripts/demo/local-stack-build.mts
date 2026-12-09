import path from 'node:path';

import { resolveUltramodernSourceRevision } from '@modern-js/app-tools-extensions/release-identity';
import { Effect, FileSystem, Option, Schema } from 'effect';

import type { PlatformError } from 'effect/PlatformError';

import { readCompiledNodeDeliveryIdentity } from '../ontos-shell-runtime-contract.ts';
import { StackStartupError } from './local-stack-config.mts';
import type { OwnerPlan } from './local-stack-config.mts';
import { sharedBuildSourceDigest } from './shared-build-source-digest.mts';

const buildInputDirs = new Set([
  'node_modules',
  'dist',
  '.dev-public',
  'cloudflare-dist',
  '.output',
  '.modern',
  '.modern-js',
  'modern-tanstack',
]);
const buildInputFile = (name: string) => name !== 'tsconfig.tsbuildinfo' && !/^\.tsgo\..*\.resolved\.json$/u.test(name);

const lastInputChange = (root: string): Effect.Effect<number, PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* latestInput() {
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(root))) {
      return 0;
    }
    const info = yield* fs.lstat(root);
    if (info.type === 'File') {
      return Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
    }
    if (info.type !== 'Directory') {
      return 0;
    }
    let newest = 0;
    for (const name of yield* fs.readDirectory(root)) {
      if (!buildInputDirs.has(name) && buildInputFile(name)) {
        newest = Math.max(newest, yield* lastInputChange(path.join(root, name)));
      }
    }
    return newest;
  });

const Package = Schema.fromJsonString(Schema.Struct({ scripts: Schema.Struct({ build: Schema.String }) }));
const deploySuffix =
  / && (?:(?:modern|ultramodern) deploy --skip-build --deploy-target node|cross-env MODERNJS_DEPLOY=node JITI_NATIVE_MODULES='\["effect"\]' modern deploy --skip-build)(?: && .*)?$/u;

export const buildOwners = Effect.fn('Demo.buildOwners')(function* buildOwners<E>({
  app,
  buildJobs,
  owners,
  rebuild,
  reuseBuilds,
  runBuild,
}: {
  readonly app: string;
  readonly buildJobs: number;
  readonly owners: readonly OwnerPlan[];
  readonly rebuild: boolean;
  readonly reuseBuilds: boolean;
  readonly runBuild: (id: string, dir: string, script: string) => Effect.Effect<void, E>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const stamps = path.join(app, '.scratch/demo-build');
  yield* fs.makeDirectory(stamps, { recursive: true });
  const digest = yield* sharedBuildSourceDigest(app);
  // A build records the source revision it was made from: the clean Git HEAD, or "workspace" for a changed tree. The
  // local composition serves an owner only when that matches the revision now, so a build of another one is stale.
  const revision = yield* Effect.try({
    catch: () => new StackStartupError({ message: 'The workspace source revision could not be resolved' }),
    try: () => resolveUltramodernSourceRevision(app),
  });
  const sharedChange =
    rebuild || reuseBuilds
      ? 0
      : Math.max(
          ...(yield* Effect.forEach(
            [
              'packages',
              'pnpm-lock.yaml',
              'scripts/generate-ontos-module-contract.mts',
              'scripts/generate-ontos-shell-runtime-contract.mts',
              'scripts/ontos-shell-runtime-contract.ts',
            ],
            (input) => lastInputChange(path.join(app, input)),
          )),
        );
  yield* Effect.forEach(
    owners,
    (owner) =>
      Effect.gen(function* buildIfStale() {
        const dir = path.join(app, owner.directory);
        const stamp = path.join(stamps, `${owner.id}.stamp`);
        const builtDigest = path.join(dir, 'dist/.ontos-shared-source-digest');
        const manifest = path.join(dir, 'dist/public', owner.manifest);
        if (
          !rebuild &&
          (yield* fs.exists(manifest)) &&
          (yield* fs.exists(builtDigest)) &&
          (yield* fs.readFileString(builtDigest)).trim() === digest &&
          Option.exists(
            yield* readCompiledNodeDeliveryIdentity(dir, owner.id).pipe(Effect.orElseSucceed(() => Option.none())),
            (built) => built.sourceRevision === revision,
          )
        ) {
          if (reuseBuilds) {
            return yield* Effect.void;
          }
          if (yield* fs.exists(stamp)) {
            const info = yield* fs.stat(stamp);
            const modified = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
            if (modified >= sharedChange && modified >= (yield* lastInputChange(dir))) {
              return yield* Effect.void;
            }
          }
        }
        const manifestPackage = yield* fs
          .readFileString(path.join(dir, 'package.json'))
          .pipe(Effect.flatMap(Schema.decodeEffect(Package)));
        const declared = manifestPackage.scripts.build;
        const script = declared.replace(deploySuffix, '');
        if (script === declared) {
          return yield* new StackStartupError({ message: `Unexpected build script for ${owner.id}` });
        }
        const building = `${stamp}.building`;
        yield* fs.writeFileString(building, '');
        yield* runBuild(owner.id, owner.directory, script);
        if ((yield* sharedBuildSourceDigest(app)) !== digest) {
          return yield* new StackStartupError({
            message: `Shared sources changed while building ${owner.id}; rerun mise run demo:up`,
          });
        }
        yield* fs.writeFileString(builtDigest, `${digest}\n`);
        return yield* fs.rename(building, stamp);
      }),
    { concurrency: buildJobs, discard: true },
  );
});
