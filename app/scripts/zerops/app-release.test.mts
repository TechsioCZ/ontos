import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Config, Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess } from 'effect/process';

import { collectToolingProcess } from '../tests/tooling-process-fixture.mts';
import { readHostedUnits, UNIT_ENTRY } from './hosted-units.mts';
import { ASIDE, proveAppRuntime } from './prove-app-runtime.mts';

const RUNTIME_PATHS = path.join(import.meta.dirname, 'app-runtime-paths.txt');
const EXCLUDED_PACKAGES = path.join(import.meta.dirname, 'app-runtime-excluded-packages.txt');
const LEFT_OUT = [
  'oxlint@1.94.0',
  'workerd@1.20261113.1',
  '@bleedingdev+modern-js-code-tools@3.11.3-ultramodern.17_patch_hash=abc',
];
const EMPTY_MODULE = 'export {};\n';
const MANIFEST = 'package.json';
const STORE = 'app/node_modules/.pnpm';
const KEPT = [
  // UltraModern's app-tools extensions and renderer depend on the type checkers (2519f53a10), so they ship.
  '@effect+tsgo@0.73.2',
  '@effect+tsgo-linux-x64@0.73.2',
  'tsrs@7.1.0-beta.tsrs3',
  '@tsrs+linux-x64@7.1.0-beta.tsrs3',
  '@effect+platform-node@4.1.4_effect@4.1.4',
  'oxc-resolver@11.24.2',
  'typescript@7.0.2',
  'drizzle-kit@1.0.0-rc.5-ab785fc',
];
const PACK = 'pack-app-release.sh';
const UNPACK = 'unpack-app-release.sh';
const HOST = 'app/scripts/zerops/app-host.mts';
const RELEASE = '.zerops-release';
const ARCHIVE = `${RELEASE}/app.tar.zst`;
const STORE_ARCHIVE = `${RELEASE}/store/dependencies.tar.zst`;
const STORE_IMAGE = '.ontos-native-store';
const BUN = 'app/.zerops/bun/bin/bun';
const OWNER_DIST = 'app/verticals/projects/dist';
const UNPACK_SCRIPT = `${RELEASE}/unpack.sh`;
const HOST_ARCHIVE = `${RELEASE}/outbox-worker-host.tar.zst`;
const WORKER = 'app/.zerops/runtime/outbox-worker-host/worker.mjs';
const SCRATCH = '.zerops-release-unpack';
const STAGING = 'app/.zerops/release.next';
const DEPLOYMENT_SHA = 'app/.zerops/state/deployment-sha';
const STAMP = 'app/.zerops-release-digest';
const LINK = 'app/node_modules/effect';
const BUILD_PREFIX = 'app-release-build-';
const OLD_RELEASE = 'app/old-release';
const COMPILERS = `${STORE}/@bleedingdev+modern-js-app-tools-extensions@3.11.3-ultramodern.18_peer/node_modules/@bleedingdev/modern-js-app-tools-extensions/compiler/payload`;
const LIB = `${STORE}/effect@4.1.4/node_modules/effect`;
const BUILD_ONLY = [
  `${OWNER_DIST}/backendRemoteEntry.cjs`,
  'app/node_modules/.cache/tsgo/build',
  'app/apps/shell-super-app/node_modules/.cache/rspack/build',
  'app/verticals/projects/node_modules/.cache/rspack/build',
  `${COMPILERS}/darwin-arm64/tsrs`,
  `${COMPILERS}/win32-x64/tsrs.exe`,
  `${LIB}/dist/index.js.map`,
  `${LIB}/dist/index.mjs.map`,
  `${LIB}/dist/index.cjs.map`,
  `${LIB}/dist/index.d.ts.map`,
];
const SHIPPED = [
  BUN,
  `${OWNER_DIST}/api/index.js`,
  `${OWNER_DIST}/remoteEntry.js`,
  `${OWNER_DIST}/static/a file with spaces.js`,
  `${COMPILERS}/linux-x64/tsrs`,
  `${LIB}/dist/index.js`,
  `${LIB}/dist/index.d.ts`,
  `${LIB}/data.map`,
];

