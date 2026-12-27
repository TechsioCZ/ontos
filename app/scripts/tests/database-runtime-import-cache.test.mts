import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import { buildNativeSqlRuntimeProofEnvironment } from '../check-database-access-boundaries.mts';
import { cachedDatabaseRuntimeImports, DatabaseCacheEnvironment } from '../database-runtime-import-cache.mts';

const cacheConfig = (home: string, overrides: Readonly<Record<string, string>> = {}) =>
  Layer.succeed(
    DatabaseCacheEnvironment,
    ConfigProvider.fromUnknown(
      { ONTOS_ANALYSIS_CACHE: '1', XDG_CACHE_HOME: home, ...overrides },
      { preserveEmptyStrings: true },
    ),
  );

it.live('reuses unchanged runtime imports across worktrees and reparses edited or renamed files', () =>
  Effect.gen(function* reuseImports() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const calls: string[] = [];
    const extract = (file: string, source: string) => {
      calls.push(path.basename(file));
      return new Set([source]);
    };
    const scan = (root: string, name: string, source: string) =>
      cachedDatabaseRuntimeImports(
        root,
        new Map([
          [path.join(root, 'same.ts'), 'unchanged'],
          [path.join(root, name), source],
        ]),
        extract,
      ).pipe(Effect.provide(cacheConfig(home)));

    yield* scan('first', 'edit.ts', 'before');
    const reused = yield* scan('second', 'edit.ts', 'before');
    expect(reused?.get(path.join('second', 'same.ts'))).toEqual(['unchanged']);
    expect(calls).toEqual(['same.ts', 'edit.ts']);
    const changed = yield* scan('second', 'edit.ts', 'after');
    expect(changed?.get(path.join('second', 'edit.ts'))).toEqual(['after']);
    yield* scan('second', 'edit.tsx', 'after');
    expect(calls).toEqual(['same.ts', 'edit.ts', 'edit.ts', 'edit.tsx']);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live('bypasses the cache unless explicitly enabled outside CI with the default Oxc binding', () =>
  Effect.gen(function* bypassCache() {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const scan = cachedDatabaseRuntimeImports(home, new Map([['index.ts', '']]), () => new Set<string>());
    expect(
      yield* scan.pipe(
        Effect.provide(Layer.succeed(DatabaseCacheEnvironment, ConfigProvider.fromUnknown({ XDG_CACHE_HOME: home }))),
      ),
    ).toBeNull();
    for (const settings of [
      { ONTOS_ANALYSIS_CACHE: 'true' },
      { CI: '1' },
      { CI: '' },
      { GITHUB_ACTIONS: 'true' },
      { GITHUB_ACTIONS: '' },
      { NAPI_RS_NATIVE_LIBRARY_PATH: '/custom/parser.node' },
      { NAPI_RS_FORCE_WASI: 'true' },
      { NAPI_RS_WASI_FLAVOR: 'custom' },
    ]) {
      expect(yield* scan.pipe(Effect.provide(cacheConfig(home, settings)))).toBeNull();
    }
    expect(yield* fs.readDirectory(home)).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live('invalidates reuse when the installed Oxc visitor changes and bypasses an unreadable visitor', () =>
  Effect.gen(function* patchedVisitor() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const visitor = path.join(home, 'visitor.js');
    const file = path.join(home, 'index.ts');
    let calls = 0;
    const scan = cachedDatabaseRuntimeImports(home, new Map([[file, "import 'example';"]]), () => {
      calls += 1;
      return new Set(['example']);
    }).pipe(
      Effect.provide(cacheConfig(home)),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFile: (location) => fs.readFile(path.basename(location) === 'visitor.js' ? visitor : location),
      }),
    );
    yield* fs.writeFileString(visitor, 'original');
    yield* scan;
    yield* scan;
    expect(calls).toBe(1);
    yield* fs.writeFileString(visitor, 'patched');
    expect((yield* scan)?.get(file)).toEqual(['example']);
    expect(calls).toBe(2);
    yield* fs.remove(visitor);
    expect(yield* scan).toBeNull();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live('recomputes on corrupted entries, changed extractor code and inaccessible storage', () =>
  Effect.gen(function* invalidCache() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const file = path.join(home, 'index.ts');
    const sources = new Map([[file, "import 'node:fs';"]]);
    let calls = 0;
    const scan = cachedDatabaseRuntimeImports(home, sources, () => {
      calls += 1;
      return new Set(['node:fs']);
    });
    const check = scan.pipe(Effect.provide(cacheConfig(home)));
    yield* check;
    const cache = path.join(home, 'ontos', 'analysis', 'database-runtime-imports');
    const original = yield* fs.readFileString(cache);
    for (const invalid of ['truncated', original.replace('node:fs', 'node:path')]) {
      yield* fs.writeFileString(cache, invalid);
      expect((yield* check)?.get(file)).toEqual(['node:fs']);
    }
    expect(calls).toBe(3);
    const changed = yield* cachedDatabaseRuntimeImports(home, sources, () => new Set(['node:http'])).pipe(
      Effect.provide(cacheConfig(home)),
    );
    expect(changed?.get(file)).toEqual(['node:http']);
    yield* fs.writeFileString(file, 'blocked');
    expect((yield* scan.pipe(Effect.provide(cacheConfig(file))))?.get(file)).toEqual(['node:fs']);
    expect(yield* fs.readFileString(file)).toBe('blocked');
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live('resolves cached specifiers against current package exports and available sources', () =>
  Effect.gen(function* resolveCachedImports() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const file = path.join(root, 'consumer.ts');
    const first = path.join(root, 'first.ts');
    const second = path.join(root, 'second.ts');
    const sources = new Map([
      [file, "import 'example'; import type { Foo } from './first.ts'; process.getBuiltinModule('http');"],
      [first, 'export type Foo = string;'],
      [second, 'export const value = 2;'],
    ]);
    const resolveImports = (target: string) =>
      buildNativeSqlRuntimeProofEnvironment(
        root,
        sources,
        new Map([[path.join(root, 'package.json'), JSON.stringify({ exports: { '.': target }, name: 'example' })]]),
      ).pipe(
        Effect.provide(cacheConfig(root)),
        Effect.map((environment) => environment.imports.get(file)),
      );
    const initial = yield* resolveImports('./first.ts');
    expect(initial?.get('example')).toEqual({ file: first, kind: 'module' });
    const updated = yield* resolveImports('./second.ts');
    expect(updated?.get('example')).toEqual({ file: second, kind: 'module' });
    expect(updated?.get('node:http')).toEqual({ kind: 'other-native' });
    expect(updated?.has('./first.ts')).toBe(false);
    sources.delete(second);
    expect((yield* resolveImports('./second.ts'))?.has('example')).toBe(false);
  }).pipe(Effect.provide(NodeServices.layer)),
);
