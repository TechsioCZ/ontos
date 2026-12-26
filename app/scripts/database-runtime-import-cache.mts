import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

import { Config, ConfigProvider, Context, Effect, FileSystem, Option, Path, Schema } from 'effect';
import effectPackage from 'effect/package.json' with { type: 'json' };
import parserPackage from 'oxc-parser/package.json' with { type: 'json' };

// The presence of a CI marker disables local reuse even when its value is empty.
export const DatabaseCacheEnvironment = Context.Reference<ConfigProvider.ConfigProvider>(
  'ontos/DatabaseCacheEnvironment',
  { defaultValue: () => ConfigProvider.fromEnv({ preserveEmptyStrings: true }) },
);

const settings = Config.all({
  cacheHome: Config.String('XDG_CACHE_HOME').pipe(Config.withDefault('')),
  ci: Config.option(Config.String('CI')),
  enabled: Config.String('ONTOS_ANALYSIS_CACHE').pipe(Config.withDefault('')),
  forceWasi: Config.option(Config.String('NAPI_RS_FORCE_WASI')),
  githubActions: Config.option(Config.String('GITHUB_ACTIONS')),
  home: Config.String('HOME').pipe(Config.withDefault('')),
  nativeLibrary: Config.option(Config.String('NAPI_RS_NATIVE_LIBRARY_PATH')),
  wasiFlavor: Config.option(Config.String('NAPI_RS_WASI_FLAVOR')),
});

const Entries = Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.Array(Schema.String)])));
const decode = Schema.decodeUnknownOption(Entries);

type ExtractImports = (file: string, source: string) => ReadonlySet<string>;

// The workspace patches Oxc's visitor without changing its package version.
// Read the installed implementation so different worktree installs cannot share stale results.
const extractorIdentity = (extract: ExtractImports) =>
  Effect.gen(function* fingerprintRuntimeImports() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entry = yield* Effect.try(() => createRequire(import.meta.url).resolve('oxc-parser'));
    const visitor = yield* fs.readFile(path.join(path.dirname(entry), 'visit', 'visitor.js'));
    return createHash('sha256')
      .update(
        [
          'v1',
          process.version,
          process.platform,
          process.arch,
          parserPackage.version,
          effectPackage.version,
          extract.toString(),
        ].join('\0'),
      )
      .update('\0')
      .update(visitor)
      .digest('hex');
  });

const checksum = (identity: string, body: string): string =>
  createHash('sha256').update(identity).update(body).digest('hex');

const readEntries = (file: string, identity: string) =>
  Effect.gen(function* readRuntimeImports() {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''));
    const separator = text.indexOf('\n');
    const body = text.slice(separator + 1);
    if (separator === -1 || text.slice(0, separator) !== checksum(identity, body)) {
      return new Map<string, readonly string[]>();
    }
    return new Map(Option.getOrElse(decode(body), () => []));
  });

const publish = (file: string, identity: string, entries: ReadonlyMap<string, readonly string[]>) =>
  Effect.gen(function* publishRuntimeImports() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const body = yield* Schema.encodeEffect(Entries)([...entries]);
    yield* fs.makeDirectory(path.dirname(file), { mode: 0o700, recursive: true });
    const temporary = `${file}.${randomUUID()}`;
    yield* fs.writeFileString(temporary, `${checksum(identity, body)}\n${body}`, { mode: 0o600 }).pipe(
      Effect.andThen(fs.rename(temporary, file)),
      Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
    );
  }).pipe(Effect.ignore);

// Keep one bounded, atomically replaced index across worktrees. A concurrent writer
// can evict an entry, but every lookup still needs the current filename and source.
export const cachedDatabaseRuntimeImports = (
  root: string,
  sources: ReadonlyMap<string, string>,
  extract: ExtractImports,
) =>
  Effect.gen(function* cachedRuntimeImports() {
    const environment = yield* DatabaseCacheEnvironment;
    const config = yield* settings.parse(environment).pipe(Effect.orElseSucceed(() => null));
    if (
      config?.enabled !== '1' ||
      [config.ci, config.githubActions, config.nativeLibrary, config.forceWasi, config.wasiFlavor].some(Option.isSome)
    ) {
      return null;
    }
    const path = yield* Path.Path;
    const home = path.isAbsolute(config.cacheHome) ? config.cacheHome : path.join(config.home, '.cache');
    if (!path.isAbsolute(home)) {
      return null;
    }
    const cache = path.join(home, 'ontos', 'analysis', 'database-runtime-imports');
    const identity = yield* extractorIdentity(extract).pipe(Effect.option);
    if (Option.isNone(identity)) {
      return null;
    }
    const previous = yield* readEntries(cache, identity.value);
    const current = new Map<string, readonly string[]>();
    const imports = new Map<string, readonly string[]>();
    let changed = false;
    for (const [file, source] of sources) {
      // Oxc infers syntax and declaration mode from the filename. Keep the worktree root out.
      const key = createHash('sha256').update(path.relative(root, file)).update('\0').update(source).digest('hex');
      const hit = previous.get(key);
      const specifiers = hit ?? [...extract(file, source)];
      changed ||= hit === undefined;
      current.set(key, specifiers);
      imports.set(file, specifiers);
    }
    if (changed || previous.size !== current.size) {
      yield* publish(cache, identity.value, current);
    }
    return imports;
  });