const runtimePaths = Effect.gen(function* readRuntimePaths() {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readFileString(RUNTIME_PATHS)).split('\n').filter((line) => line !== '' && !line.startsWith('#'));
});

const fixtureCommand = (
  cwd: string,
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
) =>
  Effect.gen(function* isolatedCommand() {
    const PATH = yield* Config.String('PATH');
    return yield* collectToolingProcess(
      ChildProcess.make(command, args, {
        cwd,
        env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PATH, ...env },
        extendEnv: false,
      }),
    );
  });

const run = (cwd: string, script: string, env?: Readonly<Record<string, string>>) =>
  fixtureCommand(cwd, '/bin/sh', script === UNPACK_SCRIPT ? [script, cwd] : [script], env);

const git = (cwd: string, ...args: string[]) =>
  Effect.gen(function* fixtureGit() {
    const result = yield* fixtureCommand(cwd, 'git', [
      '-c',
      'user.name=Release Fixture',
      '-c',
      'user.email=release@example.invalid',
      ...args,
    ]);
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  });

/** A build tree with every runtime path, a relative symlink like pnpm's, and the two release scripts. */
const buildTree = (root: string) =>
  Effect.gen(function* makeBuildTree() {
    const fs = yield* FileSystem.FileSystem;
    for (const entry of yield* runtimePaths) {
      const target = path.join(root, entry);
      if (path.extname(entry) === '') {
        yield* fs.makeDirectory(target, { recursive: true });
        yield* fs.writeFileString(path.join(target, '.present'), entry);
      } else {
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFileString(target, entry);
      }
    }
    yield* fs.makeDirectory(path.join(root, 'app/node_modules/.pnpm/effect@4.1.4/node_modules/effect'), {
      recursive: true,
    });
    yield* fs.symlink('.pnpm/effect@4.1.4/node_modules/effect', path.join(root, LINK));
    yield* fs.makeDirectory(path.join(root, 'app/scripts/zerops'), { recursive: true });
    yield* fs.writeFileString(path.join(root, HOST), EMPTY_MODULE);
    yield* fs.writeFileString(path.join(root, WORKER), EMPTY_MODULE);
    yield* fs.writeFileString(
      path.join(root, 'app/scripts/zerops/app-runtime-paths.txt'),
      yield* fs.readFileString(RUNTIME_PATHS),
    );
    yield* fs.writeFileString(
      path.join(root, 'app/scripts/zerops/app-runtime-excluded-packages.txt'),
      yield* fs.readFileString(EXCLUDED_PACKAGES),
    );
    // Store directories the pack leaves out, and look-alikes it keeps.
    for (const store of [...LEFT_OUT, ...KEPT]) {
      yield* fs.makeDirectory(path.join(root, STORE, store, 'node_modules'), { recursive: true });
      yield* fs.writeFileString(path.join(root, STORE, store, MANIFEST), '{}');
    }
    for (const script of [PACK, UNPACK]) {
      yield* fs.writeFileString(
        path.join(root, 'app/scripts/zerops', script),
        yield* fs.readFileString(path.join(import.meta.dirname, script)),
      );
    }
    for (const entry of [...BUILD_ONLY, ...SHIPPED]) {
      yield* fs.makeDirectory(path.dirname(path.join(root, entry)), { recursive: true });
      yield* fs.writeFileString(path.join(root, entry), entry);
    }
    yield* fs.writeFileString(
      path.join(root, '.gitignore'),
      '/app/.zerops/\nnode_modules/\n/stub-*/\n/.zerops-release/\n',
    );
    yield* git(root, 'init', '--object-format=sha1');
    yield* git(root, 'add', '.');
    yield* git(root, 'commit', '-m', 'Build fixture');
    return yield* git(root, 'rev-parse', 'HEAD');
  });

