import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

/**
 * Drizzle ORM and Drizzle Kit move as one cohort: every owner must resolve the same Drizzle version for its runtime and
 * its migration tooling, or snapshots and executors drift between owners. Better Auth and the `@better-auth/*` plugins
 * that share its release version move together the same way (`@better-auth/utils` is versioned independently).
 */
const appRoot = path.resolve(import.meta.dirname, '../..');
const COHORTS = {
  'better-auth': new Set(['better-auth', '@better-auth/api-key']),
  drizzle: new Set(['drizzle-orm', 'drizzle-kit']),
} as const satisfies Readonly<Record<string, ReadonlySet<string>>>;
/** An exact semver version: no range, dist-tag, `catalog:`, `workspace:` or `npm:` alias. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[\dA-Za-z.-]+)?(?:\+[\dA-Za-z.-]+)?$/u;

const Dependencies = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));
const ManifestSchema = Schema.Struct({
  dependencies: Dependencies,
  devDependencies: Dependencies,
  optionalDependencies: Dependencies,
  peerDependencies: Dependencies,
});
type Manifest = typeof ManifestSchema.Type;
const WorkspaceSchema = Schema.Struct({ packages: Schema.Array(Schema.String) });

/** The root manifest and every tracked manifest the pnpm workspace globs select. */
const workspaceManifests = (): Readonly<Record<string, Manifest>> => {
  const { packages } = Schema.decodeUnknownSync(WorkspaceSchema)(
    parse(readFileSync(path.join(appRoot, 'pnpm-workspace.yaml'), 'utf-8')),
  );
  const files = execFileSync(
    '/usr/bin/git',
    ['ls-files', '-z', '--', 'package.json', ...packages.map((glob) => `:(glob)${glob}/package.json`)],
    { cwd: appRoot, encoding: 'utf-8' },
  )
    .split('\0')
    .filter((file) => file !== '');
  return Object.fromEntries(
    files.map((file) => [
      path.dirname(file),
      Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(readFileSync(path.join(appRoot, file), 'utf-8')),
    ]),
  );
};

/** Every cohort declaration that is not an exact version or differs from the rest of its cohort. */
const cohortViolations = (manifests: Readonly<Record<string, Manifest>>): Readonly<Record<string, readonly string[]>> =>
  Object.fromEntries(
    Object.entries(COHORTS).flatMap(([cohort, members]) => {
      const declarations = Object.entries(manifests).flatMap(([directory, manifest]) =>
        [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies]
          .flatMap((group) => Object.entries(group ?? {}))
          .filter(([name]) => members.has(name))
          .map(([name, version]) => ({ declaration: `${directory} ${name}@${version}`, version })),
      );
      const versions = new Set(declarations.map(({ version }) => version));
      const split = versions.size > 1 || declarations.some(({ version }) => !EXACT_VERSION.test(version));
      return split ? [[cohort, declarations.map(({ declaration }) => declaration).toSorted()]] : [];
    }),
  );

it('pins one exact Drizzle version and one exact Better Auth version across every workspace manifest', () => {
  const manifests = workspaceManifests();
  expect(Object.keys(manifests)).toContain('verticals/party-registry');
  expect(cohortViolations(manifests)).toEqual({});
});

it('reports a split cohort and a cohort member hidden behind a range or catalog', () => {
  expect(
    cohortViolations({
      'apps/shell-super-app': { dependencies: { '@better-auth/api-key': 'catalog:', 'better-auth': '1.7.23' } },
      'packages/core-runtime': {
        dependencies: { 'drizzle-orm': '1.0.0-rc.5' },
        devDependencies: { 'drizzle-kit': '1.0.0-rc.6' },
      },
      'verticals/tax': { dependencies: { '@better-auth/utils': '0.5.1', 'drizzle-orm': '^1.0.0-rc.5' } },
    }),
  ).toEqual({
    'better-auth': ['apps/shell-super-app @better-auth/api-key@catalog:', 'apps/shell-super-app better-auth@1.7.23'],
    drizzle: [
      'packages/core-runtime drizzle-kit@1.0.0-rc.6',
      'packages/core-runtime drizzle-orm@1.0.0-rc.5',
      'verticals/tax drizzle-orm@^1.0.0-rc.5',
    ],
  });
});
