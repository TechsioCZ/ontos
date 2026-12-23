import { Cause, Effect, Exit } from 'effect';
import { mkdir, readFile, realpath, symlink } from 'node:fs/promises';
import path from 'node:path';
import { createModuleGraph } from '@modern-js/code-tools/microvertical-api-boundary';
import { expect, it } from 'effect-rstest';
import {
  APP_PACKAGE_LINK_DIRECTORY,
  BOUNDARY_FIXTURE_SHELL_ID,
  BOUNDARY_FIXTURE_SHELL_PATH,
  BOUNDARY_FIXTURE_TOPOLOGY,
  CATALOG_QUANTITY_CONTRACT,
  CORE_RUNTIME_PATH,
  FOREIGN_PRIVATE_DIAGNOSTIC,
  INVENTORY_DEPLOYMENT_ID,
  INVENTORY_PACKAGE_SPECIFIER,
  INVENTORY_VERTICAL_PATH,
  PARTY_API_CLIENT_SPECIFIER,
  PARTY_CLIENT_SOURCE_PATH,
  PARTY_DEPLOYMENT_ID,
  PARTY_MODULE_ID,
  PARTY_VERTICAL_PATH,
  PRIVACY_VERTICAL_PATH,
  SHARED_CONTRACTS_WORKSPACE_NAME,
  SHARED_CONTRACTS_WORKSPACE_PATH,
  SHELL_PACKAGE_JSON_PATH,
  SHELL_PACKAGE_SPECIFIER,
  VERTICALS_WORKSPACE_DECLARATION,
  WORKSPACE_DEPENDENCY_VERSION,
  WORKSPACE_MANIFEST_PATH,
  checkModuleEntrypointBoundaries,
  makeCatalogPublication,
  makeClientPublication,
  makeFixture,
  makeGovernedPublication,
  nativeClientSource,
  publicationFixture,
  readPricingSourceTree,
  write,
} from './module-entrypoint-boundaries.fixture.mts';

const shellManifest = (dependencies: readonly string[]) =>
  JSON.stringify({
    dependencies: Object.fromEntries(dependencies.map((name) => [name, WORKSPACE_DEPENDENCY_VERSION])),
    name: SHELL_PACKAGE_SPECIFIER,
  });

it.live('requires the native cached command client to use the exact Effect transforms in order', () =>
  Effect.gen(function* cachedCommandClient() {
    const root = yield* makeClientPublication(
      PARTY_DEPLOYMENT_ID,
      PARTY_MODULE_ID,
      path.basename(PARTY_CLIENT_SOURCE_PATH),
    );
    const client = `${PARTY_VERTICAL_PATH}/src/api/party-command-client.ts`;
    const pipeline = '.pipe(Effect.cached, Effect.runSync)';
    const source = `import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { ownerApi } from '../../shared/api.ts';
const partyCommandClient = makeEffectHttpApiClient(ownerApi)${pipeline};
export const createPartyWithAuthorization = () => partyCommandClient;`;
    yield* write(root, client, source);
    yield* write(
      root,
      `${PARTY_VERTICAL_PATH}/src/api/party-registry-client.ts`,
      `import { createPartyWithAuthorization } from './party-command-client.ts';
export { createPartyWithAuthorization };`,
    );
    const consumer = 'apps/shell-super-app/src/party-client-consumer.ts';
    yield* write(root, consumer, `import { createPartyWithAuthorization } from '${PARTY_API_CLIENT_SPECIFIER}';\n`);
    const valid = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.isSuccess(valid), Exit.isFailure(valid) ? Cause.pretty(valid.cause) : '').toBe(true);
    yield* write(root, client, source.replaceAll(pipeline, '.pipe(Effect.runSync, Effect.cached)'));
    const invalid = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.isFailure(invalid) ? Cause.pretty(invalid.cause) : '').toContain(consumer);
  }),
);

