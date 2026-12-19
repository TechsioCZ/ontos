import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Schema } from 'effect';

export const appRoot = fileURLToPath(new URL('../../../../', import.meta.url));

// oxlint-disable-next-line sonarjs/super-linear-regex -- Import statements are line-anchored; the lazy span only reaches the next quote; expires: 2027-03-31.
const importFrom = /^\s*(?:import|export)\s+(?!type\s)[^'";]*\bfrom\s*['"](?<spec>[^'"]+)['"]/gmu;
// oxlint-disable-next-line sonarjs/super-linear-regex -- Side-effect imports have a fixed short shape and stop at the first quote; expires: 2027-03-31.
const importSideEffect = /^\s*import\s*['"](?<spec>[^'"]+)['"]/gmu;
const importDynamic = /\bimport\(\s*['"](?<spec>[^'"]+)['"]\s*\)/gu;
const parsedExtension = /\.(?:ts|tsx|mts)$/u;
const appSpecifier = /^@app\/(?<name>[^/]+)(?:\/(?<sub>.+))?$/u;

const ExportTargetSchema = Schema.Union([
  Schema.String,
  Schema.Struct({
    default: Schema.optional(Schema.String),
    import: Schema.optional(Schema.String),
  }),
]);
type ExportTarget = typeof ExportTargetSchema.Type;

const PackageManifestSchema = Schema.Struct({
  exports: Schema.optional(Schema.Record(Schema.String, ExportTargetSchema)),
  name: Schema.optional(Schema.String),
});
type PackageManifest = typeof PackageManifestSchema.Type;

interface AppPackage {
  readonly directory: string;
  readonly exports: Readonly<Record<string, ExportTarget>>;
}

const isString = Schema.is(Schema.String);

const packageDirectories = ['packages', 'verticals', 'apps'].map((name) => path.join(appRoot, name));
let appPackages: ReadonlyMap<string, AppPackage> | undefined;

const readPackage = (base: string, directory: string): readonly [string, AppPackage] | undefined => {
  const fullPath = path.join(base, directory);
  const manifestPath = path.join(fullPath, 'package.json');
  if (!existsSync(manifestPath)) {
    return undefined;
  }
  const manifest: PackageManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackageManifestSchema))(
    readFileSync(manifestPath, 'utf-8'),
  );
  if (manifest.name === undefined || manifest.exports === undefined) {
    return undefined;
  }
  return [manifest.name, { directory: fullPath, exports: manifest.exports }];
};

const readAppPackages = (): ReadonlyMap<string, AppPackage> => {
  if (appPackages !== undefined) {
    return appPackages;
  }
  appPackages = new Map(
    packageDirectories
      .filter((base) => existsSync(base))
      .flatMap((base) => readdirSync(base).map((directory) => readPackage(base, directory)))
      .filter((entry): entry is readonly [string, AppPackage] => entry !== undefined),
  );
  return appPackages;
};

const exportTarget = (value: ExportTarget | undefined): string | undefined => {
  if (value === undefined || isString(value)) {
    return value;
  }
  return value.import ?? value.default;
};

const resolveAppSpecifier = (spec: string): string | undefined => {
  const match = appSpecifier.exec(spec)?.groups;
  if (match?.['name'] === undefined) {
    return undefined;
  }
  const pkg = readAppPackages().get(`@app/${match['name']}`);
  if (pkg === undefined) {
    return undefined;
  }
  const target = exportTarget(pkg.exports[match['sub'] === undefined ? '.' : `./${match['sub']}`]);
  return target === undefined ? undefined : path.resolve(pkg.directory, target);
};

const specifiers = (source: string): readonly string[] =>
  [importFrom, importSideEffect, importDynamic].flatMap((pattern) =>
    [...source.matchAll(pattern)].flatMap((match) =>
      match.groups?.['spec'] === undefined ? [] : [match.groups['spec']],
    ),
  );

const resolveSpecifier = (importer: string, spec: string): string | undefined => {
  if (spec.startsWith('node:')) {
    return undefined;
  }
  if (spec.startsWith('.')) {
    const resolved = path.resolve(path.dirname(importer), spec);
    return existsSync(resolved) ? resolved : undefined;
  }
  return resolveAppSpecifier(spec);
};

export const staticImportGraph = (entries: readonly string[]): ReadonlyMap<string, string | undefined> => {
  const graph = new Map<string, string | undefined>();
  const queue: string[] = [];
  for (const entry of entries) {
    const absolute = path.resolve(entry);
    if (graph.has(absolute)) {
      continue;
    }
    graph.set(absolute, undefined);
    queue.push(absolute);
  }
  while (queue.length > 0) {
    const importer = queue.shift();
    if (importer === undefined || !parsedExtension.test(importer)) {
      continue;
    }
    for (const spec of specifiers(readFileSync(importer, 'utf-8'))) {
      const resolved = resolveSpecifier(importer, spec);
      if (resolved === undefined || graph.has(resolved)) {
        continue;
      }
      graph.set(resolved, importer);
      queue.push(resolved);
    }
  }
  return graph;
};

export const importChain = (graph: ReadonlyMap<string, string | undefined>, file: string): readonly string[] => {
  const chain: string[] = [];
  let current: string | undefined = file;
  while (current !== undefined) {
    chain.unshift(path.relative(appRoot, current));
    current = graph.get(current);
  }
  return chain;
};