/** Prepare the native image separately. Only the files of deployFiles are copied to the fresh web root. */
const packedRuntime = Effect.gen(function* packedRuntime() {
  const fs = yield* FileSystem.FileSystem;
  const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
  const head = yield* buildTree(build);
  const packed = yield* run(build, `app/scripts/zerops/${PACK}`);
  expect(packed.status, packed.stderr).toBe(0);
  expect(packed.stdout).toContain(`packed the app runtime tree into ${ARCHIVE}`);
  const www = yield* fs.makeTempDirectoryScoped({ prefix: 'app-release-www-' });
  yield* fs.makeDirectory(path.join(www, RELEASE));
  const image = yield* fixtureCommand(build, '/bin/sh', [`${RELEASE}/store/unpack.sh`, www, '--prepare']);
  expect(image.status, image.stderr).toBe(0);
  expect(yield* fs.exists(path.join(build, STORE_ARCHIVE))).toBe(false);
  for (const file of yield* fs.readDirectory(path.join(build, RELEASE))) {
    if (file === 'store') {
      continue;
    }
    yield* fs.copyFile(path.join(build, RELEASE, file), path.join(www, RELEASE, file));
  }
  return { head, www };
});

it.live('packs every runtime path and unpacks it whole into app/, then keeps it across a restart', () =>
  Effect.gen(function* unpackOnce() {
    const fs = yield* FileSystem.FileSystem;
    const { head, www } = yield* packedRuntime;
    expect((yield* fs.readDirectory(path.join(www, RELEASE))).toSorted()).toEqual([
      'app.tar.zst',
      'app.tar.zst.sha256',
      'outbox-worker-host.tar.zst',
      'outbox-worker-host.tar.zst.sha256',
      'unpack.sh',
    ]);
    const digest = (yield* fs.readFileString(path.join(www, `${ARCHIVE}.sha256`))).trim();
    const hostDigest = (yield* fs.readFileString(path.join(www, `${HOST_ARCHIVE}.sha256`))).trim();
    const first = yield* run(www, `${RELEASE}/unpack.sh`);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain(`unpacked app release ${digest} with its Outbox Worker host in`);
    for (const entry of yield* runtimePaths) {
      expect(yield* fs.exists(path.join(www, entry)), entry).toBe(true);
    }
    expect(yield* fs.readLink(path.join(www, LINK))).toBe('.pnpm/effect@4.1.4/node_modules/effect');
    expect(yield* fs.readFileString(path.join(www, STAMP))).toBe(`${digest}\n${hostDigest}\n`);
    expect(yield* fs.readFileString(path.join(www, DEPLOYMENT_SHA))).toBe(head);
    expect(yield* fs.exists(path.join(www, WORKER))).toBe(true);
    for (const entry of BUILD_ONLY) {
      expect(yield* fs.exists(path.join(www, entry)), entry).toBe(false);
    }
    for (const entry of SHIPPED) {
      expect(yield* fs.readFileString(path.join(www, entry))).toBe(entry);
    }
    // The archive is not held twice on disk; the scratch directory is gone.
    expect(yield* fs.exists(path.join(www, ARCHIVE))).toBe(false);
    expect(yield* fs.exists(path.join(www, HOST_ARCHIVE))).toBe(false);
    expect(yield* fs.exists(path.join(www, SCRATCH))).toBe(false);
    // The build, lint and test tools stay out; everything else of the store ships.
    for (const store of LEFT_OUT) {
      expect(yield* fs.exists(path.join(www, STORE, store)), store).toBe(false);
    }
    for (const store of KEPT) {
      expect(yield* fs.exists(path.join(www, STORE, store, MANIFEST)), store).toBe(true);
    }
    // A restart of the same container keeps the complete tree and unpacks nothing.
    const restart = yield* run(www, `${RELEASE}/unpack.sh`);
    expect(restart.status, restart.stderr).toBe(0);
    expect(restart.stdout).toContain(`app release ${digest} is already unpacked`);
    expect(yield* fs.readFileString(path.join(www, DEPLOYMENT_SHA))).toBe(head);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('does not promote a release with a stale image, or accept a restart with missing dependencies', () =>
  Effect.gen(function* wrongImage() {
    const fs = yield* FileSystem.FileSystem;
    const { www } = yield* packedRuntime;
    const marker = path.join(www, STORE_IMAGE, STORE, '.ontos-image');
    const digest = yield* fs.readFileString(marker);
    yield* fs.writeFileString(marker, `${'0'.repeat(64)}\n`);
    const refused = yield* run(www, UNPACK_SCRIPT);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('does not match the prepared native dependencies');
    expect(yield* fs.exists(path.join(www, 'app'))).toBe(false);
    yield* fs.writeFileString(marker, digest);
    expect((yield* run(www, UNPACK_SCRIPT)).status).toBe(0);
    yield* fs.remove(path.join(www, STORE), { recursive: true });
    expect((yield* run(www, UNPACK_SCRIPT)).status).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('ships Bun only in the native image and refuses a partial image or restart without it', () =>
  Effect.gen(function* nativeRuntime() {
    const fs = yield* FileSystem.FileSystem;
    const { www } = yield* packedRuntime;
    const executable = path.join(www, STORE_IMAGE, BUN);
    expect(yield* fs.readFileString(executable)).toBe(BUN);
    const archive = yield* fixtureCommand(www, 'tar', ['-tf', ARCHIVE, '--zstd']);
    expect(archive.status, archive.stderr).toBe(0);
    expect(archive.stdout).not.toContain(BUN);
    yield* fs.remove(executable);
    expect((yield* run(www, UNPACK_SCRIPT)).status).toBe(1);
    expect(yield* fs.exists(path.join(www, 'app'))).toBe(false);
    yield* fs.writeFileString(executable, BUN);
    expect((yield* run(www, UNPACK_SCRIPT)).status).toBe(0);
    yield* fs.remove(path.join(www, BUN));
    expect((yield* run(www, UNPACK_SCRIPT)).status).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('recovers the installed tree when the container stops just before promotion', () =>
  Effect.gen(function* interruptedPromotion() {
    const fs = yield* FileSystem.FileSystem;
    const { www } = yield* packedRuntime;
    expect((yield* run(www, UNPACK_SCRIPT)).status).toBe(0);
    const scratch = path.join(www, SCRATCH);
    yield* fs.makeDirectory(scratch);
    yield* fs.rename(path.join(www, 'app'), path.join(scratch, 'app'));
    expect((yield* run(www, UNPACK_SCRIPT)).status).toBe(0);
    expect(yield* fs.readFileString(path.join(www, LINK, 'dist/index.js'))).toBe(`${LIB}/dist/index.js`);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('rejects a corrupt dependency layer before freezing the runtime image', () =>
  Effect.gen(function* corruptLayer() {
    const fs = yield* FileSystem.FileSystem;
    const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
    yield* buildTree(build);
    expect((yield* run(build, `app/scripts/zerops/${PACK}`)).status).toBe(0);
    yield* fs.writeFileString(path.join(build, STORE_ARCHIVE), 'truncated');
    const prepare = yield* fixtureCommand(build, '/bin/sh', [`${RELEASE}/store/unpack.sh`, build, '--prepare']);
    expect(prepare.status).toBe(1);
    expect(prepare.stderr).toContain('dependencies.tar.zst digest');
    expect(yield* fs.exists(path.join(build, STORE_IMAGE))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('replaces the previous deployment SHA when repacking a new commit', () =>
  Effect.gen(function* repack() {
    const fs = yield* FileSystem.FileSystem;
    const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
    const previous = yield* buildTree(build);
    const first = yield* run(build, `app/scripts/zerops/${PACK}`);
    expect(first.status, first.stderr).toBe(0);
    expect(yield* fs.readFileString(path.join(build, DEPLOYMENT_SHA))).toBe(previous);
    const layer = yield* fs.readFileString(path.join(build, `${STORE_ARCHIVE}.sha256`));
    yield* fs.writeFileString(path.join(build, HOST), 'export const version = 2;\n');
    yield* git(build, 'commit', '-am', 'Update host');
    const head = yield* git(build, 'rev-parse', 'HEAD');
    expect(head).not.toBe(previous);
    const second = yield* run(build, `app/scripts/zerops/${PACK}`);
    expect(second.status, second.stderr).toBe(0);
    expect(yield* fs.readFileString(path.join(build, `${STORE_ARCHIVE}.sha256`))).toBe(layer);
    const archived = yield* fixtureCommand(build, 'tar', ['-xOf', ARCHIVE, '--zstd', DEPLOYMENT_SHA]);
    expect(archived.status, archived.stderr).toBe(0);
    expect(archived.stdout).toBe(head);
    yield* fs.writeFileString(path.join(build, LIB, 'dist/index.js'), 'export const dependency = 3;');
    const changed = yield* run(build, `app/scripts/zerops/${PACK}`);
    expect(changed.status, changed.stderr).toBe(0);
    expect(yield* fs.readFileString(path.join(build, `${STORE_ARCHIVE}.sha256`))).not.toBe(layer);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('rejects tracked and untracked source changes before stamping or publishing a release', () =>
  Effect.gen(function* dirtySource() {
    const fs = yield* FileSystem.FileSystem;
    for (const source of [HOST, 'app/scripts/untracked.mts']) {
      const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
      yield* buildTree(build);
      yield* fs.writeFileString(path.join(build, source), 'export const dirty = true;\n');
      const packed = yield* run(build, `app/scripts/zerops/${PACK}`);
      expect(packed.status, source).toBe(1);
      expect(packed.stderr, source).toContain('requires a clean Git checkout');
      expect(yield* fs.exists(path.join(build, DEPLOYMENT_SHA)), source).toBe(false);
      expect(yield* fs.exists(path.join(build, RELEASE)), source).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('refuses a directory or link in place of either release stamp without writing through it', () =>
  Effect.gen(function* invalidStamp() {
    const fs = yield* FileSystem.FileSystem;
    const linkedDirectory = 'linked directory';
    for (const [file, kind] of [
      [DEPLOYMENT_SHA, 'directory'],
      [DEPLOYMENT_SHA, linkedDirectory],
      [DEPLOYMENT_SHA, 'linked file'],
      ['app/.zerops/state/store-sha', linkedDirectory],
    ] as const) {
      const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
      yield* buildTree(build);
      const stamp = path.join(build, file);
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'app-release-target-' });
      const sentinel = path.join(outside, 'existing');
      yield* fs.writeFileString(sentinel, 'unchanged');
      yield* kind === 'directory'
        ? fs.makeDirectory(stamp)
        : fs.symlink(kind === linkedDirectory ? outside : sentinel, stamp);
      const packed = yield* run(build, `app/scripts/zerops/${PACK}`);
      expect(packed.status, kind).toBe(1);
      expect(packed.stderr, kind).toContain('deployment stamp destination is invalid');
      expect(yield* fs.readDirectory(outside), kind).toEqual(['existing']);
      expect(yield* fs.readFileString(sentinel), kind).toBe('unchanged');
      expect(yield* fs.exists(path.join(build, RELEASE)), kind).toBe(false);
      expect(yield* fs.exists(path.join(build, STAGING)), kind).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('replaces a half-written tree from an interrupted start instead of running it', () =>
  Effect.gen(function* interrupted() {
    const fs = yield* FileSystem.FileSystem;
    const { www } = yield* packedRuntime;
    // An earlier start died mid-unpack: a scratch tree, and an app/ without this release's stamp.
    yield* fs.makeDirectory(path.join(www, SCRATCH, 'app'), { recursive: true });
    yield* fs.makeDirectory(path.join(www, 'app/scripts'), { recursive: true });
    yield* fs.writeFileString(path.join(www, 'app/partial'), 'partial');
    const result = yield* run(www, `${RELEASE}/unpack.sh`);
    expect(result.status, result.stderr).toBe(0);
    expect(yield* fs.exists(path.join(www, 'app/partial'))).toBe(false);
    expect(yield* fs.exists(path.join(www, HOST))).toBe(true);
    expect(yield* fs.exists(path.join(www, 'app.previous'))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('refuses an archive whose digest differs, and a start with neither an archive nor a complete tree', () =>
  Effect.gen(function* refusals() {
    const fs = yield* FileSystem.FileSystem;
    const { www } = yield* packedRuntime;
    yield* fs.writeFileString(path.join(www, `${ARCHIVE}.sha256`), `${'0'.repeat(64)}\n`);
    const corrupt = yield* run(www, `${RELEASE}/unpack.sh`);
    expect(corrupt.status).toBe(1);
    expect(corrupt.stderr).toContain('refusing to unpack');
    expect(yield* fs.exists(path.join(www, 'app'))).toBe(false);
    yield* fs.remove(path.join(www, ARCHIVE));
    const missing = yield* run(www, `${RELEASE}/unpack.sh`);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('no app.tar.zst and no complete tree to start from');
    // The host archive is checked like the tree's.
    const { www: other } = yield* packedRuntime;
    yield* fs.writeFileString(path.join(other, `${HOST_ARCHIVE}.sha256`), `${'0'.repeat(64)}\n`);
    const corruptHost = yield* run(other, `${RELEASE}/unpack.sh`);
    expect(corruptHost.status).toBe(1);
    expect(corruptHost.stderr).toContain('archive outbox-worker-host.tar.zst digest');
    expect(corruptHost.stderr).toContain('refusing to unpack');
    expect(yield* fs.exists(path.join(other, 'app'))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('fails the build when a runtime path is missing, before it writes any archive', () =>
  Effect.gen(function* missingPath() {
    const fs = yield* FileSystem.FileSystem;
    const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
    yield* buildTree(build);
    yield* fs.remove(path.join(build, 'app/.zerops/state'), { recursive: true });
    const packed = yield* run(build, `app/scripts/zerops/${PACK}`);
    expect(packed.status).toBe(1);
    expect(packed.stderr).toContain('app runtime path app/.zerops/state is missing from the build');
    expect(yield* fs.exists(path.join(build, RELEASE))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** A directory with one stub command, put first on PATH; `REAL_<TOOL>` names the real one for stubs that wrap it. */
const withStub = (root: string, tool: string, body: string) =>
  Effect.gen(function* writeStub() {
    const fs = yield* FileSystem.FileSystem;
    const bin = path.join(root, `stub-${tool}`);
    yield* fs.makeDirectory(bin, { recursive: true });
    yield* fs.writeFileString(path.join(bin, tool), `#!/bin/sh\n${body}\n`);
    yield* fs.chmod(path.join(bin, tool), 0o700);
    const real = (yield* collectToolingProcess(ChildProcess.make('sh', ['-c', `command -v ${tool}`]))).stdout.trim();
    return { [`REAL_${tool.toUpperCase()}`]: real, PATH: `${bin}:${yield* Config.String('PATH')}` };
  });

it.live(
  'stops a start whose zstd dies mid-stream, keeps the archive and the old tree, and the next start succeeds',
  () =>
    Effect.gen(function* zstdDies() {
      const fs = yield* FileSystem.FileSystem;
      const { www } = yield* packedRuntime;
      yield* fs.makeDirectory(path.join(www, 'app'), { recursive: true });
      yield* fs.writeFileString(path.join(www, OLD_RELEASE), 'old');
      const env = yield* withStub(www, 'zstd', '"$REAL_ZSTD" "$@" | head -c 4096\nexit 1');
      const failed = yield* run(www, UNPACK_SCRIPT, env);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain('could not be unpacked (zstd status 1); the archive stays for the next start');
      expect(yield* fs.exists(path.join(www, ARCHIVE))).toBe(true);
      expect(yield* fs.readFileString(path.join(www, OLD_RELEASE))).toBe('old');
      expect(yield* fs.exists(path.join(www, STAMP))).toBe(false);
      expect(yield* fs.exists(path.join(www, SCRATCH))).toBe(false);
      const retried = yield* run(www, UNPACK_SCRIPT);
      expect(retried.status, retried.stderr).toBe(0);
      expect(yield* fs.exists(path.join(www, HOST))).toBe(true);
      expect(yield* fs.exists(path.join(www, OLD_RELEASE))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('stops a start whose tar fails and replaces nothing', () =>
  Effect.gen(function* tarFails() {
    const fs = yield* FileSystem.FileSystem;
    const { www } = yield* packedRuntime;
    const env = yield* withStub(www, 'tar', 'cat >/dev/null\nexit 2');
    const failed = yield* run(www, UNPACK_SCRIPT, env);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('could not be unpacked');
    expect(yield* fs.exists(path.join(www, 'app'))).toBe(false);
    expect(yield* fs.exists(path.join(www, ARCHIVE))).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('refuses to start on a failing or malformed digest and on a malformed digest record', () =>
  Effect.gen(function* unpackDigests() {
    const fs = yield* FileSystem.FileSystem;
    for (const [label, body, reason] of [
      ['failing sha256sum', 'exit 1', 'digest could not be computed; refusing to unpack'],
      ['malformed sha256sum', 'echo "not-a-digest  $1"', "digest 'not-a-digest' is not a SHA-256; refusing to unpack"],
    ] as const) {
      const { www } = yield* packedRuntime;
      const failed = yield* run(www, UNPACK_SCRIPT, yield* withStub(www, 'sha256sum', body));
      expect(failed.status, label).toBe(1);
      expect(failed.stderr, label).toContain(reason);
      expect(yield* fs.exists(path.join(www, 'app')), label).toBe(false);
      expect(yield* fs.exists(path.join(www, ARCHIVE)), label).toBe(true);
    }
    const { www } = yield* packedRuntime;
    yield* fs.writeFileString(path.join(www, `${ARCHIVE}.sha256`), '\n');
    const empty = yield* run(www, UNPACK_SCRIPT);
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain('is not a SHA-256; refusing to start');
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('fails the build and writes no release when tar or the digest fails in the pack', () =>
  Effect.gen(function* packFailures() {
    const fs = yield* FileSystem.FileSystem;
    for (const [label, tool, body, reason] of [
      [
        'failing tar',
        'tar',
        'echo "tar: broken" >&2\nexit 2',
        'could not be packed into store/dependencies.tar.zst (tar status 2)',
      ],
      ['failing sha256sum', 'sha256sum', 'exit 1', 'the app release digest could not be computed'],
      ['empty sha256sum', 'sha256sum', 'echo "  $1"', "the app release digest '' is not a SHA-256"],
      ['partial member list', 'find', 'printf "app/apps\\0"\nexit 1', 'could not be enumerated'],
      ['partial ordering', 'sort', 'printf "app/scripts\\0"\nexit 1', 'could not order the app runtime tree'],
    ] as const) {
      const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
      yield* buildTree(build);
      const packed = yield* run(build, `app/scripts/zerops/${PACK}`, yield* withStub(build, tool, body));
      expect(packed.status, label).toBe(1);
      expect(packed.stderr, label).toContain(reason);
      expect(yield* fs.exists(path.join(build, RELEASE)), label).toBe(false);
      expect(yield* fs.exists(path.join(build, STAGING)), label).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const runPack = (cwd: string, command: readonly string[]) =>
  fixtureCommand(cwd, '/bin/sh', [`app/scripts/zerops/${PACK}`, ...command]);

it.live('does not publish the archives when the concurrent host build changes the checkout', () =>
  Effect.gen(function* changedCheckout() {
    const fs = yield* FileSystem.FileSystem;
    const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
    yield* buildTree(build);
    const packed = yield* runPack(build, ['sh', '-c', 'echo dirty >>.gitignore']);
    expect(packed.status).toBe(1);
    expect(packed.stderr).toContain('checkout changed during the release pack');
    expect(yield* fs.exists(path.join(build, RELEASE))).toBe(false);
    expect(yield* fs.exists(path.join(build, STAGING))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const archiveMembers = (archive: string) =>
  Effect.gen(function* listMembers() {
    const listed = yield* collectToolingProcess(ChildProcess.make('tar', ['--list', '--zstd', '--file', archive]));
    expect(listed.status, listed.stderr).toBe(0);
    return listed.stdout.split('\n').filter((line) => line !== '');
  });

it.live('packs while the tools are absent, but publishes only after all unit imports pass', () =>
  Effect.gen(function* packUnderProof() {
    const fs = yield* FileSystem.FileSystem;
    const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
    yield* buildTree(build);
    const root = path.join(build, 'app');
    for (const parent of ['apps', 'verticals', 'packages']) {
      yield* fs.remove(path.join(root, parent, '.present'));
    }
    yield* fs.writeFileString(path.join(root, MANIFEST), '{"name":"app"}');
    yield* fs.writeFileString(
      path.join(root, 'scripts/zerops/build-app.sh'),
      `test "$1" = --outbox-host && test -d ${ASIDE}/${LEFT_OUT[0]} && test ! -d node_modules/.pnpm/${LEFT_OUT[0]}\n`,
    );
    for (const { directory } of yield* readHostedUnits) {
      const entry = path.join(root, directory, UNIT_ENTRY);
      yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
      yield* fs.writeFileString(entry, EMPTY_MODULE);
    }
    yield* git(build, 'add', '.');
    yield* git(build, 'commit', '-m', 'Runnable unit fixtures');
    yield* proveAppRuntime(root, true);
    const members = yield* archiveMembers(path.join(build, ARCHIVE));
    expect(members).toContain(HOST);
    expect(members.some((member) => member.startsWith(`${STORE}/`))).toBe(false);
    const dependencies = yield* archiveMembers(path.join(build, STORE_ARCHIVE));
    expect(dependencies).toContain(`${LIB}/dist/index.js`);
    expect(dependencies).toContain(BUN);
    expect(
      dependencies.every((member) => member.startsWith(`${STORE}/`) || member.startsWith('app/.zerops/bun/')),
    ).toBe(true);
    expect(members.some((member) => member.includes(ASIDE))).toBe(false);
    const shell = path.join(root, 'apps/shell-super-app', UNIT_ENTRY);
    yield* fs.writeFileString(shell, "import './missing-module.mjs';\n");
    yield* git(build, 'commit', '-am', 'Broken unit fixture');
    const failed = yield* proveAppRuntime(root, true).pipe(Effect.flip);
    expect(failed.message).toContain('runtime tree is not complete');
    expect(yield* fs.exists(path.join(build, RELEASE))).toBe(false);
    expect(yield* fs.exists(path.join(build, STORE, 'oxlint@1.94.0'))).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('builds the Outbox Worker host beside the pack and ships it as its own archive', () =>
  Effect.gen(function* hostBeside() {
    const fs = yield* FileSystem.FileSystem;
    const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
    yield* buildTree(build);
    yield* fs.remove(path.join(build, 'app/.zerops/runtime/outbox-worker-host'), { recursive: true });
    // The host appears only after the pack started, as a real build would make it.
    const packed = yield* runPack(build, [
      'sh',
      '-c',
      `sleep 1; mkdir -p ${path.dirname(WORKER)} && echo 'export {};' >${WORKER}`,
    ]);
    expect(packed.status, packed.stderr).toBe(0);
    expect(packed.stdout).toContain(`packed the Outbox Worker host into ${HOST_ARCHIVE}`);
    const tree = yield* archiveMembers(path.join(build, ARCHIVE));
    expect(tree.some((member) => member.includes('.zerops/runtime/outbox-worker-host'))).toBe(false);
    expect(tree).toContain(HOST);
    expect(yield* archiveMembers(path.join(build, HOST_ARCHIVE))).toContain(WORKER);
    expect(yield* fs.exists(path.join(build, STAGING))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('releases nothing when the Outbox Worker host build fails or leaves no worker', () =>
  Effect.gen(function* hostFails() {
    const fs = yield* FileSystem.FileSystem;
    for (const [label, command, reason] of [
      ['failing build', ['sh', '-c', 'exit 7'], 'the Outbox Worker host build failed'],
      ['no worker', ['true'], 'the Outbox Worker host build left no'],
    ] as const) {
      const build = yield* fs.makeTempDirectoryScoped({ prefix: BUILD_PREFIX });
      yield* buildTree(build);
      yield* fs.remove(path.join(build, 'app/.zerops/runtime/outbox-worker-host'), { recursive: true });
      const packed = yield* runPack(build, command);
      expect(packed.status, label).toBe(1);
      expect(packed.stderr, label).toContain(reason);
      expect(yield* fs.exists(path.join(build, RELEASE)), label).toBe(false);
      expect(yield* fs.exists(path.join(build, STAGING)), label).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