for (const [appId, moduleId, file, binding] of [
  [PARTY_DEPLOYMENT_ID, PARTY_MODULE_ID, path.basename(PARTY_CLIENT_SOURCE_PATH), 'privatePartyClientCallable'],
  ['privacy', 'privacy.core', 'privacy-client.ts', 'privatePrivacyClientCallable'],
  ['tax', 'commerce.tax', 'tax-client.ts', 'privateTaxClientCallable'],
  [
    'commerce-market-catalog',
    'commerce.market-catalog',
    'commerce-market-catalog-client.ts',
    'privateMarketClientCallable',
  ],
] as const) {
  it.live(`rejects a private callable beside the ${appId} typed client`, () =>
    Effect.gen(function* privateTypedClientCallable() {
      const root = yield* makeClientPublication(appId, moduleId, file);
      const clientFile = `verticals/${appId}/src/api/${file}`;
      yield* write(root, clientFile, `${nativeClientSource}\nexport const ${binding} = () => 'private';\n`);
      const consumer = `apps/shell-super-app/src/${appId}-client-consumer.ts`;
      yield* write(root, consumer, `import { ${binding} } from '@app/${appId}/api/client';\n`);
      const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
      const diagnostic = Exit.isFailure(result) ? Cause.pretty(result.cause) : '';
      expect(diagnostic).toContain(consumer);
      expect(diagnostic).toContain(clientFile);
    }),
  );
}

it.live('accepts public owner types beside a private Market client callable', () =>
  Effect.gen(function* marketClientTypes() {
    const root = yield* makeClientPublication(
      'commerce-market-catalog',
      'commerce.market-catalog',
      'commerce-market-catalog-client.ts',
    );
    yield* write(
      root,
      'verticals/commerce-market-catalog/shared/apis/eligible-market-tuples.ts',
      `import { Schema } from 'effect';
export const EligibleMarketTuplesRequestSchema = Schema.Struct({ market: Schema.String });
export const EligibleMarketTuplesResponseSchema = Schema.Struct({ eligible: Schema.Boolean });
export type EligibleMarketTuplesRequest = typeof EligibleMarketTuplesRequestSchema.Type;
export type EligibleMarketTuplesResponse = typeof EligibleMarketTuplesResponseSchema.Type;`,
    );
    yield* write(
      root,
      'verticals/commerce-market-catalog/src/api/commerce-market-catalog-client.ts',
      `${nativeClientSource}
export type { EligibleMarketTuplesRequest, EligibleMarketTuplesResponse } from '../../shared/apis/eligible-market-tuples.ts';
export const privateMarketClientCallable = () => 'private';`,
    );
    yield* write(
      root,
      'apps/shell-super-app/src/market-client-consumer.ts',
      "import type { EligibleMarketTuplesRequest, EligibleMarketTuplesResponse } from '@app/commerce-market-catalog/api/client';",
    );
    yield* checkModuleEntrypointBoundaries(root);
  }),
);

it.live('rejects a private callable beside a public API', () =>
  Effect.gen(function* privateApiCallable() {
    const root = yield* makeGovernedPublication();
    const apiFile = `${INVENTORY_VERTICAL_PATH}/shared/api.ts`;
    const source = yield* Effect.promise(() => readFile(path.join(root, apiFile), 'utf-8'));
    yield* write(root, apiFile, `${source}\nexport const privatePartyApiCallable = () => 'private';\n`);
    const consumer = 'apps/shell-super-app/src/party-api-consumer.ts';
    yield* write(root, consumer, `import { privatePartyApiCallable } from '${INVENTORY_PACKAGE_SPECIFIER}/api';\n`);
    const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    const diagnostic = Exit.isFailure(result) ? Cause.pretty(result.cause) : '';
    expect(diagnostic).toContain(consumer);
    expect(diagnostic).toContain(apiFile);
  }),
);

it.live('rejects an unverified transform in a published applicability schema', () =>
  Effect.gen(function* privacyApplicability() {
    const root = yield* publicationFixture(['privacy']);
    const policy = 'verticals/privacy/shared/domain/organization-business-applicability.ts';
    yield* write(
      root,
      'verticals/privacy/package.json',
      JSON.stringify({
        exports: {
          './api/organization-business-applicability': './shared/domain/organization-business-applicability.ts',
        },
        modernjs: { appId: 'privacy', ontosModule: { manifest: './vertical.manifest.ts', moduleId: 'privacy.core' } },
        name: '@app/privacy',
      }),
    );
    yield* write(
      root,
      'apps/shell-super-app/src/privacy-consumer.ts',
      "import * as Applicability from '@app/privacy/api/organization-business-applicability';",
    );
    const schema = `import { Schema } from 'effect';
const PrivacyIsoTimestampSchema = Schema.toEncoded(Schema.DateTimeUtcFromString);
export const ApplicabilitySchema = Schema.Struct({effectiveTo: PrivacyIsoTimestampSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded)});`;
    yield* write(root, policy, schema);
    yield* checkModuleEntrypointBoundaries(root);
    yield* write(root, policy, schema.replace('Schema.OptionFromNullOr', 'unverified'));
    const invalid = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.isFailure(invalid) ? Cause.pretty(invalid.cause) : '').toContain('organization-business-applicability');
  }),
);

