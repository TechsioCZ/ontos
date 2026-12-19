import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { coreOperations } from '@app/core-runtime/sdk/core';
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

const sourceFile = (file: string) => ({ file, source: readFileSync(file, 'utf-8') });

const filesNamed = (directory: string, name: RegExp) =>
  sourceEntries(directory)
    .filter((entry) => entry.isFile() && name.test(entry.name))
    .map((entry) => sourceFile(path.join(entry.parentPath, entry.name)));

const sourceFiles = (directory: string) => filesNamed(directory, /\.m?ts$/u);

const importsOf = ({ source }: { readonly source: string }): readonly string[] =>
  [...source.matchAll(/(?:from|import\(|^import)\s*['"](?<specifier>[^'"]+)['"]/gmu)].map(
    (match) => match.groups?.['specifier'] ?? '',
  );

/** Everything the deployment and its published contracts run or ship. */
const deliveredSources = [
  ...['api', 'shared', 'src', 'scripts'].flatMap((directory) => sourceFiles(path.join(ownerRoot, directory))),
  ...sourceFiles(path.join(contractsRoot, 'src')),
  ...['vertical.manifest.ts', 'vertical.registration.ts', 'vertical.runtime-declaration.ts'].map((name) =>
    sourceFile(path.join(ownerRoot, name)),
  ),
];

const importedPackages = deliveredSources.flatMap(importsOf).filter((specifier) => specifier.startsWith('@app/'));

/** Catalog's identity schemas, which state which Product, Variant or Category is meant and can do nothing else. */
const CATALOG_IDENTITY_SCHEMAS = new Set([
  '@app/catalog-selection-contracts/catalog-resource-reference',
  '@app/catalog-selection-contracts/resources/product',
  '@app/catalog-selection-contracts/resources/variant',
]);

const CATALOG_SCHEMA = /pgSchema\(\s*['"]catalog/iu;
/** A statement keyword followed by a table of Catalog's schema. */
const CATALOG_STATEMENT = /\b(?:from|join|into|update|references|truncate|table)\s+"?catalog"?\./iu;

/**
 * Content grants no price, availability, assortment, stock or privacy statement and never calls Catalog, so neither the
 * deployment nor its published contracts may depend on one of those owners at run time.
 */
describe('Content owner dependency guard', () => {
  it('declares and imports no Pricing, Availability, Assortment, Inventory, Catalog or Privacy package', () => {
    const used = [...declaredDependencies(ownerRoot), ...declaredDependencies(contractsRoot), ...importedPackages];
    expect(used).toContain('@app/core-runtime');
    expect(used.filter((name) => FORBIDDEN_PACKAGE.test(name))).toEqual([]);
  });

  it('takes only identity schemas from Catalog, so no code of it can call Catalog or write its facts', () => {
    const fromCatalog = importedPackages.filter((specifier) => specifier.includes('catalog'));
    const foreignPaths = deliveredSources.flatMap(({ file, source }) =>
      importsOf({ source })
        .filter((specifier) => specifier.startsWith('.'))
        .map((specifier) => path.resolve(path.dirname(file), specifier))
        .filter((target) => /\/verticals\/(?!content\/)/u.test(target)),
    );
    // Content keeps its tables in its own schema and states no statement against Catalog's, in code or in a migration.
    // A call spelled as a plain address string is not recognised here: only the package rule above stands against it.
    const migrations = filesNamed(path.join(ownerRoot, 'drizzle'), /\.sql$/u);
    const catalogStatements = [...deliveredSources, ...migrations].filter(
      ({ source }) => CATALOG_SCHEMA.test(source) || CATALOG_STATEMENT.test(source),
    );

    expect(migrations.length).toBeGreaterThan(0);
    expect(new Set(fromCatalog)).toEqual(CATALOG_IDENTITY_SCHEMAS);
    expect(foreignPaths).toEqual([]);
    expect(catalogStatements.map(({ file }) => file)).toEqual([]);
  });

  /*
   * Content asks Core Media one thing, whether the placed assets are Current, through the one operation Core admits a
   * Content caller to. So exactly one requirement is declared, exactly these files name that operation, and nothing
   * else of Core Media is declared, imported or imitated.
   */
  it('declares and makes exactly one Core Media call, the current-asset read', () => {
    const { provider, route } = coreOperations.assetCurrent;
    const spellings = [
      '@app/core-runtime/sdk/core',
      'core.media.api.asset-current',
      'core.media.asset-current',
      '/core/operations/asset-current',
      'assetCurrent',
    ];
    const spelled = ({ source }: { readonly source: string }) => spellings.filter((name) => source.includes(name));
    // Were Core to rename the operation, these spellings would no longer be its own and the guard would see nothing.
    expect(route).toMatchObject({ path: '/core/operations/asset-current' });
    expect(provider.entrypointKey).toBe('core.media.api.asset-current');

    expect(
      deliveredSources
        .filter((source) => spelled(source).length > 0)
        .map(({ file }) => path.relative(ownerRoot, file))
        .toSorted(),
    ).toEqual([
      'src/api/content-media-current.read.ts',
      'src/integrations/core-media-owner.ts',
      'vertical.runtime-declaration.ts',
    ]);
    // The route is Core's: no source of Content spells an address of Core Media itself.
    expect(deliveredSources.filter(({ source }) => source.includes('/core/')).map(({ file }) => file)).toEqual([]);
    // Beside that call, the only thing Content takes from Core Media is the identity of an asset.
    expect(new Set(importedPackages.filter((specifier) => /media-asset|asset-current/u.test(specifier)))).toEqual(
      new Set(['@app/core-runtime/resources/media-asset']),
    );
    expect(
      contentManifest.requirements?.operations
        .filter(({ provider: asked }) => asked.moduleId.startsWith('core.'))
        .map(({ callers, key, provider: asked }) => ({ asked, callers, key })),
    ).toEqual([
      {
        asked: { ...provider },
        callers: [{ kind: 'person', legalEntityScope: 'subject' }],
        key: 'commerce.content.requirement.core-media-current',
      },
    ]);
    expect(contentManifest.publicSurface.shellContributions.mediaAttachments).toEqual([]);
    expect(Object.keys(contentManifest.publicSurface.api).filter((name) => name.includes('media'))).toEqual([
      'content-media-current',
    ]);
  });

  /*
   * Content asks Storefront Registry one thing, whether a Storefront is Current for a channel, through the one read the
   * owner admits a Content caller to. So it depends on that published contract only, exactly these files can make the
   * call, and each consuming operation declares its own requirement.
   */
  it('declares and makes exactly one Storefront Registry call, the current Storefront application read', () => {
    const published = '@app/storefront-registry-contracts/current-storefront-application';
    const spellings = [
      'commerce.storefront-registry.api.',
      '/reads/current-storefront-application',
      '/reads/verify-current-storefront-application',
      'current-storefront-application/client',
      'currentStorefrontApplicationOperation',
      'verify-current-storefront-application',
    ];
    const spelled = ({ source }: { readonly source: string }) => spellings.some((name) => source.includes(name));

    expect(
      deliveredSources
        .filter(spelled)
        .map(({ file }) => path.relative(ownerRoot, file))
        .toSorted(),
    ).toEqual([
      'src/api/content-changes.read.ts',
      'src/api/content-media-current.read.ts',
      'src/api/published-content-set.read.ts',
      'src/api/published-content.read.ts',
      'src/integrations/storefront-context-verifier.ts',
      'vertical.runtime-declaration.ts',
    ]);
    // Never the owner's deployment, tables or services: its published contract and generated client only.
    expect(new Set(importedPackages.filter((specifier) => specifier.includes('storefront-registry')))).toEqual(
      new Set([published, `${published}/client`]),
    );
    expect(
      contentManifest.requirements?.operations
        .filter(({ provider }) => provider.moduleId === 'commerce.storefront-registry')
        .map(({ callers, entrypointKey, key, provider }) => ({ callers, entrypointKey, key, provider })),
    ).toEqual(
      [
        ['commerce.content.change-selection', 'change-selection'],
        ['commerce.content.api.content-changes', 'content-changes'],
        ['commerce.content.api.content-media-current', 'content-media'],
        ['commerce.content.api.published-content', 'published-content'],
        ['commerce.content.api.published-content-set', 'published-content-set'],
      ].map(([entrypointKey, name]) => ({
        // The requester themselves, with no company: Content's records carry none. The reads Channel Publication's build
        // is admitted to also ask as that registered build.
        callers: [
          { kind: 'person', legalEntityScope: 'tenant' },
          ...(['content-changes', 'published-content', 'published-content-set'].includes(name ?? '')
            ? [
                {
                  declarationKey: 'commerce.storefront-registry.storefront-application.read-current',
                  kind: 'registered',
                  legalEntityScope: 'tenant',
                  pinPrincipal: false,
                },
              ]
            : []),
        ],
        entrypointKey,
        key: `commerce.content.requirement.${name}-storefront-current`,
        provider: {
          entrypointKey: 'commerce.storefront-registry.api.current-storefront-application',
          moduleId: 'commerce.storefront-registry',
          schemaVersion: '1',
        },
      })),
    );
  });

  it('declares no module requirement on those owners', () => {
    const requirements = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(contentManifest.requirements ?? {});
    expect(FORBIDDEN_MODULE_IDS.filter((moduleId) => requirements.includes(moduleId))).toEqual([]);
  });
});
