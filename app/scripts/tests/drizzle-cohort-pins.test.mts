import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

/**
 * Drizzle ORM, Drizzle Kit and Better Auth move as one cohort: every owner must resolve the same Drizzle version for
 * its runtime, its migration tooling and the Better Auth adapter, or snapshots and executors drift between owners.
 */
const appRoot = path.resolve(import.meta.dirname, '../..');
const WORKSPACE_PARENTS = ['apps', 'packages', 'verticals'] as const;
const COHORTS = {
  'better-auth': (name: string) => name === 'better-auth' || name.startsWith('@better-auth/'),
  drizzle: (name: string) => name === 'drizzle-orm' || name === 'drizzle-kit',
} as const;

const Dependencies = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));
const ManifestSchema = Schema.Struct({
  dependencies: Dependencies,
  devDependencies: Dependencies,
  optionalDependencies: Dependencies,
  peerDependencies: Dependencies,
});
type Manifest = typeof ManifestSchema.Type;

const manifestDirectories = (): readonly string[] => [
  '.',
  ...WORKSPACE_PARENTS.flatMap((parent) =>
    readdirSync(path.join(appRoot, parent), { withFileTypes: true }).flatMap((entry) => {
      const directory = `${parent}/${entry.name}`;
      return entry.isDirectory() && readdirSync(path.join(appRoot, directory)).includes('package.json')
        ? [directory]
        : [];
    }),
  ),
];

const readManifest = (directory: string): Manifest =>
  Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(
    readFileSync(path.join(appRoot, directory, 'package.json'), 'utf-8'),
  );

/** Returns every cohort that declares more than one version, with each declaring manifest. */
const splitCohorts = (manifests: Readonly<Record<string, Manifest>>): Readonly<Record<string, readonly string[]>> =>
  Object.fromEntries(
    Object.entries(COHORTS).flatMap(([cohort, member]) => {
      const declarations = Object.entries(manifests).flatMap(([directory, manifest]) =>
        [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies]
          .flatMap((group) => Object.entries(group ?? {}))
          .filter(([name, version]) => member(name) && !version.startsWith('workspace:'))
          .map(([name, version]) => `${directory} ${name}@${version}`),
      );
      const versions = new Set(declarations.map((declaration) => declaration.slice(declaration.lastIndexOf('@') + 1)));
      return versions.size > 1 ? [[cohort, declarations.toSorted()]] : [];
    }),
  );

it('pins one Drizzle version and one Better Auth version across every workspace manifest', () => {
  const manifests = Object.fromEntries(manifestDirectories().map((directory) => [directory, readManifest(directory)]));
  expect(Object.keys(manifests).length).toBeGreaterThan(1);
  expect(splitCohorts(manifests)).toEqual({});
});

it('reports a manifest that bumps drizzle-kit without drizzle-orm', () => {
  expect(
    splitCohorts({
      'packages/core-runtime': {
        dependencies: { 'drizzle-orm': '1.0.0-rc.5' },
        devDependencies: { 'drizzle-kit': '1.0.0-rc.6' },
      },
    }),
  ).toEqual({
    drizzle: ['packages/core-runtime drizzle-kit@1.0.0-rc.6', 'packages/core-runtime drizzle-orm@1.0.0-rc.5'],
  });
});