const STOCK_LIST_LEAF = `${INVENTORY_VERTICAL_PATH}/shared/apis/stock-list.ts`;
const STOCK_LIST_OPERATION_DECLARATION = 'export const stockListOperation = moduleOperation({';
const STOCK_LIST_OPERATION_IMPORT = "import { stockListOperation } from '@app/inventory-stock/api/stock-list';\n";

for (const [name, rewrite, extraFiles, imported] of [
  [
    'other value export of the leaf',
    (leaf: string) => `${leaf}\nexport const stockListCallable = () => globalThis;\n`,
    [],
    "import { stockListCallable } from '@app/inventory-stock/api/stock-list';\n",
  ],
  [
    'operation reference from a leaf without the generated header',
    (leaf: string) =>
      `${leaf.replace('// @generated by OntOS Codesmith module-api v1\n', '')}\nexport const stockListCallable = () => globalThis;\n`,
    [],
    STOCK_LIST_OPERATION_IMPORT,
  ],
  [
    'operation reference re-exported from private code',
    (leaf: string) =>
      `${leaf.replace(STOCK_LIST_OPERATION_DECLARATION, 'const stockListOperationDraft = moduleOperation({')}\nexport { stockListOperation } from '../../src/api/stock-list-operation.ts';\n`,
    [
      [
        `${INVENTORY_VERTICAL_PATH}/src/api/stock-list-operation.ts`,
        "import { moduleOperation } from '@app/core-runtime/sdk';\nexport const stockListOperation = moduleOperation({ kind: 'read', path: '/reads/stock-list' });\n",
      ],
    ],
    STOCK_LIST_OPERATION_IMPORT,
  ],
  [
    'operation reference whose descriptor calls other code',
    (leaf: string) =>
      `${leaf.replace('request: StockListRequestSchema,', 'request: selectRequestSchema(),')}\nconst selectRequestSchema = () => globalThis as never;\n`,
    [],
    STOCK_LIST_OPERATION_IMPORT,
  ],
  [
    'operation reference whose descriptor has a getter',
    (leaf: string) => leaf.replace("moduleId: 'inventory.stock',", 'get moduleId() { return String(globalThis); },'),
    [],
    STOCK_LIST_OPERATION_IMPORT,
  ],
  [
    'operation reference built by a lookalike moduleOperation',
    (leaf: string) =>
      leaf.replace(
        "import { moduleOperation } from '@app/core-runtime/sdk';",
        "import { moduleOperation } from '../domain/lookalike-sdk.ts';",
      ),
    [
      [
        `${INVENTORY_VERTICAL_PATH}/shared/domain/lookalike-sdk.ts`,
        'export const moduleOperation = (descriptor: unknown) => ({ descriptor, authority: globalThis });\n',
      ],
    ],
    STOCK_LIST_OPERATION_IMPORT,
  ],
] as const) {
  it.live(`rejects invalid published module-api contract ${name}`, () =>
    Effect.gen(function* invalidModuleApiContract() {
      const root = yield* makeGovernedPublication();
      yield* write(
        root,
        `${CORE_RUNTIME_PATH}/src/sdk/index.ts`,
        'export const moduleOperation = (descriptor: unknown) => descriptor;',
      );
      yield* Effect.promise(() =>
        symlink(path.join(root, CORE_RUNTIME_PATH), path.join(root, APP_PACKAGE_LINK_DIRECTORY, 'core-runtime'), 'dir'),
      );
      const contract = yield* Effect.promise(() => readFile(path.join(root, STOCK_LIST_LEAF), 'utf-8'));
      const leaf = contract.replace(
        'export const StockListApi =',
        `import { moduleOperation } from '@app/core-runtime/sdk';
${STOCK_LIST_OPERATION_DECLARATION}
 kind: 'read', path: '/reads/stock-list',
 provider: { entrypointKey: 'inventory.stock.api.stock-list', moduleId: 'inventory.stock', schemaVersion: '1' },
 request: StockListRequestSchema, response: StockListResponseSchema,
});
export const StockListApi =`,
      );
      const rewritten = rewrite(leaf);
      expect(rewritten, name).not.toBe(leaf);
      yield* write(root, STOCK_LIST_LEAF, rewritten);
      for (const [file, source] of extraFiles) {
        yield* write(root, file, source);
      }
      const consumer = 'apps/shell-super-app/src/stock-operation-consumer.ts';
      yield* write(root, consumer, imported);
      const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
      const diagnostic = Exit.isFailure(result) ? Cause.pretty(result.cause) : name;
      if (Exit.isFailure(result)) {
        expect(diagnostic).toContain(consumer);
      }
      expect(Exit.isFailure(result), diagnostic).toBe(true);
    }),
  );
}

