import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { contentManifest } from '../../vertical.manifest.ts';

const ownerRoot = fileURLToPath(new URL('../../', import.meta.url));
const contractsRoot = fileURLToPath(new URL('../../../../packages/content-contracts/', import.meta.url));

/** The owner and the published contracts of an owner Content must stay independent of. */
const FORBIDDEN_PACKAGE =
  /^@app\/(?:pricing|availability|assortment|inventory|catalog|privacy)(?:-contracts)?(?:\/|$)/u;
const FORBIDDEN_MODULE_IDS = [
  'commerce.pricing',
  'commerce.availability',
  'commerce.assortment',
  'commerce.inventory',
  'commerce.catalog',
  'privacy.core',
];

const DependenciesSchema = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.Record(Schema.String, Schema.String),
    devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
);

const declaredDependencies = (root: string): readonly string[] => {
  const manifest = Schema.decodeUnknownSync(DependenciesSchema)(readFileSync(path.join(root, 'package.json'), 'utf-8'));
  return Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
};

/** The contracts package has no `src` until its first published schema; an absent directory imports nothing. */
const sourceEntries = (directory: string) =>
  existsSync(directory) ? readdirSync(directory, { recursive: true, withFileTypes: true }) : [];

const importedPackages = (directory: string): readonly string[] =>
  sourceEntries(directory)
    .filter((entry) => entry.isFile() && /\.m?ts$/u.test(entry.name))
    .flatMap((entry) => [
      ...readFileSync(path.join(entry.parentPath, entry.name), 'utf-8').matchAll(
        /(?:from|import\()\s*['"](?<specifier>@app\/[^'"]+)['"]/gu,
      ),
    ])
    .map((match) => match.groups?.['specifier'] ?? '');

/**
 * Content grants no price, availability, assortment, stock or privacy statement and never calls Catalog, so neither the
 * deployment nor its published contracts may depend on one of those owners at run time.
 */
describe('Content owner dependency guard', () => {
  it('declares and imports no Pricing, Availability, Assortment, Inventory, Catalog or Privacy package', () => {
    const used = [
      ...declaredDependencies(ownerRoot),
      ...declaredDependencies(contractsRoot),
      ...['api', 'shared', 'src', 'scripts'].flatMap((directory) => importedPackages(path.join(ownerRoot, directory))),
      ...importedPackages(path.join(contractsRoot, 'src')),
    ];
    expect(used).toContain('@app/core-runtime');
    expect(used.filter((name) => FORBIDDEN_PACKAGE.test(name))).toEqual([]);
  });

  it('declares no module requirement on those owners', () => {
    const requirements = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(contentManifest.requirements ?? {});
    expect(FORBIDDEN_MODULE_IDS.filter((moduleId) => requirements.includes(moduleId))).toEqual([]);
  });
});