it.live('rejects foreign API contamination in a typed client delegate', () =>
  Effect.gen(function* foreignApiInPartyDelegate() {
    const root = yield* makeClientPublication(
      PARTY_DEPLOYMENT_ID,
      PARTY_MODULE_ID,
      path.basename(PARTY_CLIENT_SOURCE_PATH),
      ['privacy'],
    );
    yield* write(
      root,
      `${PRIVACY_VERTICAL_PATH}/package.json`,
      JSON.stringify({ exports: { './api': './shared/api.ts' }, name: '@app/privacy' }),
    );
    yield* write(
      root,
      `${PRIVACY_VERTICAL_PATH}/shared/api.ts`,
      "import { HttpApi } from 'effect/http-api'; export const privacyApi = HttpApi.make('PrivacyApi');",
    );
    const delegate = `${PARTY_VERTICAL_PATH}/src/api/party-registry-http-client.ts`;
    yield* write(
      root,
      `${PARTY_VERTICAL_PATH}/src/api/party-registry-client.ts`,
      `import { executePartyDetailWithAuthorization } from './party-registry-http-client.ts';
export { executePartyDetailWithAuthorization };`,
    );
    yield* write(
      root,
      delegate,
      `import { makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { privacyApi as partyRegistryApi } from '@app/privacy/api';
export const executePartyDetailWithAuthorization = () => makeEffectHttpApiClient(partyRegistryApi);`,
    );
    const graph = createModuleGraph();
    const binding = graph.resolve(graph.module(path.join(root, delegate)), 'partyRegistryApi', 'local');
    expect(binding?.kind).toBe('declaration');
    if (binding?.kind === 'declaration') {
      expect(binding.module.path).toBe(
        yield* Effect.promise(() => realpath(path.join(root, 'verticals/privacy/shared/api.ts'))),
      );
    }
    const consumer = 'apps/shell-super-app/src/party-client-consumer.ts';
    yield* write(
      root,
      consumer,
      `import { executePartyDetailWithAuthorization } from '${PARTY_API_CLIENT_SPECIFIER}';\n`,
    );
    const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.findErrorOption(result)).toMatchObject({ value: { _tag: 'ModuleEntrypointBoundaryError' } });
    if (Exit.isFailure(result)) {
      const diagnostic = Cause.pretty(result.cause);
      expect(diagnostic).toContain(consumer);
      expect(diagnostic).toContain(`${PARTY_VERTICAL_PATH}/src/api/party-registry-client.ts`);
    }
  }),
);

for (const throughSymlink of [false, true]) {
  it.live(`rejects a private governed client operation${throughSymlink ? ' through workspace symlink' : ''}`, () =>
    Effect.gen(function* governedClientSelection() {
      const root = yield* makeGovernedPublication();
      const file = `${INVENTORY_VERTICAL_PATH}/src/api/stock-list-client.ts`;
      const original = yield* Effect.promise(() => readFile(path.join(root, file), 'utf-8'));
      yield* write(root, file, `${original}\nexport const privateQuantityClientCallable = () => globalThis;\n`);
      const consumer = 'apps/shell-super-app/src/quantity-client-consumer.ts';
      yield* write(
        root,
        consumer,
        `import { privateQuantityClientCallable } from '${INVENTORY_PACKAGE_SPECIFIER}/api/stock-list-client';`,
      );
      const checkRoot = throughSymlink ? path.join(root, 'workspace-alias') : root;
      if (throughSymlink) {
        yield* Effect.promise(() => symlink(root, checkRoot, 'dir'));
      }
      const result = yield* Effect.exit(checkModuleEntrypointBoundaries(checkRoot));
      const diagnostic = Exit.isFailure(result) ? Cause.pretty(result.cause) : '';
      expect(diagnostic).toContain(consumer);
      expect(diagnostic).toContain(file);
    }),
  );
}

it.live('binds actual package Read clients to their package and the owner aggregate to owner reads only', () =>
  Effect.gen(function* actualPublishedPackageClient() {
    const root = yield* makeFixture();
    const workspace = path.resolve(import.meta.dirname, '../..');
    const owner = 'verticals/price-group-catalog';
    const contractPackage = 'packages/price-group-catalog-contracts';
    const packageName = '@app/price-group-catalog';
    yield* write(root, WORKSPACE_MANIFEST_PATH, VERTICALS_WORKSPACE_DECLARATION);
    yield* write(
      root,
      BOUNDARY_FIXTURE_TOPOLOGY,
      JSON.stringify({
        shell: { id: BOUNDARY_FIXTURE_SHELL_ID, path: BOUNDARY_FIXTURE_SHELL_PATH },
        verticals: [
          { id: INVENTORY_DEPLOYMENT_ID, path: INVENTORY_VERTICAL_PATH },
          { id: 'price-group-catalog', path: owner },
        ],
      }),
    );
    for (const folder of [owner, contractPackage, SHARED_CONTRACTS_WORKSPACE_PATH]) {
      const sources = yield* readPricingSourceTree(workspace, folder);
      for (const [file, source] of sources) {
        yield* write(root, file, source);
      }
    }
    const contractPackageName = '@app/price-group-catalog-contracts';
    yield* write(root, SHELL_PACKAGE_JSON_PATH, shellManifest([packageName, contractPackageName]));
    yield* Effect.promise(() => mkdir(path.join(root, APP_PACKAGE_LINK_DIRECTORY), { recursive: true }));
    for (const [name, folder] of [
      ['price-group-catalog', owner],
      ['price-group-catalog-contracts', contractPackage],
      [SHARED_CONTRACTS_WORKSPACE_NAME, SHARED_CONTRACTS_WORKSPACE_PATH],
    ] as const) {
      yield* Effect.promise(() =>
        symlink(path.join(root, folder), path.join(root, APP_PACKAGE_LINK_DIRECTORY, name), 'dir'),
      );
    }
    const aggregateFile = `${owner}/src/api/price-group-catalog-client.ts`;
    const aggregate = yield* Effect.promise(() => readFile(path.join(root, aggregateFile), 'utf-8'));
    yield* write(root, aggregateFile, `${aggregate}\nexport const unclaimedClientCallable = () => 'unclaimed';`);
    const consumer = 'apps/shell-super-app/src/published-package-client-consumer.ts';
    const packageClient = `import { executePriceGroupDefinitionWithAuthorization } from '${contractPackageName}/price-group-definition/client';\n`;
    for (const [source, allowed] of [
      [`import { executePriceGroupSourceAssociationsWithAuthorization } from '${packageName}/api/client';\n`, true],
      [packageClient, true],
      // The owner aggregate holds owner reads only: a package read is not reachable through it.
      [`import { executePriceGroupDefinitionWithAuthorization } from '${packageName}/api/client';\n`, false],
      [`import { unclaimedClientCallable } from '${packageName}/api/client';\n`, false],
    ] as const) {
      yield* write(root, consumer, source);
      const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
      expect(Exit.isSuccess(result), Exit.isFailure(result) ? Cause.pretty(result.cause) : source).toBe(allowed);
    }
    yield* write(root, consumer, packageClient);
    // A production import of a package read needs its contract package declared, as an import through the owner does.
    yield* write(root, SHELL_PACKAGE_JSON_PATH, shellManifest([packageName]));
    const undeclared = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.findErrorOption(undeclared)).toMatchObject({ value: { _tag: 'ModuleEntrypointBoundaryError' } });
    // So does one a CommonJS source makes.
    const commonJsConsumer = 'apps/shell-super-app/src/published-package-client-consumer.cjs';
    yield* write(root, consumer, '');
    yield* write(
      root,
      commonJsConsumer,
      `module.exports = () => import('${contractPackageName}/price-group-definition/client');\n`,
    );
    const undeclaredCommonJs = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.findErrorOption(undeclaredCommonJs)).toMatchObject({
      value: { _tag: 'ModuleEntrypointBoundaryError' },
    });
    yield* write(root, consumer, packageClient);
    yield* write(root, SHELL_PACKAGE_JSON_PATH, shellManifest([packageName, contractPackageName]));
    const packageFile = `${contractPackage}/package.json`;
    const metadata = yield* Effect.promise(() => readFile(path.join(root, packageFile), 'utf-8'));
    yield* write(root, packageFile, metadata.replace('pricing.price-group-catalog', 'foreign.owner'));
    expect(Exit.isFailure(yield* Effect.exit(checkModuleEntrypointBoundaries(root)))).toBe(true);
    yield* write(root, packageFile, metadata);
    const clientFile = `${contractPackage}/src/api/price-group-definition-client.ts`;
    const client = yield* Effect.promise(() => readFile(path.join(root, clientFile), 'utf-8'));
    const invalidClient = client.replace('operationGateway.invoke(', 'unownedGateway.invoke(');
    yield* write(root, clientFile, invalidClient);
    expect(Exit.isFailure(yield* Effect.exit(checkModuleEntrypointBoundaries(root)))).toBe(true);
  }),
);

for (const [variant, addition, privateSelection] of [
  ['private callable', '\nexport const privateQuantityDispatch = () => globalThis;\n', true],
  [
    'eager namespace mutation',
    '\nconst schemaAlias = Schema; Object.assign(schemaAlias, { Struct: () => globalThis });\n',
    false,
  ],
] as const) {
  it.live(`rejects Catalog quantity contract ${variant}`, () =>
    Effect.gen(function* invalidQuantityContract() {
      const root = yield* makeCatalogPublication();
      const original = `import { Schema } from 'effect';
export const CatalogQuantityBasisSchema = Schema.Struct({});
export const CatalogQuantityHandoffReadySchema = Schema.Struct({ basis: CatalogQuantityBasisSchema });
export const CatalogQuantityHandoffSchema = Schema.Struct({ ready: CatalogQuantityHandoffReadySchema });
export type CatalogQuantityHandoff = typeof CatalogQuantityHandoffSchema.Type;
export type CatalogQuantityHandoffReady = typeof CatalogQuantityHandoffReadySchema.Type;
`;
      yield* write(root, CATALOG_QUANTITY_CONTRACT, original + addition);
      yield* write(
        root,
        'apps/shell-super-app/src/catalog-quantity-consumer.ts',
        privateSelection
          ? "import { privateQuantityDispatch } from '@app/catalog-selection-contracts/catalog-quantity-handoff';\n"
          : "import { CatalogQuantityBasisSchema, CatalogQuantityHandoffReadySchema, CatalogQuantityHandoffSchema } from '@app/catalog-selection-contracts/catalog-quantity-handoff';\nimport type { CatalogQuantityHandoff, CatalogQuantityHandoffReady } from '@app/catalog-selection-contracts/catalog-quantity-handoff';\n",
      );
      const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
      expect(Exit.isSuccess(result), Exit.isFailure(result) ? Cause.pretty(result.cause) : variant).toBe(false);
      if (Exit.isFailure(result)) {
        expect(Cause.pretty(result.cause)).toContain(CATALOG_QUANTITY_CONTRACT);
      }
    }),
  );
}

const PRIVATE_ROUTINE_SOURCE = 'export const privateRoutine = () => true;\n';
const CATALOG_PRIVATE_ROUTINE = 'verticals/catalog/src/handlers/private-contract.ts';

const VALUE_ONLY_CLAIM = { moduleApis: [], moduleId: 'commerce.catalog', packageName: '@app/catalog' } as const;

it.live('rejects a vertical that claims another deployment identity as a value-only contract owner', () =>
  Effect.gen(function* verticalClaimingForeignIdentity() {
    const root = yield* makeCatalogPublication();
    const manifest = 'verticals/inventory/package.json';
    yield* write(
      root,
      manifest,
      JSON.stringify({
        name: INVENTORY_PACKAGE_SPECIFIER,
        ontosContractOwner: { ...VALUE_ONLY_CLAIM, appId: 'catalog' },
      }),
    );
    // With the claimed identity, Inventory would read Catalog's private source as its own.
    yield* write(root, CATALOG_PRIVATE_ROUTINE, PRIVATE_ROUTINE_SOURCE);
    yield* write(
      root,
      'verticals/inventory/shared/catalog-private-consumer.ts',
      "import { privateRoutine } from '../../catalog/src/handlers/private-contract.ts';\nexport const run = privateRoutine;\n",
    );
    const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.findErrorOption(result)).toMatchObject({ value: { _tag: 'ModuleEntrypointBoundaryError' } });
    if (Exit.isFailure(result)) {
      expect(Cause.pretty(result.cause)).toContain(
        `${manifest}: a value-only ontosContractOwner claims catalog's identity`,
      );
    }
  }),
);

it.live("rejects a value-only contract package that imports its owner's private source", () =>
  Effect.gen(function* kernelReachingOwnerPrivateSource() {
    const root = yield* makeCatalogPublication();
    const kernelFile = 'packages/catalog-selection-contracts/src/domain/private-reach.ts';
    const privateOrigin = CATALOG_PRIVATE_ROUTINE;
    yield* write(root, privateOrigin, PRIVATE_ROUTINE_SOURCE);
    yield* write(
      root,
      kernelFile,
      "import { privateRoutine } from '../../../../verticals/catalog/src/handlers/private-contract.ts';\nexport const run = privateRoutine;\n",
    );
    const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.findErrorOption(result)).toMatchObject({ value: { _tag: 'ModuleEntrypointBoundaryError' } });
    if (Exit.isFailure(result)) {
      expect(Cause.pretty(result.cause)).toContain(kernelFile);
      expect(Cause.pretty(result.cause)).toContain(privateOrigin);
    }
  }),
);

it.live('rejects a value-only contract package that names an owner the topology does not know', () =>
  Effect.gen(function* packageClaimingUnknownOwner() {
    const root = yield* makeCatalogPublication();
    const manifest = 'packages/billing-value-contracts/package.json';
    yield* write(
      root,
      manifest,
      JSON.stringify({
        exports: { './value': './src/value.ts' },
        name: '@app/billing-value-contracts',
        ontosContractOwner: { ...VALUE_ONLY_CLAIM, appId: 'billing' },
      }),
    );
    yield* write(root, 'packages/billing-value-contracts/src/value.ts', "export const billingValue = 'value';\n");
    const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.findErrorOption(result)).toMatchObject({ value: { _tag: 'ModuleEntrypointBoundaryError' } });
    if (Exit.isFailure(result)) {
      expect(Cause.pretty(result.cause)).toContain(
        `${manifest}: a value-only ontosContractOwner names owner billing, which the topology does not know`,
      );
    }
  }),
);

for (const [owner, file, specifier, publicBinding] of [
  [
    'verticals/catalog',
    'verticals/catalog/shared/domain/catalog-selection-purpose.ts',
    '@app/catalog/domain/catalog-selection-purpose',
    'selectSmallestCompleteCatalogSelectionBasis',
  ],
  [
    'packages/catalog-selection-contracts',
    'packages/catalog-selection-contracts/src/domain/catalog-unit-conversion-evidence.ts',
    '@app/catalog-selection-contracts/catalog-unit-conversion-evidence',
    'catalogUnitConversionProves',
  ],
] as const) {
  it.live(`rejects private re-export beside ${publicBinding}`, () =>
    Effect.gen(function* publishedCatalogRoutine() {
      const root = yield* makeCatalogPublication();
      const privateOrigin = `${owner}/src/handlers/private-contract.ts`;
      yield* write(root, privateOrigin, PRIVATE_ROUTINE_SOURCE);
      yield* write(
        root,
        file,
        `export const ${publicBinding} = () => true;\nexport { privateRoutine } from '../../src/handlers/private-contract.ts';\n`,
      );
      yield* write(
        root,
        'apps/shell-super-app/src/catalog-routine-consumer.ts',
        `import { privateRoutine } from '${specifier}';\n`,
      );
      const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
      expect(Exit.findErrorOption(result)).toMatchObject({ value: { _tag: 'ModuleEntrypointBoundaryError' } });
      if (Exit.isFailure(result)) {
        expect(Cause.pretty(result.cause)).toContain(privateOrigin);
      }
    }),
  );
}

for (const [name, extraImport, tail] of [
  [
    'private child',
    "import { privateAggregateApi } from '../src/handlers/private-contract.ts';\n",
    '.addHttpApi(privateAggregateApi)',
  ],
  ['unknown method', '', '.unknownContractOperation()'],
  ['unknown child', '', '.addHttpApi(missingAggregateApi)'],
] as const) {
  it.live(`rejects a ${name} after a long public API chain`, () =>
    Effect.gen(function* rejectLongApiChainTail() {
      const root = yield* makeGovernedPublication();
      const apiFile = `${INVENTORY_VERTICAL_PATH}/shared/api.ts`;
      const privateOrigin = `${INVENTORY_VERTICAL_PATH}/src/handlers/private-contract.ts`;
      yield* write(
        root,
        privateOrigin,
        "import { HttpApi } from 'effect/http-api'; export const privateAggregateApi = HttpApi.make('PrivateApi');\n",
      );
      const source = yield* Effect.promise(() => readFile(path.join(root, apiFile), 'utf-8'));
      const children = Array.from({ length: 65 }, (_, index) => `Child${index}Api`);
      const declarations = children.map((child) => `const ${child} = HttpApi.make('${child}');`).join('\n');
      const chain = children.map((child) => `.addHttpApi(${child})`).join('');
      const extended = source.replace("HttpApi.make('InventoryApi')", `HttpApi.make('InventoryApi')${chain}`);
      const aggregate = `${declarations}\n${extended}`;
      expect(aggregate.match(/\.addHttpApi\(/gu)?.length).toBeGreaterThan(64);
      const changed = aggregate.replace('.pipe(identity);', `${tail}.pipe(identity);`);
      expect(changed).not.toBe(aggregate);
      yield* write(root, apiFile, extraImport + changed);
      const consumer = 'apps/shell-super-app/src/customer-context-aggregate-consumer.ts';
      yield* write(root, consumer, `import { api } from '${INVENTORY_PACKAGE_SPECIFIER}/api';\n`);
      const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
      expect(Exit.findErrorOption(result)).toMatchObject({ value: { _tag: 'ModuleEntrypointBoundaryError' } });
      if (Exit.isFailure(result)) {
        expect(Cause.pretty(result.cause)).toContain(consumer);
      }
    }),
  );
}

for (const [origin, addition] of [
  [
    'global network authority',
    "export const privateRuntimeDispatch = () => globalThis.fetch('/private-owner-operation');",
  ],
  [
    'process execution authority',
    "import { execFileSync } from 'node:child_process';\nexport const privateRuntimeDispatch = () => execFileSync('private-owner-operation');",
  ],
] as const) {
  it.live(`rejects published neutral routine ${origin}`, () =>
    Effect.gen(function* privateRoutineAuthority() {
      const file = 'verticals/catalog/shared/domain/catalog-selection-purpose.ts';
      const root = yield* makeCatalogPublication();
      yield* write(root, file, addition);
      yield* write(
        root,
        'apps/shell-super-app/src/catalog-runtime-consumer.ts',
        "import { privateRuntimeDispatch } from '@app/catalog/domain/catalog-selection-purpose';\n",
      );
      const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
      expect(Exit.isFailure(result), origin).toBe(true);
      if (Exit.isFailure(result)) {
        expect(Cause.pretty(result.cause)).toContain(file);
        expect(Cause.pretty(result.cause)).toContain(FOREIGN_PRIVATE_DIAGNOSTIC);
      }
    }),
  );
}
